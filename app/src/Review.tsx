// Review: what a pane changed (the daemon's diff: its worktree's branch since it branched off, or
// what isn't committed), file by file. A click on a line comments on it; the comments go to the
// pane's agent as one message (diff.ts). A pane in a worktree of its own also commits, pushes and
// opens a pull request from here (ship.rs).
import { memo, useCallback, useEffect, useState } from "react";
import { client } from "./client";
import type { Ship, Target } from "./protocol";
import { message, parseDiff, where, type Comment, type FileDiff, type Line } from "./diff";
import { Keys, Sheet, useEscape } from "./widgets";
import { useLatest } from "./util";
import { plural, shortPath } from "./format";

/** `pane`, or `path`: the folder of a worktree left behind (its pane is gone: nothing to send to).
 *  `agent`: an agent runs in the pane (comments are sent only to one: a shell would run them).
 *  `branch`: its own worktree's, and `shipping` its way out to GitHub (App's); `form`: the one to
 *  open with. `note`: says what was done. */
type Props = { pane?: number; path?: string; name: string; agent: boolean; branch?: string; form?: Form; shipping?: Shipping; openUrl: (url: string) => void; onClose: () => void; note: (text: string) => void; report: (e: Error) => null };
type Form = "commit" | "pr";
/** How the branch is on GitHub (`refresh`: read it again), and Push (it says it pushed). */
type Shipping = { ship?: Ship; refresh: () => void; push: () => Promise<unknown> };
type Got = { files: FileDiff[]; against: string } | { error: string } | null;
type Editing = { path: string; line: Line } | null;

const SIGN = { add: "+", del: "-", ctx: " " } as const;
const STATUS = { added: "new", deleted: "deleted", renamed: "renamed", modified: "" } as const;

/** A comment being written under a line: Ctrl+Enter (or Add) keeps it, Escape drops it. */
function CommentBox({ onAdd, onCancel }: { onAdd: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const add = () => text.trim() && onAdd(text);
  return (
    <div className="rv-box">
      <textarea autoFocus rows={3} value={text} aria-label="Your comment on this line" placeholder="What should change here?" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && e.ctrlKey && (e.preventDefault(), add())} />
      <div className="rv-box-actions">
        <button className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn primary" disabled={!text.trim()} onClick={add}>
          Add comment <Keys k="Ctrl+Enter" />
        </button>
      </div>
    </div>
  );
}

type RowProps = { path: string; l: Line; mine: Comment[]; editing: boolean; onEdit: (e: Editing) => void; onAdd: (c: Comment) => void; onRemove: (c: Comment) => void };

/** A line: a button to comment on it, its comments under it. Drawn again only when its own
 *  comments or editing change (a file can have thousands of lines). */
const Row = memo(function Row({ path, l, mine, editing, onEdit, onAdd, onRemove }: RowProps) {
  return (
    <div>
      <button className={"rv-line " + l.kind} title="Comment on this line" onClick={() => onEdit({ path, line: l })}>
        <span className="rv-num">{l.old ?? ""}</span>
        <span className="rv-num">{l.new ?? ""}</span>
        <span className="rv-text">
          {SIGN[l.kind]}
          {l.text}
        </span>
      </button>
      {mine.map((c, k) => (
        <div key={k} className="rv-comment">
          <span>{c.text}</span>
          <button className="link" onClick={() => onRemove(c)}>
            Remove
          </button>
        </div>
      ))}
      {editing && <CommentBox onAdd={(text) => (onAdd({ path, line: l, text }), onEdit(null))} onCancel={() => onEdit(null)} />}
    </div>
  );
});

const NONE: Comment[] = [];
/** Lines shown of a file before "Show all": a lockfile can have tens of thousands. */
const SHOWN = 2000;

/** One file's diff: its hunks and their lines, the first SHOWN of them until asked for all. */
function FileView({ f, comments, editing, ...rest }: { f: FileDiff; comments: Comment[]; editing: Editing } & Pick<RowProps, "onEdit" | "onAdd" | "onRemove">) {
  const [all, setAll] = useState(false);
  if (f.binary) return <p className="settings-help">A binary file: nothing to show line by line.</p>;
  if (!f.hunks.length) return <p className="settings-help">{f.status === "renamed" ? `Renamed from ${f.from}, its content as it was.` : "No lines changed."}</p>;
  const byLine = new Map<Line, Comment[]>();
  for (const c of comments) byLine.set(c.line, [...(byLine.get(c.line) ?? []), c]);
  const total = f.hunks.reduce((n, h) => n + h.lines.length, 0);
  let left = all ? Infinity : SHOWN;
  return (
    <>
      {f.hunks.map((h, i) => {
        const lines = h.lines.slice(0, Math.max(0, left));
        left -= h.lines.length;
        return (
          lines.length > 0 && (
            <div key={i} className="rv-hunk">
              <div className="rv-head">{h.header}</div>
              {lines.map((l, j) => (
                <Row key={j} path={f.path} l={l} mine={byLine.get(l) ?? NONE} editing={editing?.line === l} {...rest} />
              ))}
            </div>
          )
        );
      })}
      {left < 0 && (
        <button className="btn rv-more" onClick={() => setAll(true)}>
          Show all {total} lines
        </button>
      )}
    </>
  );
}

