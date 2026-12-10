// Layout model: workspaces → tabs → binary split tree of panes (the daemon's layout.rs has the same
// shape, and places, drops and follows panes itself). Pure functions only.

export type Node = { pane: number } | { dir: "row" | "col"; ratio: number; a: Node; b: Node };
/** `name` is set only when the user renamed it; otherwise the UI derives one. */
export type Tab = { id: string; name?: string; root: Node | null; focus?: number };
export type Workspace = { id: string; name?: string; path: string; tabs: Tab[]; tab: string };
/** `names`: user-given pane names by pane id. `views`: leaves that are the window's own views (the
 *  flow pane, an agent's Changes and Files panes) rather than panes, by id, with what each shows. `factory`: the flow being made in
 *  the flow factory. */
export type Layout = { workspaces: Workspace[]; workspace: string; names?: Record<string, string>; views?: Record<string, import("./flowModel").FlowView | import("./sideViews").SideView | import("./sideViews").NotesView>; factory?: import("./flowModel").FlowView };

/** Last path segment, for either slash style. */
export const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Folders compare as the OS does (case and a trailing slash aside), as the daemon's do. */
export const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
export const sameDir = (a: string, b: string) => norm(a) === norm(b);
/** `path` is `root` or a folder inside it (as `sameDir` compares). */
export const within = (path: string, root: string) => sameDir(path, root) || norm(path).startsWith(norm(root) + "\\");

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

/** Swaps two panes' places in the tree. */
export function swap(n: Node, a: number, b: number): Node {
  if ("pane" in n) return n.pane === a ? { pane: b } : n.pane === b ? { pane: a } : n;
  return { ...n, a: swap(n.a, a, b), b: swap(n.b, a, b) };
}

export type Side = "left" | "right" | "top" | "bottom";

/** Puts `put` (a pane or a whole tree) next to pane `target`, on `side` of it. */
function beside(n: Node, target: number, side: Side, put: Node): Node {
  if (!("pane" in n)) return { ...n, a: beside(n.a, target, side, put), b: beside(n.b, target, side, put) };
  if (n.pane !== target) return n;
  const dir = side === "left" || side === "right" ? "row" : "col";
  const first = side === "left" || side === "top";
  return { dir, ratio: 0.5, a: first ? put : n, b: first ? n : put };
}

