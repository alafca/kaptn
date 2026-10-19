// Flows to run: an orchestrator pane (a view in the layout) shows the flow it was given, drawn and
// not edited, runs it, and shows the run's state on its steps; the picker a new one starts from
// lists the saved flows and previews the one clicked. Flows are made in the flow factory
// (FlowEditor.tsx).
import { useEffect, useRef, useState } from "react";
import { client } from "./client";
import { FlowPreview } from "./FlowCanvas";
import type { Choices } from "./FlowInspector";
import { isDirty, type Flow, type FlowView } from "./flowModel";
import { basename } from "./layout";
import type { FlowFile, RunInfo } from "./protocol";
import { RunHead } from "./Runs";
import { Sheet, useEscape } from "./widgets";

/** A saved flow: its name and where it's kept. */
export type FlowRef = Pick<FlowFile, "name" | "from">;

/** The saved flows, grouped by where they're kept: the user's own, the folder's, the built-in ones.
 *  Read again when `version` changes (a flow saved). */
export function FlowList(props: { cwd: string; version: number; sel?: FlowRef; onSel: (f: FlowFile) => void; onPick?: (f: FlowFile) => void; children?: React.ReactNode }) {
  const [flows, setFlows] = useState<FlowFile[] | null>(null);
  useEffect(() => void client.request({ t: "flowfiles", cwd: props.cwd }).then((r) => setFlows(r.flows), () => setFlows([])), [props.cwd, props.version]);
  const groups: [FlowFile["from"], string][] = [
    ["kaptn", "My flows"],
    ["folder", `In ${basename(props.cwd) || "this folder"}`],
    ["builtin", "Built in"],
  ];
  return (
    <nav className="vs-nav fe-list" aria-label="Flows">
      {props.children}
      {!flows && <p className="settings-help">Reading…</p>}
      {groups.map(([from, name]) => {
        const mine = flows?.filter((f) => f.from === from) ?? [];
        return (
          mine.length > 0 && (
            <div key={from}>
              <div className="vs-agent">{name}</div>
              {mine.map((f) => {
                const on = props.sel?.name === f.name && props.sel.from === f.from;
                return (
                  <button key={f.name} className={"vs-account" + (on ? " on" : "")} aria-current={on} title={f.description || undefined} onClick={() => props.onSel(f)} onDoubleClick={() => props.onPick?.(f)}>
                    {f.name}
                  </button>
                );
              })}
            </div>
          )
        );
      })}
    </nav>
  );
}

/** The flow a new orchestrator pane runs: one clicked is previewed, Select (or a double-click) takes
 *  it; New flow goes to the factory. */
export function FlowPicker(props: { cwd: string; agents: Choices["agents"]; version: number; onSelect: (f: FlowRef) => void; onNew: () => void; onClose: () => void }) {
  useEscape(props.onClose);
  const [sel, setSel] = useState<FlowFile | null>(null);
  const [flow, setFlow] = useState<Flow | null>(null);
  useEffect(() => {
    if (!sel) return;
    setFlow(null);
    client.request({ t: "flowget", name: sel.name, from: sel.from, cwd: props.cwd }).then((r) => setFlow(r.flow), () => {});
  }, [sel]);
  return (
    <Sheet
      title="Choose a flow"
      className="flow-picker"
      onClose={props.onClose}
      foot={
        <>
          <button className="btn" onClick={props.onNew}>
            New flow…
          </button>
          <span className="fe-spacer" />
          <button className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!sel} onClick={() => sel && props.onSelect(sel)}>
            Select
          </button>
        </>
      }
    >
      <div className="vs">
        <FlowList cwd={props.cwd} version={props.version} sel={sel ?? undefined} onSel={setSel} onPick={props.onSelect} />
        <section className="fe-preview flow-editor">
          {!sel ? (
            <p className="fe-loading">Click a flow to see it.</p>
          ) : (
            <>
              {sel.description && <p className="fe-description">{sel.description}</p>}
              {flow ? <FlowPreview key={sel.from + sel.name} flow={flow} agents={props.agents} /> : <p className="fe-loading">Reading…</p>}
            </>
          )}
        </section>
      </div>
    </Sheet>
  );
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
  agents: Choices["agents"];
  runs: Record<string, RunInfo>;
  onPane: (pane: number) => void;
  /** Opens its flow in the flow factory. */
  onEdit: () => void;
  report: (e: Error) => null;
  /** Bumped when a flow is saved: its file is read again. */
  version: number;
  /** Its pane is the focused one: the keyboard comes here (as a terminal takes it). */
  focused: boolean;
};


/** Why Run is off, if it is: a draft from before the flow factory, never saved, or no flow. */
const cantRun = (v: FlowView) => (isDirty(v) ? "Unsaved: save it in the flow factory" : !v.file ? "No flow: make one in the flow factory" : null);

/** The flow the pane shows: its file (read again when a flow is saved), or a draft from before the
 *  flow factory, never saved (edited there). */
function useShown(view: FlowView, version: number, report: (e: Error) => null) {
  const [loaded, setLoaded] = useState<Flow | null>(null);
  useEffect(() => {
    if (view.file) client.request({ t: "flowget", name: view.file, from: view.from, cwd: view.cwd }).then((r) => setLoaded(r.flow), report);
  }, [view.file, view.from, view.cwd, version]);
  return isDirty(view) ? view.draft! : loaded;
}

/** The pane's toolbar: the flow's name and what it does, editing it, running it. */
function PaneBar({ flow, view, onEdit, onRun }: { flow: Flow | null; view: FlowView; onEdit: () => void; onRun: () => void }) {
  const why = cantRun(view);
  return (
    <div className="fe-toolbar-wrap">
      <div className="fe-toolbar">
        <b>{flow?.name ?? view.file ?? "No flow"}</b>
        <span className="muted fe-why">{flow?.description}</span>
        <span className="fe-spacer" />
        {why && <span className="muted fe-why">{why}</span>}
        <button className="btn" onClick={onEdit}>
          Edit in flow factory
        </button>
        <button className="btn primary" disabled={!!why || !flow} title={why ?? "Start a run of it"} onClick={onRun}>
          Run
        </button>
      </div>
    </div>
  );
}

/** An orchestrator pane: its flow, Run, and the run's state on the steps. */
export function FlowPane({ view, onView, agents, runs, onPane, onEdit, report, version, focused }: Props) {
  const flow = useShown(view, version, report);
  const [running, setRunning] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused && !root.current?.contains(document.activeElement)) root.current?.focus();
  }, [focused]);
  const run = runs[view.run ?? ""];
  const start = (input: string, file: string, set: Record<string, string>) => {
    setRunning(false);
    client.request({ t: "flowrun", flow: view.file!, from: view.from, input, input_file: file || undefined, cwd: view.cwd, set }).then((r) => onView({ ...view, run: r.id }), report);
  };
  return (
    <div ref={root} className="flow-editor" tabIndex={-1}>
      <PaneBar flow={flow} view={view} onEdit={onEdit} onRun={() => setRunning(true)} />
      {run && <RunBar run={run} onClose={() => onView({ ...view, run: undefined })} />}
      <div className="fe-main">{flow ? <FlowPreview flow={flow} agents={agents} run={run} onPane={onPane} /> : <p className="fe-loading">{view.file ? "Loading the flow…" : "This orchestrator has no flow."}</p>}</div>
      {running && flow && <RunDialog flow={flow} onRun={start} onClose={() => setRunning(false)} />}
    </div>
  );
}
