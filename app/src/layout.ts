// Layout model: workspaces → tabs → binary split tree of panes. Pure functions only.

export type Node = { pane: number } | { dir: "row" | "col"; ratio: number; a: Node; b: Node };
/** `name` is set only when the user renamed it; otherwise the UI derives one. */
export type Tab = { id: string; name?: string; root: Node | null; focus?: number };
export type Workspace = { id: string; name?: string; path: string; tabs: Tab[]; tab: string };
/** `names`: user-given pane names by pane id. */
export type Layout = { workspaces: Workspace[]; workspace: string; names?: Record<string, string> };

/** Last path segment, for either slash style. */
export const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** A path as the pane's shell reads it, quoted only when it has to be: '…' (PowerShell on Windows,
 *  where "…" would expand `$(…)`; it also ends strings at curly single quotes), '…' elsewhere. */
export function shellQuote(p: string, windows: boolean) {
  if (windows) return /^[\w:.\\/-]+$/.test(p) ? p : `'${p.replace(/['‘’‚‛]/g, "$&$&")}'`;
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`;
}

export const uid = () => Math.random().toString(36).slice(2, 10);

export function leaves(n: Node | null): number[] {
  if (!n) return [];
  return "pane" in n ? [n.pane] : [...leaves(n.a), ...leaves(n.b)];
}

/** Replaces leaf `target` with a split holding it and `pane` ("row" = side by side). */
export function split(n: Node | null, target: number | undefined, dir: "row" | "col", pane: number): Node {
  if (!n) return { pane };
  if ("pane" in n) return n.pane === target ? { dir, ratio: 0.5, a: n, b: { pane } } : n;
  return { ...n, a: split(n.a, target, dir, pane), b: split(n.b, target, dir, pane) };
}

/** Removes leaf `pane`; its sibling takes the parent's place. */
export function remove(n: Node | null, pane: number): Node | null {
  if (!n) return null;
  if ("pane" in n) return n.pane === pane ? null : n;
  const a = remove(n.a, pane);
  const b = remove(n.b, pane);
  if (!a) return b;
  if (!b) return a;
  return { ...n, a, b };
}

/** Sets the ratio of the split at `path` (a string of "a"/"b" steps from the root). */
export function setRatio(n: Node, path: string, ratio: number): Node {
  if ("pane" in n) return n;
  if (!path) return { ...n, ratio: Math.min(0.9, Math.max(0.1, ratio)) };
  const [step, rest] = [path[0] as "a" | "b", path.slice(1)];
  return { ...n, [step]: setRatio(n[step], rest, ratio) };
}

/** Drops every pane the daemon no longer has (it restarted, or the process exited while we were away). */
export function prune(l: Layout, alive: Set<number>): Layout {
  const keep = (n: Node | null): Node | null =>
    leaves(n).filter((p) => !alive.has(p)).reduce<Node | null>((acc, p) => remove(acc, p), n);
  return {
    ...l,
    workspaces: l.workspaces.map((p) => ({
      ...p,
      tabs: p.tabs.map((t) => {
        const root = keep(t.root);
        return { ...t, root, focus: leaves(root).includes(t.focus ?? -1) ? t.focus : leaves(root)[0] };
      }),
    })),
  };
}

/** Swaps two panes' places in the tree. */
export function swap(n: Node, a: number, b: number): Node {
  if ("pane" in n) return n.pane === a ? { pane: b } : n.pane === b ? { pane: a } : n;
  return { ...n, a: swap(n.a, a, b), b: swap(n.b, a, b) };
}

export type Side = "left" | "right" | "top" | "bottom";

/** Moves pane `src` next to pane `target`, on `side` of it. */
export function place(n: Node, src: number, target: number, side: Side): Node {
  if (src === target) return n;
  const without = remove(n, src);
  if (!without) return n;
  const put = (m: Node): Node => {
    if ("pane" in m) {
      if (m.pane !== target) return m;
      const dir = side === "left" || side === "right" ? "row" : "col";
      const first = side === "left" || side === "top";
      return { dir, ratio: 0.5, a: first ? { pane: src } : m, b: first ? m : { pane: src } };
    }
    return { ...m, a: put(m.a), b: put(m.b) };
  };
  return put(without);
}

/** Returns `list` with the item at `from` moved to index `to`. */
export function move<T>(list: T[], from: number, to: number): T[] {
  const out = [...list];
  out.splice(to, 0, ...out.splice(from, 1));
  return out;
}

export const newWorkspace = (path: string): Workspace => {
  const tab = uid();
  return { id: uid(), path, tab, tabs: [{ id: tab, root: null }] };
};

/** A pane started by `kaptn pane spawn`: beside `near` (the pane that asked) wherever that is, else
 *  in a new tab of the current workspace. Focus stays where it is.
 *  ponytail: with several windows open each one places it; first layout wins, the rest are no-ops. */
export function placeNew(l: Layout, id: number, near?: number | null): Layout {
  if (allPanes(l).includes(id)) return l;
  const holds = (t: Tab) => near != null && leaves(t.root).includes(near);
  if (l.workspaces.some((w) => w.tabs.some(holds))) {
    return { ...l, workspaces: l.workspaces.map((w) => ({ ...w, tabs: w.tabs.map((t) => (holds(t) ? { ...t, root: split(t.root, near!, "row", id) } : t)) })) };
  }
  const tab: Tab = { id: uid(), root: { pane: id }, focus: id };
  return mapWs(l, (w) => ({ ...w, tabs: [...w.tabs, tab] }));
}

/** A workspace's folder (`path`) is where its new panes start. A `cd` in its focused pane moves it. */
export const followCd = (l: Layout, pane: number, cwd: string): Layout =>
  l.workspaces.some((w) => activeTab(w).focus === pane && w.path !== cwd)
    ? { ...l, workspaces: l.workspaces.map((w) => (activeTab(w).focus === pane ? { ...w, path: cwd } : w)) }
    : l;

export const activeWs = (l: Layout) => l.workspaces.find((w) => w.id === l.workspace) ?? l.workspaces[0];
export const activeTab = (w: Workspace) => w.tabs.find((t) => t.id === w.tab) ?? w.tabs[0];
/** The focused pane of the active tab. */
export const focused = (l: Layout) => activeTab(activeWs(l)).focus;
export const allPanes = (l: Layout) => l.workspaces.flatMap((w) => w.tabs.flatMap((t) => leaves(t.root)));
export const mapWs = (l: Layout, f: (w: Workspace) => Workspace, id = activeWs(l).id): Layout => ({
  ...l,
  workspaces: l.workspaces.map((w) => (w.id === id ? f(w) : w)),
});
export const mapTab = (l: Layout, f: (t: Tab) => Tab, id?: string) =>
  mapWs(l, (w) => {
    const target = id ?? activeTab(w).id;
    return { ...w, tabs: w.tabs.map((t) => (t.id === target ? f(t) : t)) };
  });

/** The most urgent state among panes: needs you > working > done > idle. */
const RANK = ["idle", "done", "working", "needs"];
export const worst = (states: (string | undefined)[]) =>
  states.reduce<string>((a, s) => (RANK.indexOf(s ?? "idle") > RANK.indexOf(a) ? s! : a), "idle");

/** Turns whatever the daemon stored into a valid layout over the panes that are actually alive. */
export function restore(raw: unknown, alive: number[]): Layout {
  const r = (raw ?? {}) as Partial<Layout>;
  let l: Layout = r.workspaces?.length
    ? prune({ workspaces: r.workspaces, workspace: r.workspace ?? "", names: r.names }, new Set(alive))
    : { workspaces: [newWorkspace("")], workspace: "" };
  if (!l.workspaces.some((w) => w.id === l.workspace)) l = { ...l, workspace: l.workspaces[0].id };
  // Panes the layout doesn't know about (an older window, the CLI) get a tab so they're never invisible.
  const orphans = alive.filter((id) => !allPanes(l).includes(id));
  if (orphans.length) {
    const root = orphans.slice(1).reduce<Node>((n, id, i) => split(n, orphans[i], "row", id), { pane: orphans[0] });
    const tab: Tab = { id: uid(), root, focus: orphans[0] };
    l = { ...l, workspaces: l.workspaces.map((w, i) => (i === 0 ? { ...w, tabs: [...w.tabs, tab] } : w)) };
  }
  return l;
}
