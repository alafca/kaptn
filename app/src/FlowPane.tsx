// Flows to run: a flow pane (a view in the layout) shows the flow it was given, drawn and
// not edited, runs it, and shows the run's state on its steps; the picker a new one starts from
// lists the saved flows and previews the one clicked. Flows are made in the designer, Flows' Design tab
// (FlowEditor.tsx).
import { useEffect, useRef, useState } from "react";
import { client } from "./client";
import { FlowPreview } from "./FlowCanvas";
import type { Choices } from "./FlowInspector";
import { isDirty, type Flow, type FlowView } from "./flowModel";
import { basename } from "./layout";
import type { FlowFile, RunInfo } from "./protocol";
import { RunHead } from "./Runs";
import { Rename, Sheet, useEscape } from "./widgets";

/** A saved flow: its name and where it's kept. */
export type FlowRef = Pick<FlowFile, "name" | "from">;

export const same = (a: FlowRef | undefined, b: FlowRef) => a?.name === b.name && a.from === b.from;

/** A saved flow, read (again when `version` changes): null while it's read, or why it can't be. A
 *  reply for a flow asked before is dropped. */
function useFlow(f: FlowRef | undefined, cwd: string, version = 0) {
  const key = f ? `${f.from}:${f.name}` : "";
  const [got, setGot] = useState<{ key: string; flow?: Flow; error?: string } | null>(null);
  useEffect(() => {
    if (!f) return;
    let live = true;
    client.request({ t: "flowget", name: f.name, from: f.from, cwd }).then(
      (r) => live && setGot({ key, flow: r.flow }),
      (e: Error) => live && setGot({ key, error: e.message }),
    );
    return () => void (live = false);
  }, [key, cwd, version]);
  return got?.key === key ? got : null;
}

type ListProps = {
  cwd: string;
  version: number;
  sel?: FlowRef;
  onSel: (f: FlowFile) => void;
  onPick?: (f: FlowFile) => void;
  /** A flow's menu (right-click, or its ⋯ button), opened at `at`. */
  onMenu?: (f: FlowFile, at: { x: number; y: number }) => void;
  /** The flow being renamed in place, and its new name (null: not renamed). */
  renaming?: FlowRef;
  onRename?: (to: string | null) => void;
  children?: React.ReactNode;
};

/** The saved flows, grouped by where they're kept: the user's own, the folder's, the built-in ones.
 *  Read again when `version` changes (a flow saved). */
export function FlowList(props: ListProps) {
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
              {mine.map((f) => (same(props.renaming, f) ? <Rename key={f.name} value={f.name} onDone={props.onRename!} /> : <FlowRow key={f.name} f={f} on={same(props.sel, f)} {...props} />))}
            </div>
          )
        );
      })}
    </nav>
  );
}

/** A saved flow in the list: a click selects it; its menu, where the list has one. In a dialog
 *  (choosing a flow), the first one takes the keyboard. */
function FlowRow({ f, on, onSel, onPick, onMenu }: ListProps & { f: FlowFile; on: boolean }) {
  // Right-click: at the pointer; the ⋯ button: under it.
  const menu = (e: React.MouseEvent, under: boolean) => {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    onMenu?.(f, under ? { x: r.left, y: r.bottom } : { x: e.clientX, y: e.clientY });
  };
  return (
    <div className="fe-row">
      <button className={"vs-account" + (on ? " on" : "")} aria-current={on} data-autofocus title={f.description || undefined} onClick={() => onSel(f)} onDoubleClick={() => onPick?.(f)} onContextMenu={onMenu && ((e) => menu(e, false))}>
        {f.name}
      </button>
      {onMenu && (
        <button className="fe-more" aria-label={`${f.name}: more`} aria-haspopup="menu" onClick={(e) => menu(e, true)}>
          ⋯
        </button>
      )}
    </div>
  );
}

/** The flow a new flow pane runs: one clicked is previewed, Select (or a double-click) takes
 *  it; New flow goes to the designer. */
