// A flow as the editor edits it: the flow file's TOML as JSON (docs/FLOWS.md), and the edits the
// canvas makes to it. Pure functions only; the daemon checks the result (flowcheck) and runs it.

export type Access = "read-only" | "edit";
export type When = "rejected" | "approved";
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
  when?: When;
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

/** An orchestrator view's state, kept in the layout (`views`): the folder it's for, the flow file it
 *  edits (none: a new one), the draft as it is now and as last saved, and the run it started last. */
export type FlowView = { kind: "flow"; cwd: string; file?: string; from?: string; draft?: Flow; saved?: string; run?: string };

export const kindOf = (n: FlowNode): Kind => (n.run !== undefined ? "check" : n.ask !== undefined ? "checkpoint" : n.exit !== undefined ? "exit" : "agent");
export const nodes = (f: Flow) => f.node ?? [];
export const find = (f: Flow, id: string) => nodes(f).find((n) => n.id === id);

/** A node id: what the format takes (letters, digits, - and _). */
export const validId = (id: string) => /^[A-Za-z0-9_-]+$/.test(id);

/** The nodes `id` comes after, directly or not. */
export function ancestors(f: Flow, id: string): Set<string> {
  const seen = new Set<string>();
  const todo = [...(find(f, id)?.after ?? [])];
  while (todo.length) {
    const a = todo.pop()!;
    if (!seen.has(a)) {
      seen.add(a);
      todo.push(...(find(f, a)?.after ?? []));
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

export const addNode = (f: Flow, n: FlowNode) => withNodes(f, [...nodes(f), n]);

/** Changes node `id`'s fields; `undefined` removes one. */
export function patch(f: Flow, id: string, p: Partial<FlowNode>): Flow {
  return withNodes(
    f,
    nodes(f).map((n) => (n.id === id ? clean({ ...n, ...p }) : n)),
  );
}

/** `to` comes after `from`. Refused (the flow as it was) when that would go round in a circle. */
export function connect(f: Flow, from: string, to: string): Flow {
  const target = find(f, to);
  if (!target || from === to || !find(f, from) || ancestors(f, from).has(to) || target.after?.includes(from)) return f;
  return patch(f, to, { after: [...(target.after ?? []), from] });
}

/** `to` no longer comes after `from`; coming after nothing, it has no condition left either. */
export function disconnect(f: Flow, from: string, to: string): Flow {
  const target = find(f, to);
  if (!target) return f;
  const after = (target.after ?? []).filter((a) => a !== from);
  return patch(f, to, { after, when: after.length ? target.when : undefined });
}

/** A loop: once `end` is done, `start` (a node it comes after) and those between run again. */
export function loop(f: Flow, end: string, start: string, rounds = 2): Flow {
  const n = find(f, end);
  if (!n || !ancestors(f, end).has(start) || n.again?.includes(start)) return f;
  return patch(f, end, { again: [...(n.again ?? []), start], rounds: n.rounds ?? rounds });
}

export function unloop(f: Flow, end: string, start: string): Flow {
  const n = find(f, end);
  if (!n) return f;
  const again = (n.again ?? []).filter((a) => a !== start);
  return patch(f, end, { again, rounds: again.length ? n.rounds : undefined });
}

/** Without node `id`, and without what pointed at it. */
export function removeNode(f: Flow, id: string): Flow {
  const drop = (l?: string[]) => (l ?? []).filter((x) => x !== id);
  const rest = nodes(f).filter((n) => n.id !== id);
  return withNodes(
    f,
    rest.map((n) => {
      const [after, again] = [drop(n.after), drop(n.again)];
      return clean({ ...n, after, again, pane: n.pane === id ? undefined : n.pane, rounds: again.length ? n.rounds : undefined, when: after.length ? n.when : undefined });
    }),
  );
}

/** Node `from` called `to`, everywhere it's named. Refused when `to` is taken or not an id. */
export function rename(f: Flow, from: string, to: string): Flow {
  if (from === to || !validId(to) || find(f, to)) return f;
  const swap = (x: string) => (x === from ? to : x);
  return withNodes(
    f,
    nodes(f).map((n) => ({
      ...n,
      id: swap(n.id),
      ...(n.after && { after: n.after.map(swap) }),
      ...(n.again && { again: n.again.map(swap) }),
      ...(n.pane && { pane: swap(n.pane) }),
    })),
  );
}

/** Columns by step: a node goes one column after the last of the nodes it comes after. */
export function depth(f: Flow): Map<string, number> {
  const d = new Map<string, number>();
  const of = (id: string, seen: string[]): number => {
    if (d.has(id)) return d.get(id)!;
    const before = (find(f, id)?.after ?? []).filter((a) => !seen.includes(a) && find(f, a));
    const v = before.length ? 1 + Math.max(...before.map((b) => of(b, [...seen, id]))) : 0;
    d.set(id, v);
    return v;
  };
  nodes(f).forEach((n) => of(n.id, []));
  return d;
}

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

/** A new node of `kind` after `before` (none: it starts with the run), drawn right of it (below
 *  what's there already). */
export function addAfter(f: Flow, kind: Kind, before: string | undefined, agent: string): { flow: Flow; id: string } {
  const at = positions(f);
  const [x, y] = before && at.has(before) ? at.get(before)! : [0, 0];
  const taken = (p: [number, number]) => [...at.values()].some(([ox, oy]) => Math.abs(ox - p[0]) < COL / 2 && Math.abs(oy - p[1]) < ROW / 2);
  let place: [number, number] = [x + COL, y];
  while (taken(place)) place = [place[0], place[1] + ROW];
  const n = newNode(f, kind, place, agent);
  return { flow: addNode(f, before ? { ...n, after: [before] } : n), id: n.id };
}

/** Node `id` as a node of another `kind`: its name, place and links kept, its kind's own fields
 *  new. An exit leads nowhere, so made one, what came after it doesn't any more. */
export function retype(f: Flow, id: string, kind: Kind, agent: string): Flow {
  const n = find(f, id);
  if (!n || kindOf(n) === kind) return f;
  const { after, when, at, minutes } = n;
  const fresh = { ...newNode(f, kind, at ?? [0, 0], agent), id, after, when, at, minutes };
  if (kind !== "exit") return withNodes(f, nodes(f).map((x) => (x.id === id ? clean({ ...fresh, again: n.again, rounds: n.rounds }) : x)));
  const cut = (l?: string[]) => (l ?? []).filter((x) => x !== id);
  return withNodes(f, nodes(f).map((x) => (x.id === id ? clean({ ...fresh, minutes: undefined }) : clean({ ...x, after: cut(x.after), again: cut(x.again) }))));
}

/** The nodes that start with the run (none before them): the entry leads to them. */
export const firsts = (f: Flow) => nodes(f).filter((n) => !n.after?.length && kindOf(n) !== "exit");

/** An empty flow to start from: one agent doing the task. */
export const blank = (agent: string): Flow => ({ name: "", description: "", node: [{ id: "agent", agent, task: "{input}", at: [COL, 0] }] });
