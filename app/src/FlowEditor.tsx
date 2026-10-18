// The orchestrator: a flow drawn as a graph and run from here (docs/FLOWS.md). It lives in a pane
// of its own (a view in the layout, which keeps its draft), edits the flow file's TOML as JSON
// (flowModel.ts), asks the daemon's checker what's wrong as it goes, saves to the folder or to the
// user's own flows, and runs it: the steps then show the run's state, and open their panes.
import { useEffect, useMemo, useRef, useState } from "react";
import { Background, Controls, Handle, Position, ReactFlow, useReactFlow, type Connection, type Edge, type EdgeChange, type Node, type NodeChange, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Bot, Flag, FlaskConical, LogIn, UserCheck } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { client } from "./client";
import { addNode, blank, COL, connect, disconnect, find, firsts, kindOf, loop, newNode, nodes, patch, positions, removeNode, unloop, type Flow, type FlowNode, type FlowView, type Kind } from "./flowModel";
import { FlowInspector, NodeInspector, type Choices } from "./FlowInspector";
import { ContextMenu, Dot, Modal, useEscape, type MenuItem } from "./Palette";
import type { FlowFile, NodeInfo, RunInfo } from "./protocol";
import { Conflicted, DOT, Paused, tokens } from "./Runs";

const ENTRY = "__entry";
type StepData = { n?: FlowNode; sub: string; run?: NodeInfo };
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
      <div className="fe-node-sub">{data.sub}</div>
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

/** What a step's card says under its name. */
function sub(n: FlowNode, agents: Choices["agents"]) {
  switch (kindOf(n)) {
    case "agent":
      return [agents.find((a) => a.id === n.agent)?.name ?? n.agent, n.role ?? "coder", n.model, n.effort, n.access === "read-only" ? "read-only" : undefined].filter(Boolean).join(" · ");
    case "check":
      return n.run ?? "";
    case "checkpoint":
      return n.ask ?? "";
    case "exit":
      return n.exit ?? "";
  }
}

const whenLabel = (n: FlowNode) => (n.when ? `if ${n.when === "rejected" ? "one rejected" : "none rejected"}` : undefined);

/** The flow as React Flow's nodes and edges: the entry, the steps, "comes after" edges, and loops. */
function graph(flow: Flow, agents: Choices["agents"], run: RunInfo | undefined, selected: string | null) {
  const at = positions(flow);
  const steps: Node<StepData>[] = nodes(flow).map((n) => ({
    id: n.id,
    type: "step",
    position: { x: at.get(n.id)![0], y: at.get(n.id)![1] },
    data: { n, sub: sub(n, agents), run: run?.nodes.find((x) => x.id === n.id) },
    selected: n.id === selected,
  }));
  const entry: Node<StepData> = { id: ENTRY, type: "step", position: { x: 0, y: 0 }, deletable: false, draggable: false, data: { sub: flow.input_file ? `a file: ${flow.input_file}` : "the task you type" } };
  const edges: Edge[] = [
    ...firsts(flow).map((n) => ({ id: `e>${n.id}`, source: ENTRY, sourceHandle: "out", target: n.id, targetHandle: "in", deletable: false, className: "fe-edge-entry" })),
    // A step's condition, on the first edge into it (it's about all of them).
    ...nodes(flow).flatMap((n) => (n.after ?? []).map((a, i) => ({ id: `a:${a}>${n.id}`, source: a, sourceHandle: "out", target: n.id, targetHandle: "in", label: i ? undefined : whenLabel(n) }))),
    // A loop's edges, one to each step it goes back to; its label once.
    ...nodes(flow).flatMap((n) => (n.again ?? []).map((t, i) => ({ id: `g:${n.id}>${t}`, source: n.id, sourceHandle: "again", target: t, targetHandle: "back", animated: true, label: i ? undefined : `again · ${n.rounds ?? 2} rounds`, className: "fe-edge-loop" }))),
  ];
  return { nodes: [entry, ...steps], edges };
}

/** The flow's draft: the view's (kept in the layout half a second after a change, so other windows
 *  and a restart have it), loaded from its file or started blank when it has none. */
