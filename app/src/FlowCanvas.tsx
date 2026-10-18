// The flow editor's canvas (FlowEditor.tsx): the flow drawn as a graph, from an entry to its steps,
// "comes after" links between them and loops back. Drawing edits the flow: drag a step to place it,
// from a step's right edge to the next one, from its bottom edge back to an earlier one; right-click
// a step, a link or the canvas for the rest (flowMenus.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import {
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  Controls,
  Handle,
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
import { connect, disconnect, firsts, kindOf, loop, nodes, patch, positions, removeNode, unloop, type Flow, type FlowNode, type Kind } from "./flowModel";
import { canvasMenu, linkMenu, stepMenu } from "./flowMenus";
import type { Choices } from "./FlowInspector";
import { Dot, type MenuItem } from "./Palette";
import type { NodeInfo, RunInfo } from "./protocol";
import { DOT } from "./Runs";
import { tokens } from "./util";

const ENTRY = "__entry";
type StepData = { n?: FlowNode; lines: string[]; run?: NodeInfo };
const ICON: Record<Kind | "entry", typeof Bot> = { agent: Bot, check: FlaskConical, checkpoint: UserCheck, exit: Flag, entry: LogIn };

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
const nodeTypes = { step: Step };

/** A step's part in the run: its state, verdict, round, and why. */
function RunLine({ run }: { run: NodeInfo }) {
  const said = [run.verdict ? `${run.verdict}d` : run.state, run.round > 1 ? `round ${run.round}` : "", run.spent ? `${tokens(run.spent)} tokens` : ""].filter(Boolean).join(" · ");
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

const whenLabel = (n: FlowNode) => (n.when ? `if ${n.when === "rejected" ? "one rejected" : "none rejected"}` : undefined);

/** The flow as React Flow's nodes and edges: the entry, the steps, "comes after" edges, and loops. */
function graph(flow: Flow, agents: Choices["agents"], run: RunInfo | undefined, selected: string | null) {
  const at = positions(flow);
  const steps: Node<StepData>[] = nodes(flow).map((n) => ({
    id: n.id,
    type: "step",
    position: { x: at.get(n.id)![0], y: at.get(n.id)![1] },
    data: { n, lines: lines(n, agents), run: run?.nodes.find((x) => x.id === n.id) },
    selected: n.id === selected,
  }));
  const entry: Node<StepData> = { id: ENTRY, type: "step", position: { x: 0, y: 0 }, deletable: false, draggable: false, data: { lines: [flow.input_file ? `a file: ${flow.input_file}` : "the task you type"] } };
  const edges: Edge[] = [
    ...firsts(flow).map((n) => ({ id: `e>${n.id}`, source: ENTRY, sourceHandle: "out", target: n.id, targetHandle: "in", deletable: false, selectable: false, className: "fe-edge-entry" })),
    // A step's condition, on the first edge into it (it's about all of them).
    ...nodes(flow).flatMap((n) => (n.after ?? []).map((a, i) => ({ id: `a:${a}>${n.id}`, source: a, sourceHandle: "out", target: n.id, targetHandle: "in", label: i ? undefined : whenLabel(n) }))),
    // A loop's edges, one to each step it goes back to; its label once.
    ...nodes(flow).flatMap((n) => (n.again ?? []).map((t, i) => ({ id: `g:${n.id}>${t}`, source: n.id, sourceHandle: "again", target: t, targetHandle: "back", animated: true, label: i ? undefined : `again · ${n.rounds ?? 2} rounds`, className: "fe-edge-loop" }))),
  ];
  return { nodes: [entry, ...steps], edges };
}

/** React Flow's own copy of the graph's nodes or edges, with what it learned of them kept as the
 *  graph changes (`keep`): sizes measured, a drag going on, a selection. Brand-new ones each time
 *  would lose that, and a node not measured yet is hidden: every edit made the graph flicker. */
function useCopy<T extends { id: string }>(of: T[], keep: (was: T, now: T) => T) {
  const [items, setItems] = useState(of);
  useEffect(() => setItems((was) => of.map((n) => (was.find((x) => x.id === n.id) ? keep(was.find((x) => x.id === n.id)!, n) : n))), [of]);
  return [items, setItems] as const;
}
const keepNode = (was: Node<StepData>, now: Node<StepData>): Node<StepData> => ({ ...now, measured: was.measured, ...(was.dragging && { position: was.position, dragging: true }) });
const keepEdge = (was: Edge, now: Edge): Edge => ({ ...now, selected: was.selected });

// Readable over whole: a wide flow opens at 75% (pan for the rest), a small one at its real size.
const FIT = { maxZoom: 1, minZoom: 0.75, padding: 0.15 };

/** The whole flow in view, at most at its real size, whenever a step comes or goes. */
function FitWhen({ steps }: { steps: number }) {
  const rf = useReactFlow();
  useEffect(() => {
    const t = setTimeout(() => void rf.fitView({ ...FIT, duration: 200 }), 50);
    return () => clearTimeout(t);
  }, [steps, rf]);
  return null;
}

/** What the lines mean. */
function Legend() {
  return (
    <Panel position="top-left" className="fe-legend">
      <span>
        <i className="fe-key then" /> then
      </span>
      <span>
        <i className="fe-key start" /> starts with the run
      </span>
      <span>
        <i className="fe-key loop" /> loops back
      </span>
      <span className="muted">Right-click a step, a link or the canvas for more</span>
    </Panel>
  );
}

export type Menu = { x: number; y: number; items: MenuItem[] };
type Props = {
  flow: Flow;
  edit: (f: Flow) => void;
  selected: string | null;
  setSelected: (id: string | null) => void;
  run?: RunInfo;
  agents: Choices["agents"];
  /** The agent a new step gets. */
  agent: string;
  onPane: (pane: number) => void;
  onMenu: (m: Menu) => void;
};

/** The canvas's edits: removing, connecting, placing, and its right-click menus. */
function useEdits(p: Props, setNodes: (f: (n: Node<StepData>[]) => Node<StepData>[]) => void, setEdges: (f: (e: Edge[]) => Edge[]) => void) {
  const { flow, edit } = p;
  const rf = useRef<ReactFlowInstance<Node<StepData>, Edge> | null>(null);
  const onNodesChange = (changes: NodeChange<Node<StepData>>[]) => {
    setNodes((n) => applyNodeChanges(changes, n));
    let f = flow;
    for (const c of changes.filter((c) => "id" in c && c.id !== ENTRY)) {
      if (c.type === "select" && c.selected) p.setSelected(c.id);
      if (c.type === "remove") f = removeNode(f, c.id);
    }
    if (f !== flow) edit(f);
  };
  const onEdgesChange = (changes: EdgeChange[]) => {
    setEdges((e) => applyEdgeChanges(changes, e));
    let f = flow;
    for (const c of changes) {
      const m = c.type === "remove" ? c.id.match(/^([ag]):(.+)>(.+)$/) : null;
      if (m) f = m[1] === "a" ? disconnect(f, m[2], m[3]) : unloop(f, m[2], m[3]);
    }
    if (f !== flow) edit(f);
  };
  // Placed where the drag ends: the flow (and its undo) changes once, not on every frame.
  const onNodeDragStop = (_: unknown, _n: Node, dragged: Node[]) =>
    edit(dragged.filter((d) => d.id !== ENTRY).reduce((f, d) => patch(f, d.id, { at: [Math.round(d.position.x), Math.round(d.position.y)] }), flow));
  const onConnect = (c: Connection) => {
    if (c.source === ENTRY || c.target === ENTRY) return;
    edit(c.sourceHandle === "again" ? loop(flow, c.source, c.target) : connect(flow, c.source, c.target));
  };
  const menu = (e: React.MouseEvent | MouseEvent, items: MenuItem[]) => (e.preventDefault(), items.length && p.onMenu({ x: e.clientX, y: e.clientY, items }));
  const onNodeContextMenu = (e: React.MouseEvent, n: Node) => n.id !== ENTRY && (p.setSelected(n.id), menu(e, stepMenu(flow, n.id, p.agent, edit, () => p.setSelected(null))));
  const onEdgeContextMenu = (e: React.MouseEvent, ed: Edge) => menu(e, linkMenu(flow, ed.id, edit));
  const onPaneContextMenu = (e: React.MouseEvent | MouseEvent) => {
    const at = rf.current?.screenToFlowPosition({ x: e.clientX, y: e.clientY }) ?? { x: 0, y: 0 };
    menu(e, canvasMenu(flow, [Math.round(at.x), Math.round(at.y)], p.agent, edit, p.setSelected));
  };
  const onInit = (i: ReactFlowInstance<Node<StepData>, Edge>) => void (rf.current = i);
  return { onNodesChange, onEdgesChange, onNodeDragStop, onConnect, onNodeContextMenu, onEdgeContextMenu, onPaneContextMenu, onInit };
}

export function FlowCanvas(p: Props) {
  const g = useMemo(() => graph(p.flow, p.agents, p.run, p.selected), [p.flow, p.agents, p.run, p.selected]);
  const [rfNodes, setNodes] = useCopy(g.nodes, keepNode);
  const [rfEdges, setEdges] = useCopy(g.edges, keepEdge);
  const edits = useEdits(p, setNodes, setEdges);
  const openPane = (_: unknown, n: Node) => {
    const pane = p.run?.nodes.find((x) => x.id === n.id)?.pane;
    if (typeof pane === "number") p.onPane(pane);
  };
  return (
    <ReactFlow
      nodes={rfNodes}
      edges={rfEdges}
      nodeTypes={nodeTypes}
      {...edits}
      onPaneClick={() => p.setSelected(null)}
      onNodeDoubleClick={openPane}
      deleteKeyCode={["Delete", "Backspace"]}
      fitView
      fitViewOptions={FIT}
      proOptions={{ hideAttribution: true }}
    >
      <FitWhen steps={g.nodes.length} />
      <Legend />
      <Background gap={20} />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}
