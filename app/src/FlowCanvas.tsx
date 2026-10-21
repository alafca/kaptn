// The flow factory's canvas (FlowEditor.tsx), and the flow drawn read-only (FlowPreview): the flow drawn as a graph, from the entry to its
// steps, with links of each kind between them (then, if approved, if rejected, a route, a loop
// back). Drawing edits the flow: drag a step to place it; drag from a step's right edge to the next
// one (then), from its bottom edge back to an earlier one (a loop); drag a link's end to another
// step. A link of another kind starts loose (toolbar, or right-click a step or the canvas), and its
// free ends are dragged onto steps (flowMenus.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import {
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  Controls,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Bot, Flag, FlaskConical, LogIn, UserCheck } from "lucide-react";
import { COL, ENTRY, find, kindOf, link, links, nodes, patch, positions, relink, removeNode, ROW, unlink, whyNot, type Flow, type FlowNode, type Kind, type Link, type LinkKind } from "./flowModel";
import { canvasMenu, linkMenu, linksFrom, linkTo, stepMenu } from "./flowMenus";
import type { Choices } from "./FlowInspector";
import { Dot, type MenuItem } from "./widgets";
import type { NodeInfo, RunInfo } from "./protocol";
import { DOT } from "./Runs";
import { DECIDED, tokens } from "./util";

type StepData = { n?: FlowNode; lines: string[]; run?: NodeInfo };
const ICON: Record<Kind | "entry", typeof Bot> = { agent: Bot, check: FlaskConical, checkpoint: UserCheck, exit: Flag, entry: LogIn };

/** A link being drawn: its kind, and each end on a step, or free at a point (not placed yet: null). */
export type End = { node: string } | { at: [number, number] } | null;
export type Loose = { kind: LinkKind; from: End; to: End };
const PIN = { from: "__from", to: "__to" } as const;

/** A step's handles: in on the left (and the top, for a loop coming back); out on the right (and the
 *  bottom, to draw a loop). The entry only leads out; nothing comes after the exit. */
function Handles({ kind }: { kind: Kind | "entry" }) {
  const step = kind !== "entry";
  const out = kind !== "exit";
  return (
    <>
      {step && <Handle type="target" position={Position.Left} id="in" />}
      {step && <Handle type="target" position={Position.Top} id="back" />}
      {out && <Handle type="source" position={Position.Right} id="out" />}
      {step && out && <Handle type="source" position={Position.Bottom} id="again" />}
    </>
  );
}

function Step({ data, selected }: NodeProps<Node<StepData>>) {
  const kind = data.n ? kindOf(data.n) : "entry";
  const Icon = ICON[kind];
  const run = data.run;
  const cls = ["fe-node", kind, selected && "selected", run && `run-${run.state}`].filter(Boolean).join(" ");
  return (
    <div className={cls} title={run?.why ?? undefined}>
      <div className="fe-node-head">
        <Icon size={13} aria-hidden />
        <b>{data.n?.id ?? "Entry"}</b>
        {run && <Dot state={DOT[run.state]} />}
      </div>
      {data.lines.map((l, i) => (
        <div className="fe-node-sub" key={i}>
          {l}
        </div>
      ))}
      {run && <RunLine run={run} />}
      <Handles kind={kind} />
    </div>
  );
}

/** A loose link's free end: dragged onto a step, it links there. */
function Pin() {
  return (
    <div className="fe-pin" title="Drag onto a step">
      <Handle type="target" position={Position.Left} id="p" isConnectable={false} />
      <Handle type="source" position={Position.Right} id="p" isConnectable={false} />
    </div>
  );
}
const nodeTypes = { step: Step, pin: Pin };

/** A step's part in the run: its state, verdict, round, and why. */
function RunLine({ run }: { run: NodeInfo }) {
  const said = [run.verdict ? DECIDED[run.verdict] : run.state, run.round > 1 ? `round ${run.round}` : "", run.spent ? `${tokens(run.spent)} tokens` : ""].filter(Boolean).join(" · ");
  return (
    <>
      <div className={"fe-node-run " + (run.verdict ?? run.state)}>{said}</div>
      {run.why && <div className="fe-node-why">{run.why}</div>}
    </>
  );
}

/** What a step's card says under its name, a line each: who and how (an agent), or what it runs,
 *  asks or delivers. */
