// What an agent, a shell or a flow run changed, beside it: its files and their diffs (read again
// every few seconds), comments for it (not a shell's), undo, editing once nothing works in its
// folder (changes.rs, files_pane.rs), and a worktree pane's commit, push and pull request (ship.rs). While something works there: read and comment only. What the user typed (edits
// not saved, comments not sent) outlives the pane's being hidden (another tab) or its file's being
// left for another.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { client } from "./client";
import { hunkPatch, message, parseDiff, where, type Comment, type FileDiff } from "./diff";
import { Editor } from "./Editor";
import { shortPath } from "./format";
import type { Commit, Msg, Of } from "./protocol";
import type { ShipProps, SideProps } from "./sideViews";

type Changes = Extract<Msg, { t: "changes" }>;
type Disk = Extract<Msg, { t: "file" }>;
/** How often what changed is read again, while the page shows. */
const EVERY_MS = 2000;
/** Edits not saved, by pane and file; comments not sent, by pane: kept while the window is open. */
const drafts = new Map<string, string>();
const notes = new Map<string, Comment[]>();
const heard = new Set<() => void>();
const NONE: Comment[] = [];

/** The comments not sent on what `of` names: one list, the Changes and the Files pane's alike (both
 *  open at once see each other's at once). */
export function useComments(of: Of | undefined): [Comment[], (f: (cs: Comment[]) => Comment[]) => void] {
  const key = JSON.stringify(of ?? null);
  const comments = useSyncExternalStore(
    (on) => (heard.add(on), () => heard.delete(on)),
    () => notes.get(key) ?? NONE,
  );
  const change = (f: (cs: Comment[]) => Comment[]) => (notes.set(key, f(notes.get(key) ?? NONE)), heard.forEach((on) => on()));
  return [comments, change];
}

/** Windows' line ends as the editor has them (it works in \n); a file written back keeps its own. */
const lf = (s: string) => s.replace(/\r\n/g, "\n");

/** What each pane's changes are, read for whichever Changes and Files panes show them: one read
 *  every `EVERY_MS` while something works there, every `IDLE_MS` else. */
type Poll = { data?: Changes; heard: Set<() => void>; timer?: number; report: (e: Error) => void };
const polls = new Map<string, Poll>();
const IDLE_MS = 5000;
const same = (a: Changes | undefined, b: Changes) => a?.text === b.text && a.locked === b.locked && a.against === b.against;

/** Reads `of`'s changes now (and, `again`, after a while again, as long as a pane shows them). */
function poll(key: string, of: Of, again: boolean) {
  const p = polls.get(key);
  if (!p) return;
  const next = () => again && polls.get(key) === p && (p.timer = window.setTimeout(() => poll(key, of, true), p.data?.locked ? EVERY_MS : IDLE_MS));
  if (document.hidden) return void next();
  void client.request({ t: "changes", of }).then(
    (m) => (same(p.data, m) || ((p.data = m), p.heard.forEach((on) => on())), next()),
    (e: Error) => (p.report(e), next()),
  );
}

/** `of`'s changes (kept as they were when nothing changed); `reload` reads them at once. */
export function useChanges(of: Of | undefined, report: (e: Error) => void): [Changes | undefined, () => void] {
  const key = JSON.stringify(of ?? null);
  const subscribe = (on: () => void) => {
    if (!of) return () => {};
    const p = polls.get(key) ?? { heard: new Set<() => void>(), report };
    polls.set(key, p);
    p.heard.add(on);
    if (p.heard.size === 1) poll(key, of, true);
    return () => {
      p.heard.delete(on);
      if (p.heard.size) return;
      clearTimeout(p.timer);
      polls.delete(key);
    };
  };
  const data = useSyncExternalStore(useMemo(() => subscribe, [key]), () => polls.get(key)?.data);
  return [data, () => of && poll(key, of, false)];
}

/** A pane's `of` told against commit `since` (none: where it started); a run's as it is. */
const against = (of: Of | undefined, since: string | undefined): Of | undefined => (of && "pane" in of && since ? { pane: of.pane, since } : of);

