// The orchestrator: a flow drawn as a graph and run from here (docs/FLOWS.md). It lives in a pane
// of its own (a view in the layout, which keeps its draft), edits the flow file's TOML as JSON
// (flowModel.ts), asks the daemon's checker what's wrong as it goes, saves to the folder or to the
// user's own flows, and runs it: the steps then show the run's state, and open their panes. Its
// edits undo and redo (Ctrl+Z, Ctrl+Y) outside a text field.
import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { client, MAC } from "./client";
import { FlowCanvas, type Loose, type Menu } from "./FlowCanvas";
import { addFloating, blank, find, isDirty, kindOf, nodes, toId, type Flow, type FlowView, type Kind } from "./flowModel";
import { KIND_NAME, LINK_KINDS, LINK_NAME } from "./flowMenus";
import { FlowInspector, NodeInspector, type Choices } from "./FlowInspector";
import { ContextMenu, Sheet, useEscape } from "./widgets";
import type { FlowFile, RunInfo } from "./protocol";
import { RunHead } from "./Runs";

/** The flow's draft: the view's (kept in the layout half a second after a change, so other windows
 *  and a restart have it), loaded from its file or started blank when it has none. */
function useDraft(view: FlowView, onView: (v: FlowView) => void, firstAgent: string) {
  const [flow, setLocal] = useState<Flow | null>(view.draft ?? null);
  const latest = useRef({ view, onView });
  const mine = useRef(flow);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    latest.current = { view, onView };
  });
  const stopTimer = () => (clearTimeout(timer.current), (timer.current = undefined));
  const keep = (more: Partial<FlowView> = {}) => (stopTimer(), latest.current.onView({ ...latest.current.view, draft: mine.current ?? undefined, ...more }));
  // Gone from the window (closed, or moved in the layout): a change not kept yet is kept now.
  useEffect(() => () => void (timer.current !== undefined && keep()), []);
  // Another window's edit: the view's draft wins, unless this one has a change still to keep.
  useEffect(() => {
    if (timer.current === undefined && view.draft && JSON.stringify(view.draft) !== JSON.stringify(mine.current)) setLocal((mine.current = view.draft));
  }, [view.draft]);
  const empty = view.draft === undefined;
  useEffect(() => {
    if (!empty) return;
    const start = (draft: Flow, more: Partial<FlowView> = {}) => (setLocal((mine.current = draft)), keep(more));
    if (!view.file) return start(blank(firstAgent), { saved: undefined, from: undefined });
    client.request({ t: "flowget", name: view.file, from: view.from, cwd: view.cwd }).then(
      (r) => start(r.flow, { from: r.file.from, saved: JSON.stringify(r.flow) }),
      () => start(blank(firstAgent)),
    );
  }, [view.file, empty]);
  const setFlow = (f: Flow) => {
    setLocal((mine.current = f));
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => keep(), 500);
  };
  /** Another flow in the view: this one's change not kept yet is dropped (the user was asked). */
  const replace = (v: FlowView) => (stopTimer(), latest.current.onView(v));
  return { flow, setFlow, viewNow: keep, replace };
}

/** What the checker says of the draft, as it changes (where its steps are drawn changes nothing). */
function useProblems(flow: Flow | null, cwd: string) {
  const [problems, setProblems] = useState<string[]>([]);
  const checked = flow && JSON.stringify({ ...flow, node: nodes(flow).map((n) => ({ ...n, at: undefined })) });
  useEffect(() => {
    if (!checked) return;
    const t = setTimeout(() => client.request({ t: "flowcheck", flow: JSON.parse(checked), cwd }).then((r) => setProblems(r.problems), () => {}), 400);
    return () => clearTimeout(t);
  }, [checked, cwd]);
  return problems;
}

/** Each orchestrator's undo history, by its pane: kept while its tab isn't shown (the editor is
 *  unmounted then). ponytail: never pruned, a few flows per closed orchestrator; prune on close if
 *  it ever matters. */
const HISTORIES = new Map<number, { past: Flow[]; future: Flow[]; file?: string }>();

/** Where a toolbar button's menu opens: at the pointer, or under the button when the keyboard
 *  pressed it (a click from the keyboard has no pointer position). */