/** Moves pane `src` next to pane `target`, on `side` of it. */
export function place(n: Node, src: number, target: number, side: Side): Node {
  if (src === target) return n;
  const without = remove(n, src);
  return without ? beside(without, target, side, { pane: src }) : n;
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

/** `next` (the daemon's, after a change made elsewhere) as this window was looking at it: its own
 *  active workspace, each workspace's active tab and each tab's focused pane, where those still
 *  exist. What one window looks at is its own; the shape is everyone's. */
export function keepView(next: Layout, mine: Layout | null): Layout {
  if (!mine) return next;
  const old = new Map(mine.workspaces.map((w) => [w.id, w]));
  const workspaces = next.workspaces.map((w) => {
    const was = old.get(w.id);
    if (!was) return w;
    const focus = new Map(was.tabs.map((t) => [t.id, t.focus]));
    const tabs = w.tabs.map((t) => {
      const f = focus.get(t.id);
      return f !== undefined && leaves(t.root).includes(f) ? { ...t, focus: f } : t;
    });
    return { ...w, tabs, tab: w.tabs.some((t) => t.id === was.tab) ? was.tab : w.tab };
  });
  return { ...next, workspaces, workspace: workspaces.some((w) => w.id === mine.workspace) ? mine.workspace : next.workspace };
}

/** Whether pane `id` is in a workspace (the Captain's agents aren't). */
export const placed = (l: Layout, id: number) => l.workspaces.some((w) => w.tabs.some((t) => leaves(t.root).includes(id)));

/** The panes in no workspace: the agents Captain chats started (`captains`; older ones already in a
 *  tab stay there), and any other (`rest`: one a window hasn't placed yet). */
export function unplaced(l: Layout, panes: Record<number, { thread?: number }>) {
  const inTabs = new Set(l.workspaces.flatMap((w) => w.tabs.flatMap((t) => leaves(t.root))));
  const out = Object.keys(panes).map(Number).filter((id) => !inTabs.has(id));
  return { captains: out.filter((id) => panes[id].thread !== undefined), rest: out.filter((id) => panes[id].thread === undefined) };
}

/** The layout with pane `id` in view: its workspace and tab active, the pane focused. */
export function reveal(l: Layout, id: number): Layout {
  const w = l.workspaces.find((w) => w.tabs.some((t) => leaves(t.root).includes(id)));
  const t = w?.tabs.find((t) => leaves(t.root).includes(id));
  if (!w || !t) return l;
  return { ...l, workspace: w.id, workspaces: l.workspaces.map((x) => (x.id === w.id ? { ...x, tab: t.id, tabs: x.tabs.map((y) => (y.id === t.id ? { ...y, focus: id } : y)) } : x)) };
}

export const activeWs = (l: Layout) => l.workspaces.find((w) => w.id === l.workspace) ?? l.workspaces[0];
export const activeTab = (w: Workspace) => w.tabs.find((t) => t.id === w.tab) ?? w.tabs[0];
/** The focused pane of the active tab. */
export const focused = (l: Layout) => activeTab(activeWs(l)).focus;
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

// ---- edits the window makes (App.tsx), as plain functions of the layout ----

/** A new pane placed: its own tab, alone in the active tab ("here"), or split off the focused pane. */
export function placeNew(l: Layout, id: number, where: "right" | "down" | "tab" | "here"): Layout {
  if (where === "tab") {
    const tab: Tab = { id: uid(), root: { pane: id }, focus: id };
    return mapWs(l, (w) => ({ ...w, tabs: [...w.tabs, tab], tab: tab.id }));
  }
  // "here" fills an empty tab; one that has panes by now (the user moved on while it started) gets
  // it beside them: placing a pane never drops others from the layout.
  return mapTab(l, (t) => ({ ...t, root: where === "here" && !t.root ? { pane: id } : split(t.root, t.focus, where === "down" ? "col" : "row", id), focus: id }));
}

/** A tab gone from its workspace; the last one leaves an empty tab behind. */
export function withoutTab(l: Layout, wsId: string, tabId: string): Layout {
  return mapWs(
    l,
    (w) => {
      const tabs = w.tabs.filter((t) => t.id !== tabId);
      if (!tabs.length) tabs.push({ id: uid(), root: null });
      return { ...w, tabs, tab: tabs.some((t) => t.id === w.tab) ? w.tab : tabs[tabs.length - 1].id };
    },
    wsId,
  );
}

/** Tab `src`'s panes moved into tab `into` of the active workspace, which is shown: next to its pane
 *  `at.pane` (on `at.side`), else right of all its panes (or filling it, empty); `src` goes. */
export function mergeTab(l: Layout, src: string, into: string, at?: { pane: number; side: Side }): Layout {
  const w = activeWs(l);
  const from = w.tabs.find((t) => t.id === src);
  const to = w.tabs.find((t) => t.id === into && t.id !== src);
  if (!from?.root || !to || (at && !leaves(to.root).includes(at.pane))) return l;
  const root: Node = !to.root ? from.root : at ? beside(to.root, at.pane, at.side, from.root) : { dir: "row", ratio: 0.5, a: to.root, b: from.root };
  const tabs = w.tabs.filter((t) => t !== from).map((t) => (t === to ? { ...t, root, focus: from.focus ?? leaves(from.root)[0] } : t));
  return mapWs(l, () => ({ ...w, tabs, tab: to.id }));
}

/** A workspace gone; the last one leaves an empty one behind. */
export function withoutWorkspace(l: Layout, id: string): Layout {
  const workspaces = l.workspaces.filter((w) => w.id !== id);
  if (!workspaces.length) workspaces.push(newWorkspace(""));
  return { ...l, workspaces, workspace: workspaces.some((w) => w.id === l.workspace) ? l.workspace : workspaces[0].id };
}

/** The next (1) or previous (-1) tab of the active workspace, round. */
export const cycleTab = (l: Layout, d: number) =>
  mapWs(l, (w) => {
    const i = w.tabs.findIndex((t) => t.id === activeTab(w).id);
    return { ...w, tab: w.tabs[(i + d + w.tabs.length) % w.tabs.length].id };
  });

/** The next (1) or previous (-1) pane of the active tab focused, round (in reading order). */
export const cyclePane = (l: Layout, d: number) =>
  mapTab(l, (t) => {
    const ids = leaves(t.root);
    return ids.length ? { ...t, focus: ids[(ids.indexOf(t.focus ?? ids[0]) + d + ids.length) % ids.length] } : t;
  });

/** The next (1) or previous (-1) workspace, round. */
export function cycleWorkspace(l: Layout, d: number): Layout {
  const i = l.workspaces.findIndex((w) => w.id === activeWs(l).id);
  return { ...l, workspace: l.workspaces[(i + d + l.workspaces.length) % l.workspaces.length].id };
}

/** A pane's own name; none (empty) gives it back its automatic one. */
export function namePane(l: Layout, id: string, name?: string): Layout {
  const names = { ...l.names };
  if (name) names[id] = name;
  else delete names[id];
  return { ...l, names };
}
