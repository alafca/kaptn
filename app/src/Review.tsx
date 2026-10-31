// Review: what a worktree left behind holds (its pane is gone; the daemon's diff of its branch since
// it branched off), file by file, to read before keeping or ending it. A pane's own changes are its
// Changes pane's (ChangesPane.tsx), where they're commented on, edited and shipped.
import { useEffect, useState } from "react";
import { client } from "./client";
import { parseDiff, type FileDiff } from "./diff";
import { Sheet, useEscape } from "./widgets";
import { shortPath } from "./format";

type Props = { path: string; name: string; onClose: () => void };
type Got = { files: FileDiff[]; against: string } | { error: string } | null;

const SIGN = { add: "+", del: "-", ctx: " " } as const;
const STATUS = { added: "new", deleted: "deleted", renamed: "renamed", modified: "" } as const;
/** Lines shown of a file before "Show all": a lockfile can have tens of thousands. */
const SHOWN = 2000;

/** One file's diff: its hunks and their lines, the first SHOWN of them until asked for all. */
function FileView({ f }: { f: FileDiff }) {
  const [all, setAll] = useState(false);
  if (f.binary) return <p className="settings-help">A binary file: nothing to show line by line.</p>;
  if (!f.hunks.length) return <p className="settings-help">{f.status === "renamed" ? `Renamed from ${f.from}, its content as it was.` : "No lines changed."}</p>;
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
                <div key={j} className={"rv-line " + l.kind}>
                  <span className="rv-num">{l.old ?? ""}</span>
                  <span className="rv-num">{l.new ?? ""}</span>
                  <span className="rv-text">
                    {SIGN[l.kind]}
                    {l.text}
                  </span>
                </div>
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

export function Review(p: Props) {
  const [got, setGot] = useState<Got>(null);
  const [sel, setSel] = useState(0);
  useEffect(() => void client.request({ t: "diff", path: p.path }).then((m) => setGot({ files: parseDiff(m.text), against: m.against }), (e: Error) => setGot({ error: e.message })), []);
  useEscape(p.onClose);
  const f = got && "files" in got ? got.files[sel] : undefined;
  return (
    <Sheet title={`Changes · ${p.name}`} className="review" onClose={p.onClose}>
      <div className="vs">
        <nav className="vs-nav" aria-label="Changed files">
          <FileList got={got} sel={sel} onSel={setSel} />
        </nav>
        {f && (
          <section className="vs-body rv-body">
            <FileView key={f.path} f={f} />
          </section>
        )}
      </div>
    </Sheet>
  );
}
