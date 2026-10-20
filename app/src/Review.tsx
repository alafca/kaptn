// Review: what a pane changed (the daemon's diff: its worktree's branch since it branched off, or
// what isn't committed), file by file. A click on a line comments on it; the comments go to the
// pane's agent as one message (diff.ts).
import { useEffect, useState } from "react";
import { client } from "./client";
import { message, parseDiff, where, type Comment, type FileDiff, type Line } from "./diff";
import { Keys, Sheet, useEscape } from "./widgets";
import { useLatest } from "./util";

type Props = { id: number; name: string; onClose: () => void; onSent: (n: number) => void; report: (e: Error) => null };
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

/** One file's diff: its hunks' lines, each one a button to comment on, its comments under it. */
function FileView({ f, comments, editing, onEdit, onAdd, onRemove }: { f: FileDiff; comments: Comment[]; editing: Editing; onEdit: (e: Editing) => void; onAdd: (c: Comment) => void; onRemove: (c: Comment) => void }) {
  if (f.binary) return <p className="settings-help">A binary file: nothing to show line by line.</p>;
  if (!f.hunks.length) return <p className="settings-help">{f.status === "renamed" ? `Renamed from ${f.from}, its content as it was.` : "No lines changed."}</p>;
  return f.hunks.map((h, i) => (
    <div key={i} className="rv-hunk">
      <div className="rv-head">{h.header}</div>
      {h.lines.map((l, j) => (
        <div key={j}>
          <button className={"rv-line " + l.kind} title="Comment on this line" onClick={() => onEdit({ path: f.path, line: l })}>
            <span className="rv-num">{l.old ?? ""}</span>
            <span className="rv-num">{l.new ?? ""}</span>
            <span className="rv-text">
              {SIGN[l.kind]}
              {l.text}
            </span>
          </button>
          {comments
            .filter((c) => c.line === l)
            .map((c, k) => (
              <div key={k} className="rv-comment">
                <span>{c.text}</span>
                <button className="link" onClick={() => onRemove(c)}>
                  Remove
                </button>
              </div>
            ))}
          {editing?.line === l && <CommentBox onAdd={(text) => (onAdd({ path: f.path, line: l, text }), onEdit(null))} onCancel={() => onEdit(null)} />}
        </div>
      ))}
    </div>
  ));
}

/** The changed files, and what they're compared against (or why they can't be read). */
function FileList({ got, sel, onSel }: { got: Got; sel: number; onSel: (i: number) => void }) {
  if (!got) return <p className="settings-help">Reading…</p>;
  if ("error" in got) return <p className="vs-warn">{got.error}</p>;
  return (
    <>
      <p className="settings-help">{got.files.length ? got.against : `No changes: ${got.against}.`}</p>
      {got.files.map((x, i) => (
        <button key={x.path} className={"vs-account" + (i === sel ? " on" : "")} aria-current={i === sel} title={x.from ? `${x.from} → ${x.path}` : x.path} onClick={() => onSel(i)}>
          <span className="rv-path">{x.path}</span>
          <span className="vs-hint">{STATUS[x.status] || `+${x.adds} −${x.dels}`}</span>
        </button>
      ))}
    </>
  );
}

/** The foot: the comments so far, or (closing with some) whether to drop them; Send. */
function Foot({ comments, leaving, name, onClose, close, send }: { comments: Comment[]; leaving: boolean; name: string; onClose: () => void; close: () => void; send: () => void }) {
  const n = comments.length;
  const some = `${n} comment${n > 1 ? "s" : ""}`;
  return (
    <>
      <span>{leaving ? `${some} not sent.` : n ? `${some}: ${comments.map(where).join(", ")}` : "Click a line to comment on it."}</span>
      <span className="fe-spacer" />
      <button className={"btn" + (leaving ? " danger" : "")} onClick={leaving ? onClose : close}>
        {leaving ? "Close without sending" : "Close"}
      </button>
      <button className="btn primary" disabled={!n} onClick={send}>
        Send to {name}
      </button>
    </>
  );
}

export function Review(p: Props) {
  const [got, setGot] = useState<Got>(null);
  const [sel, setSel] = useState(0);
  const [comments, setComments] = useState<Comment[]>([]);
  const [editing, setEditing] = useState<Editing>(null);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => void client.request({ t: "diff", id: p.id }).then((m) => setGot({ files: parseDiff(m.text), against: m.against }), (e: Error) => setGot({ error: e.message })), []);
  // Escape: the comment being written goes first; comments not sent are asked about.
  const close = useLatest(() => (editing ? setEditing(null) : comments.length && !leaving ? setLeaving(true) : p.onClose()));
  useEscape(close);
  const send = () => client.request({ t: "send", id: p.id, text: message(comments) }).then(() => (p.onSent(comments.length), p.onClose()), p.report);

  const f = got && "files" in got ? got.files[sel] : undefined;
  return (
    <Sheet title={`Changes · ${p.name}`} className="review" onClose={close} foot={<Foot comments={comments} leaving={leaving} name={p.name} onClose={p.onClose} close={close} send={send} />}>
      <div className="vs">
        <nav className="vs-nav" aria-label="Changed files">
          <FileList got={got} sel={sel} onSel={setSel} />
        </nav>
        {f && (
          <section className="vs-body rv-body">
            <FileView f={f} comments={comments} editing={editing} onEdit={setEditing} onAdd={(c) => setComments([...comments, c])} onRemove={(c) => setComments(comments.filter((x) => x !== c))} />
          </section>
        )}
      </div>
    </Sheet>
  );
}