function lines(n: FlowNode, agents: Choices["agents"]): string[] {
  switch (kindOf(n)) {
    case "agent":
      return agentLines(n, agents);
    case "check":
      return [n.run ?? ""];
    case "checkpoint":
      return [n.ask ?? ""];
    case "exit":
      return [n.exit ?? ""];
  }
}

function agentLines(n: FlowNode, agents: Choices["agents"]) {
  const who = agents.find((a) => a.id === n.agent)?.name ?? n.agent ?? "";
  return [who, n.role ?? "coder", [n.model, n.effort].filter(Boolean).join(" · "), n.access === "read-only" ? "read-only" : ""].filter(Boolean);
}

const LABEL: Partial<Record<LinkKind, string>> = { approved: "if approved", rejected: "if rejected", route: "route" };

/** A link as React Flow's edge; its id says what it is (`kind:from>to`). */
function edgeOf(l: Link, flow: Flow): Edge {
  const loop = l.kind === "loop";
  // A loop's rounds, on its first link back.
  const end = loop ? find(flow, l.from) : undefined;
  const label = end?.again?.[0] === l.to ? `again · ${end.rounds ?? 2} rounds` : LABEL[l.kind];
  // "If approved" ends in an arrow: more than its colour sets it apart from "then".
  const markerEnd = l.kind === "approved" ? { type: MarkerType.ArrowClosed, color: "var(--success)" } : undefined;
  return { id: `${l.kind}:${l.from}>${l.to}`, source: l.from, target: l.to, sourceHandle: loop ? "again" : "out", targetHandle: loop ? "back" : "in", label, animated: loop, reconnectable: true, markerEnd, className: `fe-edge-${l.from === ENTRY ? "start" : l.kind}` };
}

const linkOf = (edge: string): Link | null => {
  const m = edge.match(/^(then|approved|rejected|route|loop):(.+)>(.+)$/);
  return m ? { kind: m[1] as LinkKind, from: m[2], to: m[3] } : null;
};

/** The loose link drawn: its free ends as pins, and the edge between its ends. */
function looseParts(loose: Loose | null): { pins: Node[]; edges: Edge[] } {
  if (!loose) return { pins: [], edges: [] };
  const loop = loose.kind === "loop";
  const pin = (end: End, id: string): Node[] => (end && "at" in end ? [{ id, type: "pin", position: { x: end.at[0], y: end.at[1] }, data: {}, selectable: false }] : []);
  const [from, to] = [loose.from && "node" in loose.from ? loose.from.node : PIN.from, loose.to && "node" in loose.to ? loose.to.node : PIN.to];
  const edge: Edge = { id: "__loose", source: from, target: to, sourceHandle: from === PIN.from ? "p" : loop ? "again" : "out", targetHandle: to === PIN.to ? "p" : loop ? "back" : "in", className: `fe-edge-${loose.kind} fe-edge-loose`, label: LABEL[loose.kind] ?? (loop ? "loop back" : undefined), animated: loop };
  return { pins: [...pin(loose.from, PIN.from), ...pin(loose.to, PIN.to)], edges: [edge] };
}

/** The flow as React Flow's nodes and edges: the entry, the steps, their links, a loose one. */
function graph(flow: Flow, agents: Choices["agents"], run: RunInfo | undefined, selected: string | null, loose: Loose | null) {
  const at = positions(flow);
  const steps: Node<StepData>[] = nodes(flow).map((n) => ({
    id: n.id,
    type: "step",
    position: { x: at.get(n.id)![0], y: at.get(n.id)![1] },
    data: { n, lines: lines(n, agents), run: run?.nodes.find((x) => x.id === n.id) },
    selected: n.id === selected,
  }));
  const entry: Node<StepData> = { id: ENTRY, type: "step", position: { x: 0, y: 0 }, deletable: false, draggable: false, data: { lines: [flow.input_file ? `a file: ${flow.input_file}` : "the task you type"] } };
  const l = looseParts(loose);
  return { nodes: [entry, ...steps, ...l.pins] as Node[], edges: [...links(flow).map((x) => edgeOf(x, flow)), ...l.edges] };
}

/** React Flow's own copy of the graph's nodes or edges, with what it learned of them kept as the
 *  graph changes (`keep`): sizes measured, a drag going on, a selection. Brand-new ones each time
 *  would lose that, and a node not measured yet is hidden: every edit made the graph flicker. */
