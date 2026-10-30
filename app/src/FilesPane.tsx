// An agent's (or a flow run's) folder, beside it: its files as a tree, those it changed marked (and
// a filter to only those), a name to find one by; a file opens in its diff if it changed, else in
// the editor (files_pane.rs). Editing as in the Changes pane: once nothing works in the folder.
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { client } from "./client";
import { useChanges, useComments, Comments, FileView } from "./ChangesPane";
import { parseDiff, type FileDiff } from "./diff";
import type { SideProps } from "./sideViews";
import { arrowRows } from "./widgets";

/** A folder of the tree: its folders and its files, by name. */
type Dir = { dirs: Map<string, Dir>; files: string[] };

/** The paths as a tree of folders (each folder's, and its files, by name). */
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

/** Its files (listed again when its changes are), and those changed by path: a renamed one by its
 *  old name too. */
function useFiles(p: SideProps, text: string | undefined) {
  const key = JSON.stringify(p.of ?? null);
  const [files, setFiles] = useState<{ key: string; files: string[] }>();
  useEffect(() => {
    if (!p.of) return;
    void client.request({ t: "files", of: p.of }).then((m) => setFiles({ key, files: m.files }), p.report);
  }, [key, text]);
  const changed = useMemo(() => new Map(parseDiff(text ?? "").flatMap((f) => [[f.path, f] as const, ...(f.from ? [[f.from, f] as const] : [])])), [text]);
  // Not another run's (a late reply), with the files deleted (gone from the folder, still changes).
  const all = useMemo(() => (files?.key === key ? [...new Set([...files.files, ...changed.keys()])] : undefined), [files, changed, key]);
  return { all, changed };
}

export function FilesPane(p: SideProps) {
  const [data, reload] = useChanges(p.of, p.report);
  const { all, changed } = useFiles(p, data?.text);
  const [find, setFind] = useState("");
  const looking = useDeferredValue(find);
  const [only, setOnly] = useState(false);
  const [sel, setSel] = useState<string>();
  const [comments, setComments] = useComments(p.of);
  useEffect(() => setSel(undefined), [JSON.stringify(p.of ?? null)]);
  const tree = useMemo(() => treeOf((all ?? []).filter((f) => (!only || changed.has(f)) && f.toLowerCase().includes(looking.toLowerCase()))), [all, changed, only, looking]);
  if (!p.of) return <p className="side-none">No run yet: start one in the flow pane.</p>;
  if (!all || !data) return <p className="side-none">Reading…</p>;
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
          <Tree dir={tree} changed={changed} sel={sel} onSel={setSel} open={!!looking || only} />
        </div>
        {file ? (
          <FileView key={file.path} side={p} of={p.of} file={file} changed={changed.has(file.path)} diff={data.text} locked={data.locked} onComment={(c) => setComments((cs) => [...cs, c])} reload={reload} />
        ) : (
          <p className="side-none">Pick a file.</p>
        )}
      </div>
      <Comments comments={comments} onChange={(cs) => setComments(() => cs)} {...p} of={p.of} />
    </div>
  );
}

type TreeProps = { dir: Dir; changed: Map<string, FileDiff>; sel?: string; onSel: (path: string) => void; open: boolean };

/** The tree: folders start folded (all open while finding, or showing only what changed); arrows
 *  move between rows, Enter opens one. */
function Tree(t: TreeProps) {
  const [opened, setOpened] = useState(new Set<string>());
  const toggle = (path: string) => !t.open && setOpened((s) => (s.delete(path) ? new Set(s) : new Set(s).add(path)));
  return (
    <ul className="files-tree" aria-label="Files" onKeyDown={arrowRows("[data-row]")}>
      <Level {...t} prefix="" depth={0} isOpen={(path) => t.open || opened.has(path)} toggle={toggle} />
    </ul>
  );
}

type LevelProps = TreeProps & { prefix: string; depth: number; isOpen: (path: string) => boolean; toggle: (path: string) => void };

/** One folder's rows: its folders (each with its own, when open), then its files. */
function Level({ dir, prefix, depth, isOpen, toggle, ...t }: LevelProps) {
  const pad = { paddingLeft: `calc(${depth} * var(--sp-5) + var(--sp-3))` };
  return (
    <>
      {[...dir.dirs].map(([name, d]) => {
        const path = prefix + name;
        const open = isOpen(path);
        return (
          <li key={path}>
            <button data-row style={pad} aria-expanded={open} onClick={() => toggle(path)}>
              {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
              {name}
            </button>
            {open && (
              <ul>
                <Level dir={d} prefix={path + "/"} depth={depth + 1} isOpen={isOpen} toggle={toggle} {...t} />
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