const below = (e: React.MouseEvent) => {
  if (e.detail) return { x: e.clientX, y: e.clientY };
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  return { x: r.left, y: r.bottom };
};

/** Undo and redo of the flow's edits. Typing in a field is one step per pause, not per key. */
function useHistory(id: number, flow: Flow | null, setFlow: (f: Flow) => void, file?: string) {
  if (!HISTORIES.has(id)) HISTORIES.set(id, { past: [], future: [], file });
  const h = HISTORIES.get(id)!;
  const last = useRef(0);
  // Another flow opened: its history starts there.
  useEffect(() => {
    if (h.file === file) return;
    h.file = file;
    h.past.length = h.future.length = 0;
  }, [file]);
  const edit = (f: Flow) => {
    if (!flow || f === flow) return;
    if (Date.now() - last.current > 500) h.past.push(flow);
    h.past.splice(0, h.past.length - 100); // the last 100
    last.current = Date.now();
    h.future.length = 0;
    setFlow(f);
  };
  const step = (from: Flow[], to: Flow[]) => {
    const f = from.pop();
    if (!f || !flow) return;
    to.push(flow);
    last.current = 0;
    setFlow(f);
  };
  return { edit, undo: () => step(h.past, h.future), redo: () => step(h.future, h.past) };
}

/** Ctrl+Z / Ctrl+Y (and Ctrl+Shift+Z; Cmd+Z / Cmd+Shift+Z on macOS) outside a text field, which
 *  has its own. */
function undoKey(e: React.KeyboardEvent): "undo" | "redo" | undefined {
  if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]") || e.altKey || !(MAC ? e.metaKey : e.ctrlKey)) return;
  if (e.code === "KeyZ") return e.shiftKey ? "redo" : "undo";
  if (e.code === "KeyY" && !MAC) return "redo";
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
    <Sheet
      title={`Run ${flow.name}`}
      className="fe-run"
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!input.trim() && !file.trim()} onClick={() => onRun(input, file, set)}>
            Start
          </button>
        </>
      }
    >
      <div className="fe-run-body">
          <label className="fi-field">
            <span className="fi-label">The task</span>
            <textarea data-autofocus rows={5} value={input} onChange={(e) => setInput(e.target.value)} placeholder="What should it do? Its steps get it as {input}." />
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
    </Sheet>
  );
}

/** The run started from here: how it's going, its tokens, its pauses. */
function RunBar({ run, onClose }: { run: RunInfo; onClose: () => void }) {
  const hide = (
    <>
      <span className="fe-spacer" />
      <button className="link" onClick={onClose}>
        {run.ended ? "Clear" : "Hide"}
      </button>
    </>
  );
  return (
    <div className="fe-runbar">
      <RunHead run={run} className="fe-runbar-head" title={<b>Run {run.id}</b>} more=" · double-click a step for its pane" end={hide} />
    </div>
  );
}

type Props = {
  view: FlowView;
  onView: (v: FlowView) => void;
  choices: Omit<Choices, "roles" | "saveRole">;
  runs: Record<string, RunInfo>;
  onPane: (pane: number) => void;
  report: (e: Error) => null;
  /** Asks the user before something that loses their work. */
  confirm: (c: { title: string; body: string; action: string; run: () => void }) => void;
  /** Its pane is the focused one: the keyboard comes here (as a terminal takes it). */
  focused: boolean;
  /** Its pane's id. */
  id: number;
};

/** The agent a new step gets: the first one with an account set up. */
const firstAgentOf = (c: Props["choices"]) => c.agents.find((a) => c.accounts.some((x) => x.agent === a.id))?.id ?? c.agents[0]?.id ?? "claude";

/** Saved to a file of the user's (the folder's or theirs), under the name it has now. */
const savedAs = (v: FlowView, name?: string) => (v.from === "folder" || v.from === "kaptn") && v.file === name;