export function FlowPicker(props: { cwd: string; agents: Choices["agents"]; version: number; onSelect: (f: FlowRef) => void; onNew: () => void; onClose: () => void }) {
  useEscape(props.onClose);
  const [sel, setSel] = useState<FlowFile>();
  const got = useFlow(sel, props.cwd);
  return (
    <Sheet
      title="Choose a flow"
      className="flow-picker"
      onClose={props.onClose}
      foot={
        <>
          <button className="btn" onClick={props.onNew}>
            New flow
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
        <FlowList cwd={props.cwd} version={props.version} sel={sel} onSel={setSel} onPick={props.onSelect} />
        <section className="flow-editor">
          {!sel ? (
            <p className="fe-loading">Click a flow to see it.</p>
          ) : (
            <>
              {sel.description && <p className="fe-description">{sel.description}</p>}
              {got?.flow ? <FlowPreview key={sel.from + sel.name} flow={got.flow} agents={props.agents} /> : <p className="fe-loading">{got?.error ?? "Reading…"}</p>}
            </>
          )}
        </section>
      </div>
    </Sheet>
  );
}

/** Starting a run of `view`'s saved flow (a flow pane's, the designer's): its task (or a file), and
 *  its values. Start closes it; `onStarted` gets the run's id. */
export function RunDialog({ flow, view, onStarted, onClose, report }: { flow: Flow; view: FlowView; onStarted: (run: string) => void; onClose: () => void; report: (e: Error) => null }) {
  useEscape(onClose);
  const [input, setInput] = useState("");
  const [file, setFile] = useState(flow.input_file ?? "");
  const [set, setSet] = useState<Record<string, string>>({ ...(flow.vars ?? {}) });
  const onRun = () => {
    onClose();
    client.request({ t: "flowrun", flow: view.file!, from: view.from, input, input_file: file || undefined, cwd: view.cwd, set }).then((r) => onStarted(r.id), report);
  };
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
          <button className="btn primary" disabled={!input.trim() && !file.trim()} onClick={onRun}>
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


/** Why Run is off, if it is: a draft from before the flow factory, never saved; no flow; its file
 *  gone (renamed, deleted). */
function cantRun(v: FlowView, error?: string) {
  if (isDirty(v)) return "Unsaved. Save the flow in Flows to run it.";
  if (!v.file) return "No flow yet. Make one in Flows.";
  return error ? `Can't read its flow: ${error}` : null;
}

/** The flow the pane shows: its file (read again when a flow is saved), or a draft from before the
 *  flow factory, never saved (edited there). */
function useShown(view: FlowView, version: number) {
  const got = useFlow(view.file ? { name: view.file, from: view.from as FlowFile["from"] } : undefined, view.cwd, version);
  if (isDirty(view)) return { flow: view.draft! };
  return { flow: got?.flow ?? null, error: got?.error, waiting: !!view.file && !got ? "Loading the flow…" : "This flow pane has no flow." };
}

/** The pane's toolbar: the flow's name and what it does, editing it, running it. */
function PaneBar({ flow, view, error, onEdit, onRun }: { flow: Flow | null; view: FlowView; error?: string; onEdit: () => void; onRun: () => void }) {
  const why = cantRun(view, error);
  return (
    <div className="fe-toolbar-wrap">
      <div className="fe-toolbar">
        <b>{flow?.name ?? view.file ?? "No flow"}</b>
        <span className="muted fe-why">{flow?.description}</span>
        <span className="fe-spacer" />
        {why && <span className="muted fe-why">{why}</span>}
        <button className="btn" onClick={onEdit}>
          Edit in Flows
        </button>
        <button className="btn primary" disabled={!!why || !flow} title={why ?? "Start a run of it"} onClick={onRun}>
          Run
        </button>
      </div>
    </div>
  );
}

/** A flow pane: its flow, Run, and the run's state on the steps. */
export function FlowPane({ view, onView, agents, runs, onPane, onEdit, report, version, focused }: Props) {
  const { flow, error, waiting } = useShown(view, version);
  const [running, setRunning] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused && !root.current?.contains(document.activeElement)) root.current?.focus();
  }, [focused]);
  const run = runs[view.run ?? ""];
  return (
    <div ref={root} className="flow-editor" tabIndex={-1}>
      <PaneBar flow={flow} view={view} error={error} onEdit={onEdit} onRun={() => setRunning(true)} />
      {run && <RunBar run={run} onClose={() => onView({ ...view, run: undefined })} />}
      <div className="fe-main">{flow ? <FlowPreview flow={flow} agents={agents} run={run} onPane={onPane} /> : <p className="fe-loading">{error ?? waiting}</p>}</div>
      {running && flow && <RunDialog flow={flow} view={view} onStarted={(id) => onView({ ...view, run: id })} onClose={() => setRunning(false)} report={report} />}
    </div>
  );
}
