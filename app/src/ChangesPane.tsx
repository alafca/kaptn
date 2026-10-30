// What an agent or a flow run changed, beside it: its files and their diffs (read again every few
// seconds), comments for it, undo, and editing once nothing works in its folder (changes.rs,
// files_pane.rs). While something works there: read and comment only.
import { useEffect, useMemo, useState } from "react";
import { client } from "./client";
import { hunkPatch, message, original, parseDiff, where, type Comment, type FileDiff } from "./diff";
import { Editor } from "./Editor";
import type { Msg, Of } from "./protocol";
import type { SideProps } from "./sideViews";

type Changes = Extract<Msg, { t: "changes" }>;
type Disk = { text?: string; hash: string; why?: string };
/** How often what changed is read again, while the page shows. */
const EVERY_MS = 2000;

/** `of`'s changes, read now and again every `EVERY_MS`; `reload` reads them at once. */
function useChanges(of: Of | undefined, report: (e: Error) => void): [Changes | undefined, () => void] {
  const [data, setData] = useState<Changes>();
  const key = JSON.stringify(of ?? null);
  const read = () => void (of && !document.hidden && client.request({ t: "changes", of }).then(setData, report));
  useEffect(() => {
    read();
    const t = setInterval(read, EVERY_MS);
    return () => clearInterval(t);
  }, [key]);
  return [data, read];
}

