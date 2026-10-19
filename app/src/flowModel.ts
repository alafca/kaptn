// A flow as the editor edits it: the flow file's TOML as JSON (docs/FLOWS.md), and the edits the
// canvas makes to it. Pure functions only; the daemon checks the result (flowcheck) and runs it.

export type Access = "read-only" | "edit";
export type FlowNode = {
  id: string;
  agent?: string;
  account?: string;
  role?: string;
  model?: string;
  effort?: string;
  access?: Access;
  run?: string;
  ask?: string;
  exit?: string;
  after?: string[];
  if_approved?: string[];
  if_rejected?: string[];
  route_from?: string[];
  again?: string[];
  rounds?: number;
  pane?: string;
  minutes?: number;
  budget?: number;
  at?: [number, number];
  instructions?: string;
  task?: string;
};
export type Flow = {
  name?: string;
  description?: string;
  minutes?: number;
  budget?: number;
  input_file?: string;
  vars?: Record<string, string>;
  node?: FlowNode[];
};
export type Kind = "agent" | "check" | "checkpoint" | "exit";

/** A flow's place in the window, kept in the layout: the folder it's for, its file (none: a new
 *  one), and in the flow factory the draft as it is now and as last saved. An orchestrator pane
 *  (`views`) shows its file and the run it started last (a draft there is from before the factory:
 *  edited in the factory). */
export type FlowView = { kind: "flow"; cwd: string; file?: string; from?: string; draft?: Flow; saved?: string; run?: string };

/** Where the run starts: a node with it in `after` starts with the run. */
export const ENTRY = "entry";

/** A link's kind: then (`after`), a condition, a route (one of an agent node's, which it chooses),
 *  or a loop back (`again`, on the node it goes back from). */
export type LinkKind = "then" | "approved" | "rejected" | "route" | "loop";
export type Link = { from: string; to: string; kind: LinkKind };
const INTO = { then: "after", approved: "if_approved", rejected: "if_rejected", route: "route_from" } as const;
type Into = keyof typeof INTO;
const INTOS = Object.keys(INTO) as Into[];

export const kindOf = (n: FlowNode): Kind => (n.run !== undefined ? "check" : n.ask !== undefined ? "checkpoint" : n.exit !== undefined ? "exit" : "agent");
export const nodes = (f: Flow) => f.node ?? [];
export const find = (f: Flow, id: string) => nodes(f).find((n) => n.id === id);

/** A node id: what the format takes (letters, digits, - and _). */
const validId = (id: string) => /^[A-Za-z0-9_-]+$/.test(id);

/** The nodes `n` waits for: where its links of every kind come from (not the entry). */
const befores = (n: FlowNode) => INTOS.flatMap((k) => n[INTO[k]] ?? []).filter((b) => b !== ENTRY);

/** Every link in the flow: into each node, by kind (the entry's too), and its loops back. */
export function links(f: Flow): Link[] {
  return nodes(f).flatMap((n) => [...INTOS.flatMap((kind) => (n[INTO[kind]] ?? []).map((from) => ({ from, to: n.id, kind }))), ...(n.again ?? []).map((to) => ({ from: n.id, to, kind: "loop" as const }))]);
}

/** The nodes `id` comes after, directly or not. */
export function ancestors(f: Flow, id: string): Set<string> {
  const seen = new Set<string>();
  const n = find(f, id);
  const todo = n ? befores(n) : [];
  while (todo.length) {
    const a = todo.pop()!;
    if (!seen.has(a)) {
      seen.add(a);
      const b = find(f, a);
      if (b) todo.push(...befores(b));
    }
  }
  return seen;
}

const BASE: Record<Kind, string> = { agent: "agent", check: "tests", checkpoint: "human", exit: "done" };

/** A fresh id for a new node of `kind`: "tests", then "tests-2"… */
export function freshId(f: Flow, kind: Kind) {
  const base = BASE[kind];
  if (!find(f, base)) return base;
  let i = 2;
  while (find(f, `${base}-${i}`)) i++;
  return `${base}-${i}`;
}

/** A new node of `kind` at `at`; an agent node takes `agent`. */
export function newNode(f: Flow, kind: Kind, at: [number, number], agent?: string): FlowNode {
  const id = freshId(f, kind);
  const fields: Record<Kind, Partial<FlowNode>> = {
    agent: { agent, task: "{input}" },
    check: { run: "{check}" },
    checkpoint: { ask: "Go on?" },
    exit: { exit: "The change" },
  };
  return { id, ...fields[kind], at };
}