function useDraft(view: FlowView, onView: (v: FlowView) => void, firstAgent: string) {
  const [flow, setLocal] = useState<Flow | null>(view.draft ?? null);
  const latest = useRef(view);
  const mine = useRef(flow);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    latest.current = view;
  });
  // Another window's edit: the view's draft wins.
  useEffect(() => {
    if (view.draft && JSON.stringify(view.draft) !== JSON.stringify(mine.current)) setLocal((mine.current = view.draft));
  }, [view.draft]);
  const empty = view.draft === undefined;
  useEffect(() => {
    if (!empty) return;
    const start = (draft: Flow, more: Partial<FlowView> = {}) => (setLocal((mine.current = draft)), onView({ ...latest.current, draft, ...more }));
    if (!view.file) return start(blank(firstAgent), { saved: undefined, from: undefined });
    client.request({ t: "flowget", name: view.file, cwd: view.cwd }).then(
      (r) => start(r.flow, { from: r.file.from, saved: JSON.stringify(r.flow) }),
      () => start(blank(firstAgent)),
    );
  }, [view.file, empty]);
  const setFlow = (f: Flow) => {
    setLocal((mine.current = f));
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => onView({ ...latest.current, draft: f }), 500);
  };
  const viewNow = (v: Partial<FlowView>) => (clearTimeout(timer.current), onView({ ...latest.current, draft: mine.current ?? undefined, ...v }));
  return { flow, setFlow, viewNow };
}

/** What the checker says of the draft, as it changes. */
function useProblems(flow: Flow | null, cwd: string) {
  const [problems, setProblems] = useState<string[]>([]);
  useEffect(() => {
    if (!flow) return;
    const t = setTimeout(() => client.request({ t: "flowcheck", flow, cwd }).then((r) => setProblems(r.problems), () => {}), 400);
    return () => clearTimeout(t);
  }, [flow, cwd]);
  return problems;
}

/** The roles of the folder (the user's own), for the role picker, and saving a new one. */
function useRoles(cwd: string, report: (e: Error) => null) {
  const [roles, setRoles] = useState<Choices["roles"]>([]);
  useEffect(() => void client.request({ t: "roles", cwd }).then((r) => setRoles(r.roles), () => {}), [cwd]);
  const saveRole: Choices["saveRole"] = (name, role, toFolder) =>
    client.request({ t: "rolesave", name, role, to_folder: toFolder, cwd }).then(
      (r) => (setRoles(r.roles), true),
      (e: Error) => (report(e), false),
    );
  return { roles, saveRole };
}