export function ChangesPane(p: SideProps) {
  const [since, setSince] = useState<string>();
  const of = against(p.of, since);
  const [data, reload] = useChanges(of, p.report);
  const files = useMemo(() => parseDiff(data?.text ?? ""), [data?.text]);
  const [sel, setSel] = useState<string>();
  const [comments, setComments] = useComments(p.of);
  if (!of) return <p className="side-none">No run yet: start one in the flow pane.</p>;
  if (!data) return <p className="side-none">Reading…</p>;
  if (!data.git) return <p className="side-none">This folder isn't a git repository: there are no changes to show.</p>;
  const file = files.find((f) => f.path === sel) ?? files[0];
  return (
    <div className="changes">
      {data.locked && <Locked {...p} />}
      {p.ship && <ShipBar {...p.ship} report={p.report} />}
      {"pane" in of && <CompareWith pane={of.pane} since={since} onSince={setSince} report={p.report} />}
      <div className="changes-body">
        <FileList files={files} sel={file?.path} onSel={setSel} />
        {file ? (
          <FileView key={file.path} side={p} of={of} file={file} diff={data.text} locked={data.locked} onComment={commenting(p) ? (c) => setComments((cs) => [...cs, c]) : undefined} reload={reload} />
        ) : (
          <p className="side-none">No changes ({data.against}).</p>
        )}
      </div>
      <Comments comments={comments} onChange={(cs) => setComments(() => cs)} {...p} of={of} />
    </div>
  );
}

/** What the changes are told against: where it started, or one of the folder's last commits (read
 *  again each time the list is opened; the one picked stays, out of them or not). Nothing is undone
 *  to a commit picked (a file git never had would just go). */