export function FlowEditor(props: Props) {
  const { view, choices, runs, report } = props;
  const firstAgent = firstAgentOf(choices);
  const { flow, setFlow: setDraft, viewNow, replace } = useDraft(view, props.onView, firstAgent);
  const { edit: setFlow, undo, redo } = useHistory(props.id, flow, setDraft, view.file);
  const problems = useProblems(flow, view.cwd);
  const { roles, saveRole } = useRoles(view.cwd, report);
  const [selected, setSelected] = useState<string | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [running, setRunning] = useState(false);
  const [showProblems, setShowProblems] = useState(false);
  const [loose, setLoose] = useState<Loose | null>(null);
  const run = runs[view.run ?? ""];
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (props.focused && !root.current?.contains(document.activeElement)) root.current?.focus();
  }, [props.focused, !!flow]); // the editor shows once the flow is read
  if (!flow) return <div className="fe-loading">Loading the flow…</div>;
  const dirty = isDirty({ ...view, draft: flow });

  const save = (toFolder: boolean) => {
    if (!flow.name) return report(new Error("Name the flow first (top left)."));
    client.request({ t: "flowsave", name: flow.name, to_folder: toFolder, flow, cwd: view.cwd }).then((r) => {
      viewNow({ file: flow.name, from: toFolder ? "folder" : "kaptn", saved: JSON.stringify(flow) });
      setShowProblems(r.problems.length > 0);
    }, report);
  };
  const files = (e: React.MouseEvent) => {
    const at = below(e);
    const where: Record<FlowFile["from"], string> = { builtin: "built in", folder: "this folder", kaptn: "my flows" };
    // Another flow in this view: this one's unsaved changes go, so the user is asked first.
    const open = (file?: string, from?: string) => {
      const go = () => (setSelected(null), replace({ kind: "flow", cwd: view.cwd, file, from }));
      if (!dirty) return go();
      props.confirm({ title: "Open another flow?", body: "This one has unsaved changes, and they'll be lost.", action: "Open", run: go });
    };
    client.request({ t: "flowfiles", cwd: view.cwd }).then((r) => {
      const items = r.flows.map((f) => ({ label: `${f.name} · ${where[f.from]}${f.description ? ` · ${f.description}` : ""}`, run: () => open(f.name, f.from) }));
      setMenu({ ...at, items: [{ label: "New flow", run: () => open() }, ...items] });
    }, report);
  };
  const saveMenu = (e: React.MouseEvent) =>
    setMenu({
      ...below(e),
      items: [
        { label: "In this folder (.kaptn/flows, shared with the repo)", run: () => save(true) },
        { label: "In my flows (every folder)", run: () => save(false) },
      ],
    });
  // Linked to nothing yet, beside the selected step (or the last one).
  const add = (kind: Kind) => {
    const added = addFloating(flow, kind, selected ?? nodes(flow)[nodes(flow).length - 1]?.id, firstAgent);
    setFlow(added.flow);
    setSelected(added.id);
  };
  // A loose link of `kind` in the middle of the canvas, its ends to drag onto steps.
  const addLink = (e: React.MouseEvent) => setMenu({ ...below(e), items: LINK_KINDS.map((k) => ({ label: LINK_NAME[k], run: () => setLoose({ kind: k, from: null, to: null }) })) });
  // Another folder: the flow comes along as a draft (saving asks where again).
  const changeFolder = async () => {
    const cwd = await open({ directory: true, title: "The flow's folder", defaultPath: view.cwd || undefined });
    if (typeof cwd === "string") viewNow({ cwd, from: view.from === "builtin" ? "builtin" : undefined, saved: view.from === "builtin" ? view.saved : undefined });
  };
  const start = (input: string, file: string, set: Record<string, string>) => {
    setRunning(false);
    client.request({ t: "flowrun", flow: view.file!, from: view.from, input, input_file: file || undefined, cwd: view.cwd, set }).then((r) => viewNow({ run: r.id }), report);
  };
  const onSave = (e: React.MouseEvent) => (savedAs(view, flow.name) ? save(view.from === "folder") : saveMenu(e));
  const toolbar = { flow, setFlow, problems, dirty, view, showProblems, setShowProblems, onOpen: files, onSave, onAdd: add, onAddLink: addLink, onRun: () => setRunning(true) };
  const node = selected ? find(flow, selected) : undefined;
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && loose) return setLoose(null);
    const k = undoKey(e);
    if (!k) return;
    e.preventDefault();
    (k === "undo" ? undo : redo)();
  };
  // Clicking the canvas puts the keys here (React Flow's empty canvas takes no focus of its own).
  const onMouseDown = (e: React.MouseEvent) => !(e.target as HTMLElement).closest("input, textarea, select, button") && (e.currentTarget as HTMLElement).focus();
  return (
    <div ref={root} className="flow-editor" tabIndex={-1} onKeyDown={onKeyDown} onMouseDown={onMouseDown}>
      <Toolbar {...toolbar} />
      {run && <RunBar run={run} onClose={() => viewNow({ run: undefined })} />}
      <div className="fe-main">
        <FlowCanvas
          flow={flow}
          edit={setFlow}
          selected={selected}
          setSelected={setSelected}
          loose={loose}
          setLoose={setLoose}
          run={run}
          agents={choices.agents}
          agent={firstAgent}
          onPane={props.onPane}
          onMenu={setMenu}
          onRefused={(why) => report(new Error(`Can't link that: ${why}.`))}
        />
        <aside className="fe-inspector" aria-label={node ? `Step ${node.id}` : "The flow"}>
          {node ? (
            <NodeInspector flow={flow} n={node} onFlow={setFlow} onRename={setSelected} choices={{ ...choices, roles, saveRole }} />
          ) : (
            <FlowInspector flow={flow} onFlow={setFlow} folder={view.cwd} onFolder={changeFolder} />
          )}
        </aside>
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
  onAddLink: (e: React.MouseEvent) => void;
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

const ADD: [Kind, string][] = [
  ["agent", "+ Agent"],
  ["check", "+ Check"],
  ["checkpoint", "+ Human in the loop"],
  ["exit", "+ Exit"],
];

/** New steps, linked to nothing yet, and a new link (loose, its ends to drag onto steps). */
function AddStep({ flow, onAdd, onAddLink }: { flow: Flow; onAdd: (k: Kind) => void; onAddLink: (e: React.MouseEvent) => void }) {
  const hasExit = nodes(flow).some((x) => kindOf(x) === "exit");
  return (
    <span className="fe-add" role="group" aria-label="Add a step or a link">
      {ADD.map(([k, label]) => (
        <button key={k} onClick={() => onAdd(k)} disabled={k === "exit" && hasExit} title={`Adds ${KIND_NAME[k]}, linked to nothing yet`}>
          {label}
        </button>
      ))}
      <button onClick={onAddLink} aria-haspopup="menu" title="A link to draw: pick its kind, then drag its ends onto steps">
        + Link ▾
      </button>
    </span>
  );
}

/** Why Run is off, if it is: a built-in flow runs as it is; a changed or new one is saved first. */
function cantRun(dirty: boolean, view: FlowView, problems: string[]) {
  if (problems.length) return "Fix its problems first";
  return dirty || !(view.from === "folder" || view.from === "kaptn" || view.from === "builtin") ? "Save it first" : null;
}

function Toolbar({ flow, setFlow, problems, dirty, view, showProblems, setShowProblems, onOpen, onSave, onAdd, onAddLink, onRun }: ToolbarProps) {
  const why = cantRun(dirty, view, problems);
  return (
    <div className="fe-toolbar-wrap">
      <div className="fe-toolbar">
        <input className="fe-name" value={flow.name ?? ""} onChange={(e) => setFlow({ ...flow, name: toId(e.target.value) })} placeholder="name-it" aria-label="Flow name" />
        <button className="btn" onClick={onOpen}>
          Open…
        </button>
        <button className="btn" onClick={onSave}>
          {savedAs(view, flow.name) ? "Save" : "Save…"}
        </button>
        <AddStep flow={flow} onAdd={onAdd} onAddLink={onAddLink} />
        <span className="fe-spacer" />
        <Problems problems={problems} show={showProblems} setShow={setShowProblems} />
        <span className="muted">{dirty ? "Unsaved" : "Saved"}</span>
        {why && <span className="muted fe-why">{why}</span>}
        <button className="btn primary" disabled={!!why} title={why ?? "Start a run of it"} onClick={onRun}>
          Run
        </button>
      </div>
    </div>
  );
}