/** Starting a run: its task (or a file), and its values. */
function RunDialog({ flow, onRun, onClose }: { flow: Flow; onRun: (input: string, file: string, set: Record<string, string>) => void; onClose: () => void }) {
  useEscape(onClose);
  const [input, setInput] = useState("");
  const [file, setFile] = useState(flow.input_file ?? "");
  const [set, setSet] = useState<Record<string, string>>({ ...(flow.vars ?? {}) });
  return (
    <Modal onClose={onClose}>
      <div className="settings fe-run" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-title">Run {flow.name}</div>
        <div className="fe-run-body">
          <label className="fi-field">
            <span className="fi-label">The task</span>
            <textarea autoFocus rows={5} value={input} onChange={(e) => setInput(e.target.value)} placeholder="What should it do? Its steps get it as {input}." />
          </label>
          <label className="fi-field">
            <span className="fi-label">Or a file's text (with the task above added)</span>
            <input value={file} onChange={(e) => setFile(e.target.value)} placeholder="docs/spec.md, in the folder" />
          </label>
          {Object.keys(set).map((k) => (
            <label className="fi-field" key={k}>
              <span className="fi-label">{`{${k}}`}</span>
              <input value={set[k]} onChange={(e) => setSet({ ...set, [k]: e.target.value })} placeholder={k === "check" ? "the repo's tests, e.g. cargo test (empty: no check)" : "empty"} />
            </label>
          ))}
        </div>
        <div className="settings-foot">
          <button onClick={onClose}>Cancel</button>
          <button className="btn" disabled={!input.trim() && !file.trim()} onClick={() => onRun(input, file, set)}>
            Start
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** The run started from here: how it's going, its tokens, its pauses. */
function RunBar({ run, onClose }: { run: RunInfo; onClose: () => void }) {
  const status = run.ended ? (run.ended[0] ? `Done: ${run.ended[1]}` : `Failed: ${run.ended[1]}`) : "Going";
  return (
    <div className="fe-runbar">
      <div className="fe-runbar-head">
        <b>Run {run.id}</b>
        <span className={"run-status" + (run.ended && !run.ended[0] ? " failed" : "")}>{status}</span>
        <span className="muted">
          {tokens(run.spent)}
          {run.budget !== null && ` of ${tokens(run.budget)}`} tokens · double-click a step for its pane
        </span>
        <span className="fe-spacer" />
        {!run.ended && (
          <button className="link" onClick={() => client.request({ t: "flowstop", run: run.id }).catch(() => {})}>
            Stop
          </button>
        )}
        <button className="link" onClick={onClose}>
          {run.ended ? "Clear" : "Hide"}
        </button>
      </div>
      {run.paused && !run.ended && <Paused run={run} />}
      {run.conflict && !run.ended && <Conflicted run={run} />}
    </div>
  );
}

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

/** The canvas's edits: placing, selecting, removing, connecting (right handle: "comes after"; bottom
 *  handle: a loop back to an earlier step). */
function canvasEdits(flow: Flow, setFlow: (f: Flow) => void, setSelected: (id: string | null) => void) {
  const onNodesChange = (changes: NodeChange<Node<StepData>>[]) => {
    let f = flow;
    for (const c of changes.filter((c) => !("id" in c) || c.id !== ENTRY)) {
      if (c.type === "position" && c.position) f = patch(f, c.id, { at: [Math.round(c.position.x), Math.round(c.position.y)] });
      if (c.type === "select" && c.selected) setSelected(c.id);
      if (c.type === "remove") f = removeNode(f, c.id);
    }
    if (f !== flow) setFlow(f);
  };
  const onEdgesChange = (changes: EdgeChange[]) => {
    let f = flow;
    for (const c of changes) {
      const m = c.type === "remove" ? c.id.match(/^([ag]):(.+)>(.+)$/) : null;
      if (m) f = m[1] === "a" ? disconnect(f, m[2], m[3]) : unloop(f, m[2], m[3]);
    }
    if (f !== flow) setFlow(f);
  };
  const onConnect = (c: Connection) => {
    if (c.source === ENTRY || c.target === ENTRY) return;
    setFlow(c.sourceHandle === "again" ? loop(flow, c.source, c.target) : connect(flow, c.source, c.target));
  };
  return { onNodesChange, onEdgesChange, onConnect };
}

type Props = {
  view: FlowView;
  onView: (v: FlowView) => void;
  choices: Omit<Choices, "roles" | "saveRole">;
  runs: Record<string, RunInfo>;
  onPane: (pane: number) => void;
  report: (e: Error) => null;
};

/** The flow file a run starts from: the folder's by its path (a same-named one of the user's would
 *  win by name), else by its name. */
const runTarget = (v: FlowView) => (v.from === "folder" ? `${v.cwd}/.kaptn/flows/${v.file}.toml` : v.file!);

/** The agent a new step gets: the first one with an account set up. */
const firstAgentOf = (c: Props["choices"]) => c.agents.find((a) => c.accounts.some((x) => x.agent === a.id))?.id ?? c.agents[0]?.id ?? "claude";

/** Saved to a file of the user's (the folder's or theirs), under the name it has now. */
const savedAs = (v: FlowView, name?: string) => (v.from === "folder" || v.from === "kaptn") && v.file === name;

type SideProps = { flow: Flow; selected: string | null; setFlow: (f: Flow) => void; choices: Choices; folder: string; onFolder: () => void };

function Side({ flow, selected, setFlow, choices, folder, onFolder }: SideProps) {
  const node = selected ? find(flow, selected) : undefined;
  return (
    <aside className="fe-inspector" aria-label={node ? `Step ${node.id}` : "The flow"}>
      {node ? <NodeInspector flow={flow} n={node} onFlow={setFlow} choices={choices} /> : <FlowInspector flow={flow} onFlow={setFlow} folder={folder} onFolder={onFolder} />}
    </aside>
  );
}

export function FlowEditor(props: Props) {
  const { view, choices, runs, report } = props;
  const firstAgent = firstAgentOf(choices);
  const { flow, setFlow, viewNow } = useDraft(view, props.onView, firstAgent);
  const problems = useProblems(flow, view.cwd);
  const { roles, saveRole } = useRoles(view.cwd, report);
  const [selected, setSelected] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [running, setRunning] = useState(false);
  const [showProblems, setShowProblems] = useState(false);
  const run = runs[view.run ?? ""];
  const g = useMemo(() => flow && graph(flow, choices.agents, run, selected), [flow, choices.agents, run, selected]);
  if (!flow || !g) return <div className="fe-loading">Loading the flow…</div>;

  const save = (toFolder: boolean) => {
    if (!flow.name) return report(new Error("Name the flow first (top left)."));
    client.request({ t: "flowsave", name: flow.name, to_folder: toFolder, flow, cwd: view.cwd }).then((r) => {
      viewNow({ file: flow.name, from: toFolder ? "folder" : "kaptn", saved: JSON.stringify(flow) });
      setShowProblems(r.problems.length > 0);
    }, report);
  };
  const files = (e: React.MouseEvent) => {
    const at = { x: e.clientX, y: e.clientY };
    const where: Record<FlowFile["from"], string> = { builtin: "built in", folder: "this folder", kaptn: "my flows" };
    client.request({ t: "flowfiles", cwd: view.cwd }).then((r) => {
      const open = (file?: string) => (setSelected(null), props.onView({ kind: "flow", cwd: view.cwd, file }));
      const items = r.flows.map((f) => ({ label: `${f.name} · ${where[f.from]}${f.description ? ` · ${f.description}` : ""}`, run: () => open(f.name) }));
      setMenu({ ...at, items: [{ label: "New flow", run: () => open() }, ...items] });
    }, report);
  };
  const saveMenu = (e: React.MouseEvent) =>
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "In this folder (.kaptn/flows, shared with the repo)", run: () => save(true) },
        { label: "In my flows (every folder)", run: () => save(false) },
      ],
    });
  const add = (kind: Kind) => {
    const right = Math.max(0, ...[...positions(flow).values()].map((p) => p[0])) + COL;
    const n = newNode(flow, kind, [right, 40], firstAgent);
    const last = nodes(flow)[nodes(flow).length - 1]?.id;
    setFlow(addNode(flow, kind === "exit" && last ? { ...n, after: [last] } : n));
    setSelected(n.id);
  };
  // Another folder: the flow comes along as a draft (saving asks where again).
  const changeFolder = async () => {
    const cwd = await open({ directory: true, title: "The flow's folder", defaultPath: view.cwd || undefined });
    if (typeof cwd === "string") viewNow({ cwd, from: view.from === "builtin" ? "builtin" : undefined, saved: view.from === "builtin" ? view.saved : undefined });
  };
  const start = (input: string, file: string, set: Record<string, string>) => {
    setRunning(false);
    client.request({ t: "flowrun", flow: runTarget(view), input, input_file: file || undefined, cwd: view.cwd, set }).then((r) => viewNow({ run: r.id }), report);
  };
  const dirty = JSON.stringify(flow) !== view.saved;
  const onSave = (e: React.MouseEvent) => (savedAs(view, flow.name) ? save(view.from === "folder") : saveMenu(e));
  const toolbar = { flow, setFlow, problems, dirty, view, showProblems, setShowProblems, onOpen: files, onSave, onAdd: add, onRun: () => setRunning(true) };
  return (
    <div className="flow-editor">
      <Toolbar {...toolbar} />
      {run && <RunBar run={run} onClose={() => viewNow({ run: undefined })} />}
      <div className="fe-main">
        <div className="fe-canvas">
          <ReactFlow
            nodes={g.nodes}
            edges={g.edges}
            nodeTypes={nodeTypes}
            {...canvasEdits(flow, setFlow, setSelected)}
            onPaneClick={() => setSelected(null)}
            onNodeDoubleClick={(_, n) => {
              const pane = run?.nodes.find((x) => x.id === n.id)?.pane;
              if (typeof pane === "number") props.onPane(pane);
            }}
            deleteKeyCode={["Delete", "Backspace"]}
            fitView
            fitViewOptions={FIT}
            proOptions={{ hideAttribution: true }}
          >
            <FitWhen steps={g.nodes.length} />
            <Background gap={20} />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
        <Side flow={flow} selected={selected} setFlow={setFlow} choices={{ ...choices, roles, saveRole }} folder={view.cwd} onFolder={changeFolder} />
      </div>
      {running && <RunDialog flow={flow} onRun={start} onClose={() => setRunning(false)} />}
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

type ToolbarProps = {
  flow: Flow;
  setFlow: (f: Flow) => void;
  problems: string[];
  dirty: boolean;
  view: FlowView;
  showProblems: boolean;
  setShowProblems: (v: boolean) => void;
  onOpen: (e: React.MouseEvent) => void;
  onSave: (e: React.MouseEvent) => void;
  onAdd: (k: Kind) => void;
  onRun: () => void;
};

function Problems({ problems, show, setShow }: { problems: string[]; show: boolean; setShow: (v: boolean) => void }) {
  const n = problems.length;
  return (
    <>
      <button className={"fe-problems" + (n ? " bad" : "")} onClick={() => setShow(!show)} aria-expanded={show}>
        {n ? `${n} problem${n > 1 ? "s" : ""}` : "No problems"}
      </button>
      {show && n > 0 && (
        <ul className="fe-problem-list" role="status">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
    </>
  );
}

function AddStep({ flow, onAdd }: { flow: Flow; onAdd: (k: Kind) => void }) {
  return (
    <span className="fe-add" role="group" aria-label="Add a step">
      <button onClick={() => onAdd("agent")}>+ Agent</button>
      <button onClick={() => onAdd("check")}>+ Check</button>
      <button onClick={() => onAdd("checkpoint")}>+ Checkpoint</button>
      <button onClick={() => onAdd("exit")} disabled={nodes(flow).some((x) => kindOf(x) === "exit")}>
        + Exit
      </button>
    </span>
  );
}

/** Why Run is off, if it is: a built-in flow runs as it is; a changed or new one is saved first. */
function cantRun(dirty: boolean, view: FlowView, problems: string[]) {
  if (problems.length) return "Fix its problems first";
  return dirty || !(view.from === "folder" || view.from === "kaptn" || view.from === "builtin") ? "Save it first" : null;
}

function Toolbar({ flow, setFlow, problems, dirty, view, showProblems, setShowProblems, onOpen, onSave, onAdd, onRun }: ToolbarProps) {
  const why = cantRun(dirty, view, problems);
  return (
    <div className="fe-toolbar-wrap">
      <div className="fe-toolbar">
        <input className="fe-name" value={flow.name ?? ""} onChange={(e) => setFlow({ ...flow, name: e.target.value.replace(/[^\w-]/g, "") })} placeholder="name-it" aria-label="Flow name" />
        <button className="btn" onClick={onOpen}>
          Open…
        </button>
        <button className="btn" onClick={onSave}>
          {savedAs(view, flow.name) ? "Save" : "Save…"}
        </button>
        <AddStep flow={flow} onAdd={onAdd} />
        <span className="fe-spacer" />
        <Problems problems={problems} show={showProblems} setShow={setShowProblems} />
        <span className="muted">{dirty ? "Unsaved" : "Saved"}</span>
        <button className="btn" disabled={!!why} title={why ?? "Start a run of it"} onClick={onRun}>
          Run
        </button>
      </div>
    </div>
  );
}