function useCopy<T extends { id: string }>(of: T[], keep: (was: T, now: T) => T) {
  const [items, setItems] = useState(of);
  useEffect(() => setItems((was) => of.map((n) => (was.find((x) => x.id === n.id) ? keep(was.find((x) => x.id === n.id)!, n) : n))), [of]);
  return [items, setItems] as const;
}
const keepNode = (was: Node, now: Node): Node => ({ ...now, measured: was.measured, ...(was.dragging && { position: was.position, dragging: true }) });
const keepEdge = (was: Edge, now: Edge): Edge => ({ ...now, selected: was.selected });

// Readable over whole: a wide flow opens at 75% (pan for the rest), a small one at its real size.
const FIT = { maxZoom: 1, minZoom: 0.75, padding: 0.15 };

/** The whole flow in view, at most at its real size, whenever a flow opens or a step comes or goes. */
function FitWhen({ steps, opened }: { steps: number; opened?: number }) {
  const rf = useReactFlow();
  useEffect(() => {
    const t = setTimeout(() => void rf.fitView({ ...FIT, duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200 }), 50);
    return () => clearTimeout(t);
  }, [steps, opened, rf]);
  return null;
}

/** What the lines mean (and, where it's edited, what more there is to do). */
function Legend({ edits }: { edits?: boolean }) {
  const keys: [string, string][] = [
    ["start", "start"],
    ["then", "then"],
    ["approved", "approved"],
    ["rejected", "rejected"],
    ["route", "route"],
    ["loop", "loop"],
  ];
  return (
    <Panel position="top-left" className="fe-legend" title={edits ? "Right-click (or the menu key on) a step, a link or the canvas for more. Drag a link's end to move it." : undefined}>
      {keys.map(([k, says]) => (
        <span key={k}>
          <i className={`fe-key ${k}`} /> {says}
        </span>
      ))}
    </Panel>
  );
}

export type Menu = { x: number; y: number; items: MenuItem[] };
type Props = {
  flow: Flow;
  /** Bumped as a flow opens: it's fitted in view. */
  opened: number;
  edit: (f: Flow) => void;
  selected: string | null;
  setSelected: (id: string | null) => void;
  loose: Loose | null;
  setLoose: (l: Loose | null) => void;
  agents: Choices["agents"];
  /** The agent a new step gets. */
  agent: string;
  onMenu: (m: Menu) => void;
  /** Why a link drawn can't be. */
  onRefused: (why: string) => void;
};

type Instance = ReactFlowInstance<Node, Edge>;

/** The loose link's end `which` dropped where `pin` is: on the step there (if it can be that end),
 *  else free there. Both ends on steps: the link is made (or refused, its end left free). */
function dropEnd(p: Props, rf: Instance, pin: Node, which: "from" | "to") {
  const loose = p.loose!;
  const onto = rf.getIntersectingNodes(pin).find((n) => n.type === "step" && (which === "from" || n.id !== ENTRY));
  const end: End = onto && (which === "to" || linksFrom(p.flow, onto.id).includes(loose.kind)) ? { node: onto.id } : { at: [pin.position.x, pin.position.y] };
  const next = { ...loose, [which]: end };
  if (!(next.from && "node" in next.from && next.to && "node" in next.to)) return p.setLoose(next);
  const l: Link = { kind: loose.kind, from: next.from.node, to: next.to.node };
  const why = whyNot(p.flow, l);
  if (why) return (p.onRefused(why), p.setLoose({ ...next, [which]: { at: [pin.position.x, pin.position.y] } }));
  p.edit(link(p.flow, l));
  p.setLoose(null);
}

/** The canvas's edits: removing, connecting, placing, moving a link's end, a loose link's ends, and
 *  its right-click menus. */
