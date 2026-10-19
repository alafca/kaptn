// The flow canvas's right-click menus: on a step, a link, or the empty canvas. Each item is an edit
// of the flow (flowModel.ts), or starts a link to draw (a loose one, whose free end is dragged onto
// a step); one that can't be (a link that would go round in a circle) isn't offered.
import { addNode, ENTRY, find, kindOf, link, links, newNode, nodes, relink, removeNode, retype, unlink, whyNot, type Flow, type Kind, type Link, type LinkKind } from "./flowModel";
import type { MenuItem } from "./widgets";

/** What a step of each kind is called. */
export const KIND_NAME: Record<Kind, string> = { agent: "an agent", check: "a check", checkpoint: "a human in the loop", exit: "the exit" };
const KINDS: Kind[] = ["agent", "check", "checkpoint", "exit"];

/** What a link of each kind is called, and does. */
export const LINK_NAME: Record<LinkKind, string> = { then: "Then", approved: "If approved", rejected: "If rejected", route: "Route (it chooses one)", loop: "Loop back" };
export const LINK_KINDS: LinkKind[] = ["then", "approved", "rejected", "route", "loop"];

type Edit = (f: Flow) => void;

const hasExit = (flow: Flow) => nodes(flow).some((o) => kindOf(o) === "exit");
const linkLabel = (l: Link) => `${l.from === ENTRY ? "the entry" : l.from} → ${l.to}${l.kind === "then" ? "" : ` (${LINK_NAME[l.kind].toLowerCase()})`}`;

/** The kinds of link a step can start: none from the exit, a route only from an agent. */
export const linksFrom = (flow: Flow, id: string): LinkKind[] => {
  const n = find(flow, id);
  if (id === ENTRY) return ["then"];
  if (!n || kindOf(n) === "exit") return [];
  return LINK_KINDS.filter((k) => k !== "route" || kindOf(n) === "agent");
};

/** "Link to": every link from `from` that can be, made at once (no drawing; the keyboard's way). */
export function linkTo(flow: Flow, from: string, edit: Edit): MenuItem[] {
  const all = linksFrom(flow, from).flatMap((kind) => nodes(flow).map((n): Link => ({ from, to: n.id, kind })));
  const ok = all.filter((l) => !whyNot(flow, l));
  return ok.length ? [{ label: "Link to", items: ok.map((l) => ({ label: linkLabel(l).replace(/^.*? → /, "→ "), run: () => edit(link(flow, l)) })) }] : [];
}

/** On a step: a link from it (to draw), one of its links removed, another kind, deleted. */
export function stepMenu(flow: Flow, id: string, agent: string, edit: Edit, onDelete: () => void, onLink: (k: LinkKind) => void): MenuItem[] {
  const n = find(flow, id);
  if (!n) return [];
  const items: MenuItem[] = [];
  const kinds = linksFrom(flow, id);
  if (kinds.length) items.push({ label: "Add a link", items: kinds.map((k) => ({ label: LINK_NAME[k], run: () => onLink(k) })) });
  items.push(...linkTo(flow, id, edit));
  const mine = links(flow).filter((l) => l.from === id || l.to === id);
  if (mine.length) items.push({ label: "Remove a link", items: mine.map((l) => ({ label: linkLabel(l), run: () => edit(unlink(flow, l)) })) });
  const others = KINDS.filter((k) => k !== kindOf(n) && !(k === "exit" && hasExit(flow)));
  items.push({ label: "Change to", items: others.map((k) => ({ label: KIND_NAME[k], run: () => edit(retype(flow, id, k, agent)) })) });
  items.push({ label: "Delete", danger: true, run: () => (edit(removeNode(flow, id)), onDelete()) });
  return items;
}

/** On a link: another kind (a loop or the entry's stays as it is), or removed. */
export function linkMenu(flow: Flow, l: Link, edit: Edit): MenuItem[] {
  const fixed = l.kind === "loop" || l.from === ENTRY;
  const kinds = fixed ? [] : (["then", "approved", "rejected", "route"] as LinkKind[]).filter((k) => k !== l.kind && !whyNot(unlink(flow, l), { ...l, kind: k }));
  const retyped: MenuItem[] = kinds.length ? [{ label: "Change to", items: kinds.map((k) => ({ label: LINK_NAME[k], run: () => edit(relink(flow, l, { ...l, kind: k })) })) }] : [];
  return [...retyped, { label: "Remove this link", danger: true, run: () => edit(unlink(flow, l)) }];
}

/** On the empty canvas: a new step there, or a link to draw. */
export function canvasMenu(flow: Flow, at: [number, number], agent: string, edit: Edit, select: (id: string) => void, onLink: (k: LinkKind) => void): MenuItem[] {
  const steps = KINDS.filter((k) => !(k === "exit" && hasExit(flow))).map((k) => {
    const n = newNode(flow, k, at, agent);
    return { label: `Add ${KIND_NAME[k]} here`, run: () => (edit(addNode(flow, n)), select(n.id)) };
  });
  return [...steps, { label: "Add a link", items: LINK_KINDS.map((k) => ({ label: LINK_NAME[k], run: () => onLink(k) })) }];
}
