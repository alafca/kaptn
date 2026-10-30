// An agent's (or a flow run's) folder, beside it: its files as a tree, those it changed marked (and
// a filter to only those), a name to find one by; a file opens in its diff if it changed, else in
// the editor (files_pane.rs). Editing as in the Changes pane: once nothing works in the folder.
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { client } from "./client";
import { notes, useChanges, Comments, FileView } from "./ChangesPane";
import { parseDiff, type Comment, type FileDiff } from "./diff";
import type { Of } from "./protocol";
import type { SideProps } from "./sideViews";
import { arrowRows } from "./widgets";

/** A folder of the tree: its folders and its files, by name. */
type Dir = { dirs: Map<string, Dir>; files: string[] };

/** The paths as a tree of folders (sorted: folders first, then files, each by name). */
function treeOf(paths: string[]): Dir {
  const root: Dir = { dirs: new Map(), files: [] };
  for (const p of [...paths].sort()) {
    const parts = p.split("/");
    let d = root;
    for (const part of parts.slice(0, -1)) d = d.dirs.get(part) ?? (d.dirs.set(part, { dirs: new Map(), files: [] }), d.dirs.get(part)!);
    d.files.push(p);
  }
  return root;
}

/** A file that didn't change, to open as one: no hunks. */
const unchanged = (path: string): FileDiff => ({ path, status: "modified", binary: false, hunks: [], adds: 0, dels: 0 });

export function FilesPane(p: SideProps) {
  const [data, reload] = useChanges(p.of, p.report);
  const changes = useMemo(() => parseDiff(data?.text ?? ""), [data?.text]);
  const [files, setFiles] = useState<string[]>();
  const [find, setFind] = useState("");
  const [only, setOnly] = useState(false);
  const [sel, setSel] = useState<string>();
  const key = JSON.stringify(p.of ?? null);
  const [comments, setComments] = useState<Comment[]>(() => notes.get(key) ?? []);
  useEffect(() => void notes.set(key, comments), [comments]);
  // Listed again when its changes do (a file added or gone).
  useEffect(() => void (p.of && client.request({ t: "files", of: p.of }).then((m) => setFiles(m.files), p.report)), [key, data?.text]);
  if (!p.of) return <p className="side-none">No run yet: start one in the flow pane.</p>;
  if (!files || !data) return <p className="side-none">Reading…</p>;
  const changed = new Map(changes.map((f) => [f.path, f]));
  // The files there are, and those it deleted (no longer there, still changes).
  const all = [...new Set([...files, ...changed.keys()])];
  const shown = all.filter((f) => (!only || changed.has(f)) && f.toLowerCase().includes(find.toLowerCase()));
  const file = sel === undefined ? undefined : (changed.get(sel) ?? unchanged(sel));
  return (
    <div className="changes files">
      {data.locked && <p className="side-lock">{p.name} is working: comment now, edit once it's done.</p>}
      <div className="changes-body">
        <div className="files-side">
          <div className="files-find">
            <input type="search" placeholder="Find a file" aria-label="Find a file" value={find} onChange={(e) => setFind(e.target.value)} />
            <button className="btn" aria-pressed={only} aria-label="Changed only" title="Only the files it changed" onClick={() => setOnly(!only)}>
              Changed
            </button>
          </div>
          <Tree dir={treeOf(shown)} changed={changed} sel={sel} onSel={setSel} open={!!find || only} />
        </div>
        {file ? (
          <FileView key={file.path} side={p} of={p.of} file={file} diff={data.text} locked={data.locked} onComment={(c) => setComments((cs) => [...cs, c])} reload={reload} />
        ) : (
          <p className="side-none">Pick a file.</p>
        )}
      </div>
      <Comments comments={comments} onChange={setComments} {...p} of={p.of as Of} />
    </div>
  );
}

type TreeProps = { dir: Dir; changed: Map<string, FileDiff>; sel?: string; onSel: (path: string) => void; open: boolean };

/** The tree: folders fold (all open while finding, or showing only what changed); arrows move
 *  between rows, Enter opens one. */
function Tree(t: TreeProps) {
  const [shut, setShut] = useState(new Set<string>());
  const toggle = (path: string) => setShut((s) => (s.delete(path) ? new Set(s) : new Set(s).add(path)));
  return (
    <ul className="files-tree" aria-label="Files" onKeyDown={arrowRows("[data-row]")}>
      <Level {...t} prefix="" depth={0} shut={t.open ? new Set() : shut} toggle={toggle} />
    </ul>
  );
}

type LevelProps = TreeProps & { prefix: string; depth: number; shut: Set<string>; toggle: (path: string) => void };

/** One folder's rows: its folders (each with its own, unless shut), then its files. */
function Level({ dir, prefix, depth, shut, toggle, ...t }: LevelProps) {
  const pad = { paddingLeft: `calc(${depth} * var(--sp-5) + var(--sp-3))` };
  return (
    <>
      {[...dir.dirs].map(([name, d]) => {
        const path = prefix + name;
        const closed = shut.has(path);
        return (
          <li key={path}>
            <button data-row style={pad} aria-expanded={!closed} onClick={() => toggle(path)}>
              {closed ? <ChevronRight size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
              {name}
            </button>
            {!closed && (
              <ul>
                <Level dir={d} prefix={path + "/"} depth={depth + 1} shut={shut} toggle={toggle} {...t} />
              </ul>
            )}
          </li>
        );
      })}
      {dir.files.map((f) => (
        <li key={f}>
          <button data-row data-file={f} style={pad} aria-current={f === t.sel} onClick={() => t.onSel(f)} title={f}>
            <span className={"change-mark " + (t.changed.get(f)?.status ?? "")}>{t.changed.get(f)?.status[0].toUpperCase()}</span>
            {f.slice(prefix.length)}
          </button>
        </li>
      ))}
    </>
  );
}
