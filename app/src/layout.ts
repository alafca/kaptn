// Layout model: projects → tabs → binary split tree of panes. Pure functions only.

export type Node = { pane: number } | { dir: "row" | "col"; ratio: number; a: Node; b: Node };
export type Tab = { id: string; name: string; root: Node | null; focus?: number };
export type Project = { id: string; name: string; path: string; tabs: Tab[]; tab: string };
export type Layout = { projects: Project[]; project: string };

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
    projects: l.projects.map((p) => ({
      ...p,
      tabs: p.tabs.map((t) => {
        const root = keep(t.root);
        return { ...t, root, focus: leaves(root).includes(t.focus ?? -1) ? t.focus : leaves(root)[0] };
      }),
    })),
  };
}
