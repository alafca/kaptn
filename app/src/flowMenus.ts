// The flow canvas's right-click menus: on a step, a link, or the empty canvas. Each item is an edit
// of the flow (flowModel.ts); one that would change nothing (a link that would go round in a
// circle, one there is already) isn't offered.
import { addNode, connect, disconnect, find, kindOf, loop, newNode, nodes, patch, removeNode, retype, unloop, type Flow, type Kind, type When } from "./flowModel";
import type { MenuItem } from "./Palette";

/** What a step of each kind is called. */
export const KIND_NAME: Record<Kind, string> = { agent: "an agent", check: "a check", checkpoint: "a human in the loop", exit: "the exit" };

type Edit = (f: Flow) => void;

/** On a step: link it on, unlink it, loop it back, change its kind, delete it. */
export function stepMenu(flow: Flow, id: string, agent: string, edit: Edit, onDelete: () => void): MenuItem[] {
  const n = find(flow, id);
  if (!n) return [];
  const others = nodes(flow).filter((o) => o.id !== id);
  const items: MenuItem[] = [];
  const offer = (label: string, f: Flow) => f !== flow && items.push({ label, run: () => edit(f) });
  // An exit leads nowhere: no links on from it, no loops.
  if (kindOf(n) !== "exit") {
    others.forEach((o) => offer(`Link on to ${o.id}`, connect(flow, id, o.id)));
    others.forEach((o) => offer(`Loop back to ${o.id}`, loop(flow, id, o.id)));
  }
  others.filter((o) => o.after?.includes(id)).forEach((o) => offer(`Unlink from ${o.id} (after it)`, disconnect(flow, id, o.id)));
  (n.after ?? []).forEach((a) => offer(`Unlink from ${a} (before it)`, disconnect(flow, a, id)));
  (n.again ?? []).forEach((t) => offer(`Stop looping back to ${t}`, unloop(flow, id, t)));
  const hasExit = nodes(flow).some((o) => kindOf(o) === "exit");
  (["agent", "check", "checkpoint", "exit"] as Kind[]).filter((k) => !(k === "exit" && hasExit)).forEach((k) => offer(`Make it ${KIND_NAME[k]}`, retype(flow, id, k, agent)));
  items.push({ label: "Delete", danger: true, run: () => (edit(removeNode(flow, id)), onDelete()) });
  return items;
}

const RUNS: [When | undefined, string][] = [
  [undefined, "always"],
  ["rejected", "only if one before it rejected"],
  ["approved", "only if none before it rejected"],
];

/** On a link (`a:<from>><to>`, or a loop's `g:<from>><to>`): when the step it leads to runs, remove it. */
export function linkMenu(flow: Flow, edge: string, edit: Edit): MenuItem[] {
  const m = edge.match(/^([ag]):(.+)>(.+)$/);
  if (!m) return [];
  const [, k, from, to] = m;
  if (k === "g") return [{ label: `Stop looping back to ${to}`, danger: true, run: () => edit(unloop(flow, from, to)) }];
  const target = find(flow, to);
  const runs: MenuItem[] =
    target && kindOf(target) !== "exit" ? RUNS.map(([w, says]) => ({ label: `${target.when === w ? "✓ " : ""}${to} runs ${says}`, run: () => edit(patch(flow, to, { when: w })) })) : [];
  return [...runs, { label: "Remove this link", danger: true, run: () => edit(disconnect(flow, from, to)) }];
}

/** On the empty canvas: a new step there. */
export function canvasMenu(flow: Flow, at: [number, number], agent: string, edit: Edit, select: (id: string) => void): MenuItem[] {
  const hasExit = nodes(flow).some((o) => kindOf(o) === "exit");
  return (["agent", "check", "checkpoint", "exit"] as Kind[])
    .filter((k) => !(k === "exit" && hasExit))
    .map((k) => {
      const n = newNode(flow, k, at, agent);
      return { label: `Add ${KIND_NAME[k]} here`, run: () => (edit(addNode(flow, n)), select(n.id)) };
    });
}