const withNodes = (f: Flow, node: FlowNode[]): Flow => ({ ...f, node });

/** `o` without its undefined fields and empty lists (the file leaves them out). */
export function clean<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length))) as T;
}

/** A name typed in as an id: what the format takes of it. */
export const toId = (s: string) => s.replace(/[^\w-]/g, "");

/** The view's draft isn't as it was last saved. */
export const isDirty = (v: FlowView) => !!v.draft && JSON.stringify(v.draft) !== v.saved;
/** The same flow file: its name, where it's kept, the folder. */
export const sameFile = (a: FlowView, b: FlowView) => a.file === b.file && a.from === b.from && a.cwd === b.cwd;

export const addNode = (f: Flow, n: FlowNode) => withNodes(f, [...nodes(f), n]);

/** Changes node `id`'s fields; `undefined` removes one. */
export function patch(f: Flow, id: string, p: Partial<FlowNode>): Flow {
  return withNodes(
    f,
    nodes(f).map((n) => (n.id === id ? clean({ ...n, ...p }) : n)),
  );
}

/** Why a link of `kind` from `from` to `to` can't be, or null when it can. */
export function whyNot(f: Flow, l: Link): string | null {
  const { from, to, kind } = l;
  if (to === ENTRY) return "nothing links to the entry";
  if (from === ENTRY) return whyNotStart(f, l);
  const [a, b] = [find(f, from), find(f, to)];
  if (!a || !b || from === to) return "a link goes from one step to another";
  if (kindOf(a) === "exit") return "nothing comes after the exit";
  if (kind === "loop") return whyNotLoop(f, l);
  if (links(f).some((x) => x.from === from && x.to === to && x.kind !== "loop")) return `${from} links to ${to} already`;
  if (ancestors(f, from).has(to)) return `${to} comes before ${from}: that would go round in a circle (a loop back does it, with its rounds)`;
  return kind === "route" && kindOf(a) !== "agent" ? "only an agent chooses a route" : null;
}

const whyNotStart = (f: Flow, { to, kind }: Link) => (kind !== "then" ? "the entry only starts steps (a then link)" : find(f, to)?.after?.includes(ENTRY) ? `${to} starts with the run already` : null);

function whyNotLoop(f: Flow, { from, to }: Link) {
  if (!ancestors(f, from).has(to)) return `a loop goes back to a step before ${from}`;
  return find(f, from)?.again?.includes(to) ? `${from} loops back to ${to} already` : null;
}

/** With the link, unless it can't be (`whyNot`): then the flow as it was. */
export function link(f: Flow, l: Link): Flow {
  if (whyNot(f, l)) return f;
  if (l.kind === "loop") {
    const n = find(f, l.from)!;
    return patch(f, l.from, { again: [...(n.again ?? []), l.to], rounds: n.rounds ?? 2 });
  }
  const n = find(f, l.to)!;
  const field = INTO[l.kind];
  return patch(f, l.to, { [field]: [...(n[field] ?? []), l.from] });
}

export function unlink(f: Flow, l: Link): Flow {
  const n = find(f, l.kind === "loop" ? l.from : l.to);
  if (!n) return f;
  if (l.kind === "loop") {
    const again = (n.again ?? []).filter((t) => t !== l.to);
    return patch(f, l.from, { again, rounds: again.length ? n.rounds : undefined });
  }
  const field = INTO[l.kind];
  return patch(f, l.to, { [field]: (n[field] ?? []).filter((x) => x !== l.from) });
}

/** Link `was` as `now` (another kind, or other ends); the flow as it was if `now` can't be. */
export function relink(f: Flow, was: Link, now: Link): Flow {
  const without = unlink(f, was);
  const out = link(without, now);
  return out === without ? f : out;
}

/** Without node `id`, and without what pointed at it. */
export function removeNode(f: Flow, id: string): Flow {
  const drop = (l?: string[]) => (l ?? []).filter((x) => x !== id);
  const rest = nodes(f).filter((n) => n.id !== id);
  return withNodes(
    f,
    rest.map((n) => {
      const again = drop(n.again);
      const into = Object.fromEntries(INTOS.map((k) => [INTO[k], drop(n[INTO[k]])]));
      return clean({ ...n, ...into, again, pane: n.pane === id ? undefined : n.pane, rounds: again.length ? n.rounds : undefined });
    }),
  );
}