export function ChangesPane(p: SideProps) {
  const [data, reload] = useChanges(p.of, p.report);
  const files = useMemo(() => parseDiff(data?.text ?? ""), [data?.text]);
  const [sel, setSel] = useState<string>();
  const [comments, setComments] = useState<Comment[]>([]);
  if (!p.of) return <p className="side-none">No run yet: start one in the flow pane.</p>;
  if (!data) return <p className="side-none">Reading…</p>;
  if (!data.git) return <p className="side-none">This folder isn't a git repository: there are no changes to show.</p>;
  const file = files.find((f) => f.path === sel) ?? files[0];
  return (
    <div className="changes">
      {data.locked && <p className="side-lock">{p.name} is working: comment now, edit once it's done.</p>}
      <div className="changes-body">
        <FileList files={files} sel={file?.path} onSel={setSel} />
        {file ? (
          <FileView key={file.path} of={p.of} file={file} diff={data.text} locked={data.locked} onComment={(c) => setComments((cs) => [...cs, c])} onDirty={p.onDirty} report={p.report} reload={reload} />
        ) : (
          <p className="side-none">{data.text ? "" : `No changes (${data.against}).`}</p>
        )}
      </div>
      <Comments comments={comments} onChange={setComments} {...p} of={p.of} />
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
            <span className="change-path">{f.path}</span>
            <span className="change-count">
              +{f.adds} −{f.dels}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

type FileViewProps = { of: Of; file: FileDiff; diff: string; locked: boolean; onComment: (c: Comment) => void; onDirty: (dirty: boolean) => void; report: (e: Error) => void; reload: () => void };

/** One file: its diff, in an editor that's the file (editable once nothing works in its folder),
 *  with undo, a comment on the lines selected, saving, and opening it in Zed. */
function FileView({ of, file, diff, locked, onComment, onDirty, report, reload }: FileViewProps) {
  const { disk, setDisk, text, setText, dirty } = useFile(of, file, onDirty, report);
  const [split, setSplit] = useState(false);
  const [lines, setLines] = useState<[number, number]>([1, 1]);
  const [conflict, setConflict] = useState<{ theirs?: string }>();
  const [ask, setAsk] = useState<{ title: string; run: () => void }>();
  if (file.binary) return <p className="side-none">A binary file: not shown here.</p>;
  if (!disk) return <p className="side-none">Reading…</p>;
  const doc = disk.text ?? "";
  const save = (force = false) =>
    void client.request({ t: "filewrite", of, path: file.path, text: text ?? doc, was: disk.hash, force }).then(
      (m) => (setDisk({ text: text ?? doc, hash: m.hash }), setText(undefined), setConflict(undefined), reload()),
      (e: Error) => (/changed on disk/.test(e.message) ? setConflict({}) : report(e)),
    );
  const undo = (hunk?: number) =>
    setAsk({
      title: `${hunk === undefined ? `Undo all of ${file.path}?` : `Undo this change to ${file.path}?`} It can't be taken back.`,
      run: () => void client.request({ t: "undo", of, path: file.path, hunk: hunk === undefined ? undefined : hunkPatch(diff, file.path, hunk) }).then(() => (setText(undefined), reload()), report),
    });
  const theirs = conflict?.theirs;
  return (
    <div className="change-file">
      <FileTools path={file.path} split={split} onSplit={setSplit} lines={lines} locked={locked} dirty={dirty} why={disk.why} onUndo={() => undo()} onSave={() => save()} onOpen={() => void client.request({ t: "openin", of, path: file.path, line: lines[0] }).catch(report)} onComment={(note) => onComment(commentOn(file.path, text ?? doc, lines, note))} />
      {conflict && <ConflictBar onSee={() => void client.request({ t: "fileread", of, path: file.path }).then((m) => setConflict({ theirs: m.text ?? "" }), report)} onReload={() => (setText(undefined), setConflict(undefined), void client.request({ t: "fileread", of, path: file.path }).then(setDisk, report))} onOverwrite={() => save(true)} />}
      {ask && <AskBar title={ask.title} yes="Undo" onYes={() => (ask.run(), setAsk(undefined))} onNo={() => setAsk(undefined)} />}
      {!locked && !disk.why && <Hunks file={file} onUndo={undo} />}
      <Editor doc={doc} original={theirs ?? original(doc, file.hunks)} path={file.path} readOnly={locked || !!disk.why} split={split} onChange={setText} onSave={() => save()} onLines={(a, b) => setLines([a, b])} />
    </div>
  );
}

/** File `file` as it is on disk (read again when the agent changed it, unless the user is editing
 *  it), and the user's edits (`text`; none: not edited); `dirty` is told to `onDirty`. */
function useFile(of: Of, file: FileDiff, onDirty: (dirty: boolean) => void, report: (e: Error) => void) {
  const [disk, setDisk] = useState<Disk>();
  const [text, setText] = useState<string>();
  const changedKey = file.hunks.map((h) => h.header + h.lines.length).join("|");
  const dirty = text !== undefined && text !== (disk?.text ?? "");
  useEffect(() => void (dirty || client.request({ t: "fileread", of, path: file.path }).then(setDisk, report)), [changedKey]);
  useEffect(() => void onDirty(dirty), [dirty]);
  return { disk, setDisk, text, setText, dirty };
}

/** A comment on lines `from`..`to` of `path` (as `text` has them). */
function commentOn(path: string, text: string, [from, to]: [number, number], note: string): Comment {
  return { path, line: { kind: "ctx", text: text.split("\n")[from - 1] ?? "", new: from }, end: to, text: note };
}

type ToolsProps = { path: string; split: boolean; onSplit: (s: boolean) => void; lines: [number, number]; locked: boolean; dirty: boolean; why?: string; onUndo: () => void; onSave: () => void; onOpen: () => void; onComment: (note: string) => void };

/** A file's tools: its name, one column or two, a comment on the lines selected, undo, open, save. */
function FileTools(t: ToolsProps) {
  const [note, setNote] = useState<string>();
  const span = t.lines[0] === t.lines[1] ? `line ${t.lines[0]}` : `lines ${t.lines[0]}–${t.lines[1]}`;
  return (
    <div className="change-tools">
      <b title={t.path}>{t.path}</b>
      {t.why && <span className="change-why">{t.why}</span>}
      <button className="btn" aria-pressed={t.split} onClick={() => t.onSplit(!t.split)}>
        Side by side
      </button>
      <button className="btn" onClick={() => setNote("")}>
        Comment on {span}
      </button>
      {!t.locked && (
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
        <form className="change-note" onSubmit={(e) => (e.preventDefault(), note.trim() && t.onComment(note), setNote(undefined))}>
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
function Hunks({ file, onUndo }: { file: FileDiff; onUndo: (i: number) => void }) {
  if (file.hunks.length < 2) return null;
  return (
    <ul className="change-hunks" aria-label="Changes in this file">
      {file.hunks.map((h, i) => (
        <li key={i}>
          <span className="mono">{h.header.replace(/ @@.*/, " @@")}</span>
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

/** A yes (`yes`: what it does) or no, asked first. */
function AskBar({ title, yes, onYes, onNo }: { title: string; yes: string; onYes: () => void; onNo: () => void }) {
  return (
    <div className="change-bar" role="alertdialog" aria-label={title}>
      <span>{title}</span>
      <button className="btn danger" onClick={onYes}>
        {yes}
      </button>
      <button className="btn" onClick={onNo} autoFocus>
        Cancel
      </button>
    </div>
  );
}

type CommentsProps = SideProps & { of: Of; comments: Comment[]; onChange: (c: Comment[]) => void };

/** The comments so far, sent together: to the agent as one message, or (a flow) as a new run of it,
 *  once the one going ends. */
function Comments({ of, comments, onChange, flow, report }: CommentsProps) {
  const [confirm, setConfirm] = useState(false);
  if (!comments.length) return null;
  const sent = () => (onChange([]), setConfirm(false));
  const send = async () => {
    if ("pane" in of) return void client.request({ t: "send", id: of.pane, text: message(comments) }).then(sent, report);
    const going = await client.request({ t: "flowruns" }).then((m) => m.runs.some((r) => r.id === of.run && !r.ended), report);
    if (going !== false) return going && report(new Error("The run is still going: send once it ends."));
    if (!flow?.file) return report(new Error("This flow pane has no flow to run again."));
    void client.request({ t: "flowrun", flow: flow.file, from: flow.from, input: message(comments), cwd: of.cwd, follows: of.run }).then((r) => (flow.onRun(r.id), sent()), report);
  };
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
      {confirm ? (
        <AskBar title="Start a new run of the flow with these comments? It uses its agents' usage." yes="Start the run" onYes={() => void send()} onNo={() => setConfirm(false)} />
      ) : (
        <button className="btn primary" onClick={() => ("pane" in of ? void send() : setConfirm(true))}>
          Send {comments.length === 1 ? "the comment" : `${comments.length} comments`}
        </button>
      )}
    </div>
  );
}