function CompareWith({ pane, since, onSince, report }: { pane: number; since?: string; onSince: (since?: string) => void; report: (e: Error) => void }) {
  const [commits, setCommits] = useState<Commit[]>([]);
  const read = () => void client.request({ t: "commits", of: { pane } }).then((m) => setCommits(m.commits), report);
  useEffect(read, []);
  return (
    <label className="change-against">
      Compare with
      <select value={since ?? ""} onFocus={read} onChange={(e) => onSince(e.target.value || undefined)}>
        <option value="">Where it started</option>
        {since && !commits.some((c) => c.hash === since) && <option value={since}>{since.slice(0, 7)}</option>}
        {commits.map((c) => (
          <option key={c.hash} value={c.hash}>
            {`${c.hash.slice(0, 7)} ${c.subject} (${c.when})`}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Whether comments go anywhere: to an agent, or a flow's next run (a shell would run them). */
export const commenting = (p: SideProps) => !!p.agent || !!p.flow;

/** Said while something works in the folder: what the user may do meanwhile. */
export const Locked = (p: SideProps) => <p className="side-lock">Something is working in this folder: {commenting(p) ? "comment now, edit" : "edit"} once it's done.</p>;

/** A worktree pane's branch out to GitHub: Commit… (stages everything), Push, Open PR… (or View PR,
 *  once there is one). Commit and Open PR open their form here. */
function ShipBar({ pane, branch, form, onForm: setForm, ship, refresh, push, openUrl, note, report }: ShipProps & { report: (e: Error) => void }) {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState({ message: "", title: "", body: "" });
  const act = (req: Promise<unknown>, done: () => void = () => {}) => {
    setBusy(true);
    req.then(() => (setForm(undefined), done()), report).finally(() => setBusy(false));
  };
  const commit = () => act(client.request({ t: "commit", pane, message: text.message }), () => (setText((t) => ({ ...t, message: "" })), note(`Committed on ${branch}`)));
  const open = () => act(client.request({ t: "prcreate", pane, title: text.title, body: text.body }), () => (refresh(), note(`Opened a pull request of ${branch}`)));
  const field = (k: keyof typeof text) => ({ value: text[k], onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setText((t) => ({ ...t, [k]: e.target.value })) });
  const ctrlEnter = (go: () => void) => (e: React.KeyboardEvent) => e.key === "Enter" && e.ctrlKey && (e.preventDefault(), go());
  return (
    <div className="change-ship">
      <span className="mono">{branch}</span>
      <button className="btn" disabled={busy} aria-expanded={form === "commit"} onClick={() => setForm(form === "commit" ? undefined : "commit")}>
        Commit…
      </button>
      <button className="btn" disabled={busy} onClick={() => act(push())}>
        Push
      </button>
      {ship?.pr ? (
        <button className="btn" onClick={() => openUrl(ship.pr!)}>
          View PR
        </button>
      ) : (
        <button className="btn" disabled={busy} aria-expanded={form === "pr"} onClick={() => setForm(form === "pr" ? undefined : "pr")}>
          Open PR…
        </button>
      )}
      {form === "commit" && (
        <div className="change-ship-form">
          <textarea autoFocus rows={3} aria-label="Commit message" placeholder="Commit message" {...field("message")} onKeyDown={ctrlEnter(commit)} />
          <button className="btn primary" disabled={busy || !text.message.trim()} onClick={commit}>
            Commit all changes
          </button>
        </div>
      )}
      {form === "pr" && !ship?.pr && (
        <div className="change-ship-form">
          <input autoFocus aria-label="Pull request title" placeholder="Title (empty: from the commits)" {...field("title")} />
          <textarea rows={3} aria-label="Pull request description" placeholder="Description (with a title)" disabled={!text.title.trim()} {...field("body")} onKeyDown={ctrlEnter(open)} />
          <button className="btn primary" disabled={busy} onClick={open}>
            Open pull request
          </button>
        </div>
      )}
    </div>
  );
}

/** The files it changed: each one's name, what happened to it, its lines added and removed. */
function FileList({ files, sel, onSel }: { files: FileDiff[]; sel?: string; onSel: (path: string) => void }) {
  return (
    <ul className="change-files" aria-label="Files changed">
      {files.map((f) => (
        <li key={f.path}>
          <button aria-current={f.path === sel} onClick={() => onSel(f.path)} title={f.path}>
            <span className={"change-mark " + f.status}>{f.status[0].toUpperCase()}</span>
            <span className="change-path">{shortPath(f.path)}</span>
            <span className="change-count">
              +{f.adds} −{f.dels}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** `changed`: whether it's one of the files changed (else the Files pane's: no undo); `onComment`:
 *  none where comments go nowhere (a shell's pane). */
type FileViewProps = { side: SideProps; of: Of; file: FileDiff; changed?: boolean; diff: string; locked: boolean; onComment?: (c: Comment) => void; reload: () => void };

/** One file: its diff, in an editor that's the file (editable once nothing works in its folder),
 *  with undo, a comment on the lines selected, saving, and opening it in Zed. */
export function FileView({ side, of, file, changed = true, diff, locked, onComment, reload }: FileViewProps) {
  const f = useFile(of, file, side);
  const [split, setSplit] = useState(false);
  const [lines, setLines] = useState<[number, number]>([1, 1]);
  const [theirs, setTheirs] = useState<string>();
  if (file.binary) return <p className="side-none">A binary file: not shown here.</p>;
  if (!f.disk) return <p className="side-none">Reading…</p>;
  const undo = (hunk?: number) =>
    side.confirm({
      title: hunk === undefined ? `Undo all of ${file.path}?` : `Undo ${hunkLines(file, hunk)} of ${file.path}?`,
      body: `It goes back to how it was where it started${f.dirty ? ", and your edits not saved go too" : ""}. This can't be taken back.`,
      action: "Undo",
      run: () => void client.request({ t: "undo", of, path: file.path, hunk: hunk === undefined ? undefined : hunkPatch(diff, file.path, hunk) }).then(() => (f.drop(), reload()), side.report),
    });
  const open = () => void client.request({ t: "openin", of, path: file.path, line: lines[0] }).catch(side.report);
  return (
    <div className="change-file">
      <FileTools path={file.path} changed={changed && !picked(of)} split={split} onSplit={setSplit} lines={lines} locked={locked} dirty={f.dirty} why={f.disk.why} onUndo={() => undo()} onSave={() => f.save(false, reload)} onOpen={open} onComment={onComment && ((note) => onComment(commentOn(file.path, f.text, lines, note)))} />
      {f.conflict && <ConflictBar onSee={() => void f.theirs().then(setTheirs)} onReload={() => (setTheirs(undefined), f.drop())} onOverwrite={() => (setTheirs(undefined), f.save(true, reload))} />}
      {!locked && !f.disk.why && <Hunks file={file} picked={picked(of)} onUndo={undo} />}
      {shown(f.disk.why) ? (
        <Editor doc={f.text} original={theirs ?? f.before} path={file.path} readOnly={locked || !!f.disk.why} split={split} onChange={f.edit} onSave={() => !locked && f.save(false, reload)} onLines={(a, b) => setLines([a, b])} />
      ) : (
        <p className="side-none">{`${f.disk.why}: not shown here. Open it in Zed.`}</p>
      )}
    </div>
  );
}

/** Whether `of` is told against a commit picked: nothing is undone to it. */
const picked = (of: Of) => "since" in of && !!of.since;

/** Whether a file read with `why` (why it isn't edited here) is shown: one deleted is (its diff). */
const shown = (why?: string) => !why || why === "not there";

/** File `file` as it is on disk (read again when its changes differ, unless the user is editing
 *  it) and as it was (`before`), the user's edits (kept by pane and file till saved or dropped),
 *  saving them (not over a version they didn't see, unless they say so), and whether they're
 *  `dirty`. */
function useFile(of: Of, file: FileDiff, side: SideProps) {
  // ponytail: while edits aren't saved, the file isn't read again, so its "before" stays the one of
  // what it was compared with then; read `before` alone on its own if that confuses.
  const key = JSON.stringify("pane" in of ? { pane: of.pane } : of) + "\n" + file.path; // whatever it's compared with
  const [disk, setDisk] = useState<Disk>();
  const [draft, setDraft] = useState(() => drafts.get(key));
  const [conflict, setConflict] = useState(false);
  const read = () => client.request({ t: "fileread", of, path: file.path });
  const reread = () => void read().then(setDisk, (e: Error) => setDisk({ t: "file", path: file.path, hash: "", why: e.message }));
  const doc = lf(disk?.text ?? "");
  const dirty = draft !== undefined && draft !== doc;
  useEffect(() => void (dirty || reread()), [JSON.stringify(file.hunks)]);
  useEffect(() => void side.onDirty(dirty), [dirty]);
  const forget = () => (drafts.delete(key), setDraft(undefined), setConflict(false), reread());
  const save = (force: boolean, then: () => void) => {
    const text = disk?.text?.includes("\r\n") ? (draft ?? doc).replace(/\n/g, "\r\n") : (draft ?? doc);
    void client.request({ t: "filewrite", of, path: file.path, text, was: disk?.hash ?? "", force }).then(
      (m) => (setDisk((d) => d && { ...d, text, hash: m.hash, why: undefined }), drafts.delete(key), setDraft(undefined), setConflict(false), then()),
      (e: Error) => (/changed on disk/.test(e.message) ? setConflict(true) : side.report(e)),
    );
  };
  return {
    disk,
    before: disk?.before === undefined ? undefined : lf(disk.before),
    text: draft ?? doc,
    dirty,
    conflict,
    edit: (t: string) => (t === doc ? drafts.delete(key) : drafts.set(key, t), setDraft(t === doc ? undefined : t)),
    drop: forget,
    save,
    theirs: () => read().then((m) => lf(m.text ?? ""), (e: Error) => (side.report(e), undefined)),
  };
}

/** A comment on lines `from`..`to` of `path` (as `text` has them). */
function commentOn(path: string, text: string, [from, to]: [number, number], note: string): Comment {
  return { path, line: { kind: "ctx", text: text.split("\n")[from - 1] ?? "", new: from }, end: to, text: note };
}

/** The lines hunk `i` of `file` is on now, as the user reads them ("lines 9–10"). */
function hunkLines(file: FileDiff, i: number) {
  const m = file.hunks[i].header.match(/\+(\d+)(?:,(\d+))?/);
  const [from, n] = [+(m?.[1] ?? 0), +(m?.[2] ?? 1)];
  return n <= 1 ? `line ${from}` : `lines ${from}–${from + n - 1}`;
}

type ToolsProps = { path: string; changed: boolean; split: boolean; onSplit: (s: boolean) => void; lines: [number, number]; locked: boolean; dirty: boolean; why?: string; onUndo: () => void; onSave: () => void; onOpen: () => void; onComment?: (note: string) => void };

/** A file's tools: its name, one column or two, a comment on the lines selected, undo, open, save. */
function FileTools(t: ToolsProps) {
  const [note, setNote] = useState<string>();
  const span = t.lines[0] === t.lines[1] ? `line ${t.lines[0]}` : `lines ${t.lines[0]}–${t.lines[1]}`;
  return (
    <div className="change-tools">
      <b title={t.path}>{shortPath(t.path)}</b>
      {t.why && <span className="change-why">{t.why}</span>}
      <button className="btn" aria-pressed={t.split} onClick={() => t.onSplit(!t.split)}>
        Side by side
      </button>
      {t.onComment && (
        <button className="btn" onClick={() => setNote("")}>
          Comment on {span}
        </button>
      )}
      {!t.locked && t.changed && (
        <button className="btn" onClick={t.onUndo}>
          Undo file…
        </button>
      )}
      <button className="btn" onClick={t.onOpen}>
        Open in Zed
      </button>
      {t.dirty && (
        <button className="btn primary" disabled={t.locked} title={t.locked ? "It's working in this folder: save once it's done" : "Save (Ctrl+S)"} onClick={t.onSave}>
          Save
        </button>
      )}
      {note !== undefined && (
        <form className="change-note" onSubmit={(e) => (e.preventDefault(), note.trim() && t.onComment?.(note), setNote(undefined))}>
          <textarea aria-label={`Comment on ${span}`} autoFocus value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn primary">Add comment</button>
          <button className="btn" type="button" onClick={() => setNote(undefined)}>
            Cancel
          </button>
        </form>
      )}
    </div>
  );
}

/** Each change in a file (a hunk), to undo on its own. */
function Hunks({ file, picked, onUndo }: { file: FileDiff; picked: boolean; onUndo: (i: number) => void }) {
  if (picked || file.hunks.length < 2) return null; // nothing undone to a commit picked
  return (
    <ul className="change-hunks" aria-label="Changes in this file">
      {file.hunks.map((_, i) => (
        <li key={i}>
          <span>{hunkLines(file, i)}</span>
          <button className="btn" onClick={() => onUndo(i)}>
            Undo…
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Saving found the file changed on disk since it was read. */
function ConflictBar({ onSee, onReload, onOverwrite }: { onSee: () => void; onReload: () => void; onOverwrite: () => void }) {
  return (
    <div className="change-bar" role="alert">
      <span>It changed on disk since you opened it.</span>
      <button className="btn" onClick={onSee}>
        See the difference
      </button>
      <button className="btn" onClick={onReload}>
        Reload (drop your edits)
      </button>
      <button className="btn danger" onClick={onOverwrite}>
        Overwrite
      </button>
    </div>
  );
}

type CommentsProps = SideProps & { of: Of; comments: Comment[]; onChange: (c: Comment[]) => void };

/** The comments so far, sent together: to the agent as one message, or (a flow) as a new run of it,
 *  once the one going ends. */
export function Comments({ of, comments, onChange, flow, report, confirm }: CommentsProps) {
  if (!comments.length) return null;
  const toFlow = async () => {
    if ("pane" in of) return;
    const going = await client.request({ t: "flowruns" }).then((m) => m.runs.some((r) => r.id === of.run && !r.ended), report);
    if (going !== false) return going && report(new Error("The run is still going: send once it ends."));
    if (!flow?.file) return report(new Error("This flow pane has no flow to run again."));
    void client.request({ t: "flowrun", flow: flow.file, from: flow.from, input: message(comments), cwd: of.cwd, follows: of.run }).then((r) => (flow.onRun(r.id), onChange([])), report);
  };
  const send = () =>
    "pane" in of
      ? void client.request({ t: "send", id: of.pane, text: message(comments) }).then(() => onChange([]), report)
      : confirm({ title: "Start a new run of the flow with these comments?", body: "It goes on from this run's result, and uses its agents' usage.", action: "Start the run", run: () => void toFlow() });
  return (
    <div className="change-comments">
      <ol aria-label="Your comments">
        {comments.map((c, i) => (
          <li key={i}>
            <span className="mono">{where(c)}</span> {c.text}
            <button className="x" aria-label="Remove this comment" onClick={() => onChange(comments.filter((_, j) => j !== i))}>
              ×
            </button>
          </li>
        ))}
      </ol>
      <button className="btn primary" onClick={send}>
        Send {comments.length === 1 ? "the comment" : `${comments.length} comments`}
      </button>
    </div>
  );
}