/** The changed files, and what they're compared against (or why they can't be read). */
function FileList({ got, sel, onSel }: { got: Got; sel: number; onSel: (i: number) => void }) {
  if (!got) return <p className="settings-help">Reading…</p>;
  if ("error" in got) return <p className="vs-warn">{got.error}</p>;
  return (
    <>
      <p className="settings-help">{got.files.length ? got.against : `No changes: ${got.against}.`}</p>
      {got.files.map((x, i) => (
        <button key={x.path} className={"vs-account" + (i === sel ? " on" : "")} aria-current={i === sel} data-autofocus={i === sel || undefined} title={x.from ? `${x.from} → ${x.path}` : x.path} onClick={() => onSel(i)}>
          <span className="rv-path">{shortPath(x.path, 32)}</span>
          <span className="vs-hint">{STATUS[x.status] || `+${x.adds} −${x.dels}`}</span>
        </button>
      ))}
    </>
  );
}

/** The foot: the comments so far, or (closing with some) whether to drop them; Send. `none`: why
 *  comments can't be sent, if they can't. */
function Foot({ comments, leaving, name, none, onClose, close, send }: { comments: Comment[]; leaving: boolean; name: string; none?: string; onClose: () => void; close: () => void; send: () => void }) {
  const n = comments.length;
  const some = plural(n, "comment");
  const said = none ?? (leaving ? `${some} not sent.` : n ? `${some}: ${comments.map(where).join(", ")}` : "Click a line to comment on it.");
  return (
    <>
      <span>{said}</span>
      <span className="fe-spacer" />
      <button className={"btn" + (leaving ? " danger" : "")} onClick={leaving ? onClose : close}>
        {leaving ? "Close without sending" : "Close"}
      </button>
      <button className="btn primary" disabled={!n || !!none} onClick={send}>
        Send to {name}
      </button>
    </>
  );
}

/** A worktree pane's branch out to GitHub: Commit… (stages everything), Push, Open PR… (or View PR,
 *  once there is one). Commit and Open PR open their form here. */
function ShipBar({ pane, branch, start, shipping: { ship, refresh, push }, openUrl, note, report }: { pane: number; branch: string; start?: Form; shipping: Shipping; openUrl: (url: string) => void; note: (t: string) => void; report: (e: Error) => null }) {
  const [form, setForm] = useState(start);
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
    <div className="rv-ship">
      <div className="rv-ship-actions">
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
      </div>
      {form === "commit" && (
        <div className="rv-box">
          <textarea autoFocus rows={3} aria-label="Commit message" placeholder="Commit message" {...field("message")} onKeyDown={ctrlEnter(commit)} />
          <button className="btn primary" disabled={busy || !text.message.trim()} onClick={commit}>
            Commit all changes
          </button>
        </div>
      )}
      {form === "pr" && !ship?.pr && (
        <div className="rv-box">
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

export function Review(p: Props) {
  const [got, setGot] = useState<Got>(null);
  const [sel, setSel] = useState(0);
  const [comments, setComments] = useState<Comment[]>([]);
  const [editing, setEditing] = useState<Editing>(null);
  const [leaving, setLeaving] = useState(false);
  const of: Target = p.pane === undefined ? { path: p.path! } : { pane: p.pane };
  useEffect(() => void client.request({ t: "diff", ...of }).then((m) => setGot({ files: parseDiff(m.text), against: m.against }), (e: Error) => setGot({ error: e.message })), []);
  // Escape: the comment being written goes first; comments not sent are asked about.
  const close = useLatest(() => (editing ? setEditing(null) : comments.length && !leaving ? setLeaving(true) : p.onClose()));
  useEscape(close);
  // The same functions each time: the lines (memo) draw again only when theirs change.
  const add = useCallback((c: Comment) => setComments((cs) => [...cs, c]), []);
  const remove = useCallback((c: Comment) => setComments((cs) => cs.filter((x) => x !== c)), []);
  const none = p.pane === undefined ? "Its pane is closed, so comments can't be sent." : !p.agent ? "A shell runs in this pane. Comments only go to an agent's pane." : undefined;
  const send = () => client.request({ t: "send", id: p.pane!, text: message(comments) }).then(() => (p.note(`Sent ${plural(comments.length, "comment")} to ${p.name}`), p.onClose()), p.report);

  const f = got && "files" in got ? got.files[sel] : undefined;
  return (
    <Sheet title={`Changes · ${p.name}`} className="review" onClose={close} foot={<Foot comments={comments} leaving={leaving} name={p.name} none={none} onClose={p.onClose} close={close} send={send} />}>
      <div className="vs">
        <nav className="vs-nav" aria-label="Changed files">
          {p.pane !== undefined && p.branch && p.shipping && <ShipBar pane={p.pane} branch={p.branch} start={p.form} shipping={p.shipping} openUrl={p.openUrl} note={p.note} report={p.report} />}
          <FileList got={got} sel={sel} onSel={setSel} />
        </nav>
        {f && (
          <section className="vs-body rv-body">
            <FileView key={f.path} f={f} comments={comments} editing={editing} onEdit={setEditing} onAdd={add} onRemove={remove} />
          </section>
        )}
      </div>
    </Sheet>
  );
}