/** Node `from` called `to`, everywhere it's named. Refused when `to` is taken or not an id. */
export function rename(f: Flow, from: string, to: string): Flow {
  if (from === to || !validId(to) || to === ENTRY || find(f, to)) return f;
  const swap = (x: string) => (x === from ? to : x);
  const list = (l?: string[]) => l?.map(swap);
  return withNodes(
    f,
    nodes(f).map((n) => clean({ ...n, id: swap(n.id), ...Object.fromEntries(INTOS.map((k) => [INTO[k], list(n[INTO[k]])])), again: list(n.again), pane: n.pane && swap(n.pane) })),
  );
}

/** Columns: a node goes one column after the last of the nodes it comes after (`before`, among
 *  `ids`; one that would go round in a circle is left out). For a flow's steps and a run's nodes. */
export function depthBy(ids: string[], before: (id: string) => string[]): Map<string, number> {
  const d = new Map<string, number>();
  const of = (id: string, seen: string[]): number => {
    if (d.has(id)) return d.get(id)!;
    const bs = before(id).filter((a) => !seen.includes(a) && ids.includes(a));
    const v = bs.length ? 1 + Math.max(...bs.map((b) => of(b, [...seen, id]))) : 0;
    d.set(id, v);
    return v;
  };
  ids.forEach((id) => of(id, []));
  return d;
}

export const depth = (f: Flow) =>
  depthBy(
    nodes(f).map((n) => n.id),
    (id) => befores(find(f, id)!),
  );

export const COL = 230;
export const ROW = 110;

/** Where each node is drawn: where it was put (`at`), else by its column and its place in it. */
export function positions(f: Flow): Map<string, [number, number]> {
  const d = depth(f);
  const inCol = new Map<number, number>();
  const out = new Map<string, [number, number]>();
  for (const n of nodes(f)) {
    const c = d.get(n.id) ?? 0;
    const row = inCol.get(c) ?? 0;
    inCol.set(c, row + 1);
    out.set(n.id, n.at ?? [COL * (c + 1), ROW * row]);
  }
  return out;
}

/** A new node of `kind`, linked to nothing, drawn right of `near` (or of everything), below what's
 *  there already. */
export function addFloating(f: Flow, kind: Kind, near: string | undefined, agent: string): { flow: Flow; id: string } {
  const at = positions(f);
  const [x, y] = near && at.has(near) ? at.get(near)! : [Math.max(0, ...[...at.values()].map((p) => p[0])), 0];
  const taken = (p: [number, number]) => [...at.values()].some(([ox, oy]) => Math.abs(ox - p[0]) < COL / 2 && Math.abs(oy - p[1]) < ROW / 2);
  let place: [number, number] = [x + COL, y];
  while (taken(place)) place = [place[0], place[1] + ROW];
  const n = newNode(f, kind, place, agent);
  return { flow: addNode(f, n), id: n.id };
}

/** Node `id` as a node of another `kind`: its name, place and links in kept, its kind's own fields
 *  new. An exit leads nowhere, so made one, its links out go; no longer an agent, its routes go. */
export function retype(f: Flow, id: string, kind: Kind, agent: string): Flow {
  const n = find(f, id);
  if (!n || kindOf(n) === kind) return f;
  const into = Object.fromEntries(INTOS.map((k) => [INTO[k], n[INTO[k]]]));
  const keep = { id, at: n.at, minutes: kind === "exit" ? undefined : n.minutes, ...into };
  const fresh: FlowNode = { ...newNode(f, kind, n.at ?? [0, 0], agent), ...keep, ...(kind !== "exit" && { again: n.again, rounds: n.rounds }) };
  const out = withNodes(f, nodes(f).map((x) => (x.id === id ? clean(fresh) : x)));
  const cut = links(out).filter((l) => l.from === id && (kind === "exit" || (l.kind === "route" && kind !== "agent")));
  return cut.reduce(unlink, out);
}

/** The nodes that start with the run (the entry links to them). */
export const firsts = (f: Flow) => nodes(f).filter((n) => n.after?.includes(ENTRY));

/** An empty flow to start from: one agent doing the task, started by the entry. */
export const blank = (agent: string): Flow => ({ name: "", description: "", node: [{ id: "agent", agent, after: [ENTRY], task: "{input}", at: [COL, 0] }] });