function useEdits(p: Props, setNodes: (f: (n: Node[]) => Node[]) => void, setEdges: (f: (e: Edge[]) => Edge[]) => void) {
  const { flow, edit } = p;
  const rf = useRef<Instance | null>(null);
  // Deleting steps and links together comes as two changes in one go (links, then steps), before a
  // render: the second builds on the first, not on the flow as it was.
  const latest = useRef(flow);
  latest.current = flow;
  const editNow = (f: Flow) => {
    latest.current = f;
    edit(f);
  };
  const onNodesChange = (changes: NodeChange[]) => {
    setNodes((n) => applyNodeChanges(changes, n));
    let f = latest.current;
    for (const c of changes.filter((c) => "id" in c && c.id !== ENTRY && !c.id.startsWith("__"))) {
      if (c.type === "select" && c.selected) p.setSelected(c.id);
      if (c.type === "remove") f = removeNode(f, c.id);
    }
    if (f !== latest.current) editNow(f);
  };
  const onEdgesChange = (changes: EdgeChange[]) => {
    setEdges((e) => applyEdgeChanges(changes, e));
    const gone = changes.flatMap((c) => (c.type === "remove" ? [c.id] : []));
    if (gone.includes("__loose")) p.setLoose(null);
    const f = gone.map(linkOf).reduce((f, l) => (l ? unlink(f, l) : f), latest.current);
    if (f !== latest.current) editNow(f);
  };
  // Placed where the drag ends: the flow (and its undo) changes once, not on every frame. A loose
  // link's free end dropped: on a step, or there.
  const onNodeDragStop = (_: unknown, _n: Node, dragged: Node[]) => {
    const pin = dragged.find((d) => d.id === PIN.from || d.id === PIN.to);
    if (pin && rf.current) return dropEnd(p, rf.current, pin, pin.id === PIN.from ? "from" : "to");
    edit(dragged.filter((d) => d.id !== ENTRY).reduce((f, d) => patch(f, d.id, { at: [Math.round(d.position.x), Math.round(d.position.y)] }), flow));
  };
  const onConnect = (c: Connection) => {
    const l: Link = { from: c.source, to: c.target, kind: c.sourceHandle === "again" ? "loop" : "then" };
    const why = whyNot(flow, l);
    if (why) return p.onRefused(why);
    edit(link(flow, l));
  };
  // A link's end dragged to another step: the same link, there.
  const onReconnect = (old: Edge, c: Connection) => {
    const was = linkOf(old.id);
    if (!was) return;
    const now: Link = { ...was, from: c.source, to: c.target };
    const why = whyNot(unlink(flow, was), now);
    if (why) return p.onRefused(why);
    edit(relink(flow, was, now));
  };
  const menu = (e: React.MouseEvent | MouseEvent, items: MenuItem[]) => (e.preventDefault(), items.length && p.onMenu({ x: e.clientX, y: e.clientY, items }));
  const looseFrom = (id: string, k: LinkKind) => {
    const at = positions(flow).get(id) ?? [0, 0];
    p.setLoose({ kind: k, from: { node: id }, to: { at: k === "loop" ? [at[0] - COL / 2, at[1] - ROW] : [at[0] + COL, at[1]] } });
  };
  const onNodeContextMenu = (e: React.MouseEvent, n: Node) => {
    if (n.id.startsWith("__")) return e.preventDefault();
    if (n.id === ENTRY) return menu(e, [{ label: "Add a link: starts a step", run: () => looseFrom(ENTRY, "then") }, ...linkTo(flow, ENTRY, edit)]);
    p.setSelected(n.id);
    menu(e, stepMenu(flow, n.id, p.agent, edit, () => p.setSelected(null), (k) => looseFrom(n.id, k)));
  };
  const onEdgeContextMenu = (e: React.MouseEvent, ed: Edge) => {
    const l = linkOf(ed.id);
    menu(e, l ? linkMenu(flow, l, edit) : [{ label: "Cancel this link", run: () => p.setLoose(null) }]);
  };
  const onPaneContextMenu = (e: React.MouseEvent | MouseEvent) => {
    const at = rf.current?.screenToFlowPosition({ x: e.clientX, y: e.clientY }) ?? { x: 0, y: 0 };
    const [x, y] = [Math.round(at.x), Math.round(at.y)];
    menu(e, canvasMenu(flow, [x, y], p.agent, edit, p.setSelected, (k) => p.setLoose({ kind: k, from: { at: [x, y] }, to: { at: [x + COL, y] } })));
  };
  const onInit = (i: Instance) => void (rf.current = i);
  return { rf, handlers: { onNodesChange, onEdgesChange, onNodeDragStop, onConnect, onReconnect, onNodeContextMenu, onEdgeContextMenu, onPaneContextMenu, onInit } };
}

