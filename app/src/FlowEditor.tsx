// The flow designer (Flows' Design tab): where flows are made (docs/FLOWS.md). The saved flows on
// the left, the one open drawn as a graph (its draft kept in the layout). It
// edits the flow file's TOML as JSON (flowModel.ts), asks the daemon's checker what's wrong as it
// goes, and saves to the folder or to the user's own flows. Its edits undo and redo (Ctrl+Z,
// Ctrl+Y) outside a text field. Flows run in flow panes (FlowPane.tsx), or from here.
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { client, MAC } from "./client";
import { FlowCanvas, type Loose, type Menu } from "./FlowCanvas";
import { FlowList, RunDialog, same, type FlowRef } from "./FlowPane";
import { addFloating, blank, find, isDirty, kindOf, nodes, sameFile, toId, type Flow, type FlowView, type Kind } from "./flowModel";
import { KIND_NAME, LINK_KINDS, LINK_NAME } from "./flowMenus";
import { FlowInspector, NodeInspector, type Choices } from "./FlowInspector";
import { ContextMenu } from "./widgets";
import { useLatest } from "./util";
import type { FlowFile } from "./protocol";

/** The flow's draft: the view's (kept in the layout half a second after a change, so other windows
 *  and a restart have it), loaded from its file or started blank when it has none. */
function useDraft(view: FlowView, onView: (v: FlowView) => void, firstAgent: string) {
  const [flow, setLocal] = useState<Flow | null>(view.draft ?? null);
  // Bumped as each flow opens: the canvas fits it in view.
  const [opened, setOpened] = useState(0);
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
    // Another flow here: what the last one had still to keep goes with it.
    stopTimer();
    const start = (draft: Flow, more: Partial<FlowView> = {}) => (setLocal((mine.current = draft)), setOpened((n) => n + 1), keep(more));
    if (!view.file) return start(blank(firstAgent), { saved: undefined, from: undefined });
    // Only the reply for the flow still asked for: open A, then B, and A's late answer is dropped.
    let current = true;
    client.request({ t: "flowget", name: view.file, from: view.from, cwd: view.cwd }).then(
      (r) => current && start(r.flow, { from: r.file.from, saved: JSON.stringify(r.flow) }),
      () => current && start(blank(firstAgent)),
    );
    return () => void (current = false);
  }, [view.file, empty]);
  const setFlow = (f: Flow) => {
    setLocal((mine.current = f));
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => keep(), 500);
  };
  /** Another flow in the view: this one's change not kept yet is dropped (the user was asked). */
  const replace = (v: FlowView) => (stopTimer(), latest.current.onView(v));
  return { flow, setFlow, viewNow: keep, replace, opened };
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

/** The factory's undo history: kept while it isn't shown (the editor is unmounted then), for the
 *  flow it was made on (`of`). */
const HISTORY: { past: Flow[]; future: Flow[]; of?: string } = { past: [], future: [] };
const clearHistory = () => void (HISTORY.past.length = HISTORY.future.length = 0);

/** Where a toolbar button's menu opens: at the pointer, or under the button when the keyboard
 *  pressed it (a click from the keyboard has no pointer position). */
const below = (e: React.MouseEvent) => {
  if (e.detail) return { x: e.clientX, y: e.clientY };
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  return { x: r.left, y: r.bottom };
};