/** A loose link from the toolbar has no place yet: its ends go either side of the canvas's middle. */
function usePlaceLoose(p: Props, rf: React.RefObject<Instance | null>, box: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    if (!p.loose || p.loose.from || p.loose.to || !rf.current || !box.current) return;
    const r = box.current.getBoundingClientRect();
    const mid = rf.current.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    p.setLoose({ ...p.loose, from: { at: [mid.x - COL / 2, mid.y] }, to: { at: [mid.x + COL / 2, mid.y] } });
  }, [p.loose]);
}

/** Where a menu opened from the keyboard goes: under the item, or the canvas's middle. */
function menuAt(el: Element, middle: boolean, preventDefault: () => void) {
  const r = el.getBoundingClientRect();
  return { clientX: middle ? r.left + r.width / 2 : r.left + 8, clientY: middle ? r.top + r.height / 2 : r.bottom, preventDefault } as React.MouseEvent;
}

/** What both canvases have: fitting the flow in view as steps come and go, the legend, the grid,
 *  the zoom buttons. */
function Parts({ nodes, edits, opened }: { nodes: Node[]; edits?: boolean; opened?: number }) {
  return (
    <>
      <FitWhen steps={nodes.filter((n) => n.type === "step").length} opened={opened} />
      <Legend edits={edits} />
      <Background gap={20} />
      <Controls showInteractive={false} />
    </>
  );
}

/** The flow drawn and not edited (a flow pane's, a flow picked): its run's states on it. */
export function FlowPreview(p: { flow: Flow; agents: Choices["agents"]; run?: RunInfo; onPane?: (pane: number) => void }) {
  const g = useMemo(() => graph(p.flow, p.agents, p.run, null, null), [p.flow, p.agents, p.run]);
  const [rfNodes, setNodes] = useCopy(g.nodes, keepNode);
  // Double-clicking a step of the run opens its pane.
  const openPane = (_: unknown, n: Node) => {
    const pane = p.run?.nodes.find((x) => x.id === n.id)?.pane;
    if (typeof pane === "number") p.onPane?.(pane);
  };
  return (
    <div className="fe-canvas">
      <ReactFlow
        nodes={rfNodes}
        edges={g.edges}
        nodeTypes={nodeTypes}
        onNodesChange={(c) => setNodes((n) => applyNodeChanges(c, n))} // their sizes, measured
        onNodeDoubleClick={openPane}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesReconnectable={false}
        elementsSelectable={false}
        deleteKeyCode={null}
        fitView
        fitViewOptions={FIT}
        proOptions={{ hideAttribution: true }}
      >
        <Parts nodes={g.nodes} />
      </ReactFlow>
    </div>
  );
}

export function FlowCanvas(p: Props) {
  const g = useMemo(() => graph(p.flow, p.agents, undefined, p.selected, p.loose), [p.flow, p.agents, p.selected, p.loose]);
  const [rfNodes, setNodes] = useCopy(g.nodes, keepNode);
  const [rfEdges, setEdges] = useCopy(g.edges, keepEdge);
  const { rf, handlers } = useEdits(p, setNodes, setEdges);
  const box = useRef<HTMLDivElement>(null);
  usePlaceLoose(p, rf, box);
  // The menu key (or Shift+F10) on a step, a link (React Flow's own keyboard stops) or the canvas
  // opens its right-click menu, under it.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>(".react-flow__node, .react-flow__edge");
    const at = menuAt(el ?? e.currentTarget, !el, () => e.preventDefault());
    const node = rfNodes.find((n) => el?.matches(".react-flow__node") && n.id === el.dataset.id);
    const edge = rfEdges.find((x) => el?.matches(".react-flow__edge") && x.id === el.dataset.id);
    if (node) handlers.onNodeContextMenu(at, node);
    else if (edge) handlers.onEdgeContextMenu(at, edge);
    else handlers.onPaneContextMenu(at);
  };
  return (
    <div className="fe-canvas" ref={box} onKeyDown={onKeyDown}>
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        {...handlers}
        onPaneClick={() => p.setSelected(null)}
        deleteKeyCode={["Delete", "Backspace"]}
        fitView
        fitViewOptions={FIT}
        proOptions={{ hideAttribution: true }}
      >
        <Parts nodes={g.nodes} edits opened={p.opened} />
      </ReactFlow>
    </div>
  );
}