/** Undo and redo of the flow's edits. Typing in a field is one step per pause, not per key. */
function useHistory(flow: Flow | null, setFlow: (f: Flow) => void, view: FlowView) {
  const h = HISTORY;
  const last = useRef(0);
  // Another flow opened: its history starts there.
  const of = `${view.from}:${view.cwd}:${view.file}`;
  useEffect(() => {
    if (h.of === of) return;
    h.of = of;
    clearHistory();
  }, [of]);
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
  // By the key's letter, as undo is everywhere (a German keyboard has Z where others have Y).
  const k = e.key.toLowerCase();
  if (k === "z") return e.shiftKey ? "redo" : "undo";
  if (k === "y" && !MAC) return "redo";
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

type Props = {
  view: FlowView;
  onView: (v: FlowView) => void;
  choices: Omit<Choices, "roles" | "saveRole">;
  report: (e: Error) => null;
  /** Asks the user before something that loses their work. */
  confirm: (c: { title: string; body: string; action: string; run: () => void }) => void;
  /** Shown, nothing on top: the keyboard comes here. */
  focused: boolean;
  /** Bumped when a flow is saved: the list is read again. */
  version: number;
  onSaved: () => void;
  /** A run of the flow started from here. */
  onRan: (run: string) => void;
};

/** The agent a new step gets: the first one with an account set up. */
const firstAgentOf = (c: Props["choices"]) => c.agents.find((a) => c.accounts.some((x) => x.agent === a.id))?.id ?? c.agents[0]?.id ?? "claude";

/** Saved to a file of the user's (the folder's or theirs), under the name it has now. */
const savedAs = (v: FlowView, name?: string) => (v.from === "folder" || v.from === "kaptn") && v.file === name;

type ListProps = Props & {
  flow: Flow;
  setFlow: (f: Flow) => void;
  viewNow: (more: Partial<FlowView>) => void;
  openFlow: (file?: string, from?: string) => void;
  setMenu: (m: Menu) => void;
};

/** The saved flows beside the editor, New flow, and each one's menu: edit, rename, delete (the
 *  user's own; a built-in one is copied by saving it). The flow open follows what's done to its file. */
function FactoryList({ view, flow, setFlow, viewNow, openFlow, setMenu, confirm, report, onSaved, version }: ListProps) {
  const [renaming, setRenaming] = useState<FlowRef>();
  const shown: FlowRef | undefined = view.file ? { name: view.file, from: view.from as FlowFile["from"] } : undefined;
  const open = (f: FlowRef) => same(shown, f);
  // The open one renamed: its name in the draft (as it is when the answer comes) and the saved copy.
  const renamed = useLatest((name: string) => {
    setFlow({ ...flow, name });
    viewNow({ file: name, saved: view.saved && JSON.stringify({ ...JSON.parse(view.saved), name }) });
  });
  const rename = (to: string | null) => {
    const f = renaming!;
    setRenaming(undefined);
    if (!to) return;
    const name = toId(to);
    client.request({ t: "flowrename", name: f.name, from: f.from, to: name, cwd: view.cwd }).then(() => {
      onSaved();
      if (open(f)) renamed(name);
    }, report);
  };
  // The flow open, deleted: what's drawn stays, as a new flow not saved yet.
  const remove = (f: FlowRef) =>
    client.request({ t: "flowdelete", name: f.name, from: f.from, cwd: view.cwd }).then(() => {
      onSaved();
      if (open(f)) viewNow({ file: undefined, from: undefined, saved: undefined });
    }, report);
  const menu = (f: FlowFile, at: { x: number; y: number }) =>
    setMenu({
      ...at,
      items: [
        { label: f.from === "builtin" ? "Open (save it to keep a copy)" : "Edit", run: () => openFlow(f.name, f.from) },
        ...(f.from === "builtin"
          ? []
          : [
              { label: "Rename", run: () => setRenaming(f) },
              { label: "Delete…", danger: true, run: () => confirm({ title: `Delete ${f.name}?`, body: `The flow's file is deleted${f.path ? ` (${f.path})` : ""}. Flow panes showing this flow can't run it any more.`, action: "Delete", run: () => remove(f) }) },
            ]),
      ],
    });
  return (
    <FlowList cwd={view.cwd} version={version} sel={shown} onSel={(f) => openFlow(f.name, f.from)} onMenu={menu} renaming={renaming} onRename={rename}>
      <button className="btn fe-new" onClick={() => openFlow()}>
        New flow
      </button>
    </FlowList>
  );
}

export function FlowFactory(props: Props) {
  const { view, choices, report } = props;
  const firstAgent = firstAgentOf(choices);
  const { flow, setFlow: setDraft, viewNow, replace, opened } = useDraft(view, props.onView, firstAgent);
  const { edit: setFlow, undo, redo } = useHistory(flow, setDraft, view);
  const problems = useProblems(flow, view.cwd);
  const { roles, saveRole } = useRoles(view.cwd, report);
  const [selected, setSelected] = useState<string | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const [loose, setLoose] = useState<Loose | null>(null);
  const [running, setRunning] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (props.focused && !root.current?.contains(document.activeElement)) root.current?.focus();
  }, [props.focused, !!flow]); // the editor shows once the flow is read
  if (!flow) return <div className="fe-loading">Loading the flow…</div>;
  const dirty = isDirty({ ...view, draft: flow });

  /** Saved there; over another flow of that name only once the user says to replace it (the one
   *  open, saved where it's from, replaces itself). */
  const save = (toFolder: boolean, replace = view.file === flow.name && view.from === (toFolder ? "folder" : "kaptn")) => {
    if (!flow.name) return report(new Error("Name the flow first (top left)."));
    client.request({ t: "flowsave", name: flow.name, to_folder: toFolder, replace, flow, cwd: view.cwd }).then(
      (r) => {
        viewNow({ file: flow.name, from: toFolder ? "folder" : "kaptn", saved: JSON.stringify(flow) });
        setShowProblems(r.problems.length > 0);
        props.onSaved();
      },
      (e: Error) =>
        e.message.startsWith("there's a flow called")
          ? props.confirm({ title: `Replace the flow ${flow.name}?`, body: `There's a flow called ${flow.name} there already. Saving replaces it with this one.`, action: "Replace", run: () => save(toFolder, true) })
          : report(e),
    );
  };
  // Another flow here: this one's unsaved changes go, so the user is asked first.
  const openFlow = (file?: string, from?: string) => {
    if (file && sameFile(view, { ...view, file, from })) return;
    const go = () => (setSelected(null), clearHistory(), replace({ kind: "flow", cwd: view.cwd, file, from }));
    if (!dirty) return go();
    props.confirm({ title: "Open another flow?", body: "This flow has unsaved changes. Opening another loses them.", action: "Open", run: go });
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
  const onSave = (e: React.MouseEvent) => (savedAs(view, flow.name) ? save(view.from === "folder") : saveMenu(e));
  const toolbar = { flow, setFlow, problems, dirty, view, showProblems, setShowProblems, onSave, onRun: () => setRunning(true), onAdd: add, onAddLink: addLink };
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
    <div ref={root} className="flow-editor factory" tabIndex={-1} onKeyDown={onKeyDown} onMouseDown={onMouseDown}>
      <FactoryList {...props} flow={flow} setFlow={setFlow} viewNow={viewNow} openFlow={openFlow} setMenu={setMenu} />
      <div className="fe-work">
        <Toolbar {...toolbar} />
        <div className="fe-main">
          <FlowCanvas
            flow={flow}
            opened={opened}
            edit={setFlow}
            selected={selected}
            setSelected={setSelected}
            loose={loose}
            setLoose={setLoose}
            agents={choices.agents}
            agent={firstAgent}
            onMenu={setMenu}
            onRefused={(why) => report(new Error(`Can't link that: ${why}.`))}
          />
          <aside className="fe-inspector" aria-label={node ? `Step ${node.id}` : "The flow"}>
            {node ? (
              <NodeInspector key={node.id} flow={flow} n={node} onFlow={setFlow} onRename={setSelected} choices={{ ...choices, roles, saveRole }} />
            ) : (
              <FlowInspector flow={flow} onFlow={setFlow} folder={view.cwd} onFolder={changeFolder} />
            )}
          </aside>
        </div>
      </div>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {running && <RunDialog flow={flow} view={view} onStarted={props.onRan} onClose={() => setRunning(false)} report={report} />}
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
  onSave: (e: React.MouseEvent) => void;
  onRun: () => void;
  onAdd: (k: Kind) => void;
  onAddLink: (e: React.MouseEvent) => void;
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

const ONE_EXIT = "A flow has one Exit, and this one has it.";

/** New steps, linked to nothing yet, and a new link (loose, its ends to drag onto steps). */
function AddStep({ flow, onAdd, onAddLink }: { flow: Flow; onAdd: (k: Kind) => void; onAddLink: (e: React.MouseEvent) => void }) {
  const hasExit = nodes(flow).some((x) => kindOf(x) === "exit");
  return (
    <span className="fe-add" role="group" aria-label="Add a step or a link">
      {ADD.map(([k, label]) => {
        // Left focusable, so the keyboard hears why it does nothing.
        const why = k === "exit" && hasExit ? ONE_EXIT : undefined;
        return (
          <button key={k} onClick={() => !why && onAdd(k)} aria-disabled={!!why} aria-description={why} title={why ?? `Adds ${KIND_NAME[k]}, linked to nothing yet`}>
            {label}
          </button>
        );
      })}
      <button onClick={onAddLink} aria-haspopup="menu" title="Add a link. Pick the kind, then drag the link's ends onto steps.">
        + Link <ChevronDown size={12} aria-hidden />
      </button>
    </span>
  );
}

function Toolbar({ flow, setFlow, problems, dirty, view, showProblems, setShowProblems, onSave, onRun, onAdd, onAddLink }: ToolbarProps) {
  // A run takes the flow as saved.
  const cantRun = dirty || !view.file ? "Save the flow first. A run uses the saved version." : undefined;
  return (
    <div className="fe-toolbar-wrap">
      <div className="fe-toolbar">
        <input className="fe-name" value={flow.name ?? ""} onChange={(e) => setFlow({ ...flow, name: toId(e.target.value) })} placeholder="name-it" aria-label="Flow name" />
        {/* Unsaved changes: a dot on Save, a state apart from the checker's problems. */}
        <button className="btn fe-save" onClick={onSave} title={dirty ? "Unsaved changes" : "Saved"}>
          {dirty && <span className="fe-dirty" aria-hidden />}
          {savedAs(view, flow.name) ? "Save" : "Save…"}
          {dirty && <span className="sr-only">, unsaved changes</span>}
        </button>
        <button className="btn" disabled={!!cantRun} title={cantRun ?? "Run this flow"} onClick={onRun}>
          Run…
        </button>
        <AddStep flow={flow} onAdd={onAdd} onAddLink={onAddLink} />
        <span className="fe-spacer" />
        <Problems problems={problems} show={showProblems} setShow={setShowProblems} />
      </div>
    </div>
  );
}
