// The flow editor's side panel: the selected step's settings, or the flow's own when none is
// selected. Every choice comes from the daemon (agents, accounts, their models, roles); the checker
// says what's wrong with the result (FlowEditor shows its problems).
import { useEffect, useState } from "react";
import { client } from "./client";
import { ancestors, clean, kindOf, nodes, patch, rename, toId, type Access, type Flow, type FlowNode, type When } from "./flowModel";
import type { Account, Agent, ModelInfo, RoleDef } from "./protocol";
import { parseTokens, tokens } from "./util";

/** What a step can be set to. `saveRole`: a new role of the user's own, saved (the roles then). */
export type Choices = { agents: Agent[]; accounts: Account[]; roles: RoleDef[]; saveRole: (name: string, role: Omit<RoleDef, "name" | "from">, toFolder: boolean) => Promise<boolean> };

function Field({ label, help, children }: { label: string; help?: string; children: React.ReactNode }) {
  return (
    <label className="fi-field">
      <span className="fi-label">{label}</span>
      {children}
      {help && <span className="fi-help">{help}</span>}
    </label>
  );
}

/** A text input that commits on blur or Enter (renames, numbers), not on every key. */
function Commit({ value, onCommit, ...rest }: { value: string; onCommit: (v: string) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return <input {...rest} value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && onCommit(v)} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />;
}

function Select({ value, options, onChange, label }: { value: string; options: [string, string][]; onChange: (v: string) => void; label: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
      {options.map(([v, text]) => (
        <option key={v} value={v}>
          {text}
        </option>
      ))}
    </select>
  );
}

const opt = (v: string) => v || undefined;
const num = (v: string) => (v.trim() ? Number(v) : undefined);

/** How long it may take, and how many tokens it may use (a step's, or the whole run's). */
function MinutesField({ value, onChange, placeholder, label }: { value?: number; onChange: (v?: number) => void; placeholder: string; label: string }) {
  return (
    <Field label="Minutes">
      <Commit className="fi-short" value={value === undefined ? "" : String(value)} onCommit={(v) => onChange(num(v))} placeholder={placeholder} inputMode="numeric" aria-label={label} />
    </Field>
  );
}
function BudgetField({ value, onChange, label }: { value?: number; onChange: (v?: number) => void; label: string }) {
  return (
    <Field label="Token budget">
      <Commit className="fi-short" value={value === undefined ? "" : tokens(value)} onCommit={(v) => onChange(v.trim() ? parseTokens(v) || undefined : undefined)} placeholder="none" aria-label={label} />
    </Field>
  );
}

/** An agent's models for an account, from the agent's own list (cached per agent and account). */
const modelCache = new Map<string, Promise<{ models: ModelInfo[]; free: boolean }>>();
function useModels(agent?: string, account?: string) {
  const [m, setM] = useState<{ models: ModelInfo[]; free: boolean }>({ models: [], free: true });
  useEffect(() => {
    if (!agent) return;
    const key = `${agent}/${account ?? ""}`;
    if (!modelCache.has(key)) modelCache.set(key, client.request({ t: "models", agent, account }).then((r) => ({ models: r.models, free: r.free })));
    let live = true;
    modelCache.get(key)!.then((r) => live && setM(r), () => modelCache.delete(key));
    return () => {
      live = false;
    };
  }, [agent, account]);
  return m;
}

type Edit = (p: Partial<FlowNode>) => void;

/** Who does it: the agent and its account. */
function WhoFields({ n, edit, choices }: { n: FlowNode; edit: Edit; choices: Choices }) {
  const mine = choices.accounts.filter((a) => a.agent === n.agent);
  const own = mine.length === 1 ? `${mine[0].name} (its only one)` : "The agent's own login";
  return (
    <>
      <Field label="Agent">
        <Select label="Agent" value={n.agent ?? ""} options={choices.agents.map((a) => [a.id, a.name])} onChange={(agent) => edit({ agent, account: undefined, model: undefined, effort: undefined, pane: undefined })} />
      </Field>
      <Field label="Account">
        <Select label="Account" value={n.account ?? ""} options={[["", own], ...mine.map((a): [string, string] => [a.id, a.name])]} onChange={(a) => edit({ account: opt(a), model: undefined })} />
      </Field>
    </>
  );
}

const BUILTIN_ROLES: [string, string][] = [
  ["coder", "Coder: changes files"],
  ["reviewer", "Reviewer: approves or rejects"],
  ["planner", "Planner: writes a plan"],
];

/** A list to pick from, or (an agent that takes any name) a field with the list as suggestions. */
function ModelPicker({ n, edit, models, free }: { n: FlowNode; edit: Edit; models: ModelInfo[]; free: boolean }) {
  if (!free) return <Select label="Model" value={n.model ?? ""} options={[["", "The agent's default"], ...models.map((m): [string, string] => [m.id, m.id])]} onChange={(m) => edit({ model: opt(m), effort: undefined })} />;
  return (
    <>
      <Commit value={n.model ?? ""} onCommit={(m) => edit({ model: opt(m.trim()) })} list={`models-${n.id}`} placeholder="The agent's default" aria-label="Model" />
      <datalist id={`models-${n.id}`}>
        {models.map((m) => (
          <option key={m.id} value={m.id} />
        ))}
      </datalist>
    </>
  );
}

/** Its model, from the agent's own list (or any name, where the agent takes any), and its effort. */
function ModelFields({ n, edit }: { n: FlowNode; edit: Edit }) {
  const { models, free } = useModels(n.agent, n.account);
  const model = models.find((m) => m.id === n.model);
  // No model picked: the levels its models share (an agent with one list for all, like Claude).
  const efforts = model?.efforts ?? models[0]?.efforts ?? [];
  const def = model?.default_effort ? `Default (${model.default_effort})` : "Default";
  return (
    <>
      <Field label="Model" help={free ? "From its list, or any model name it takes." : "From its own list."}>
        <ModelPicker n={n} edit={edit} models={models} free={free} />
      </Field>
      {efforts.length > 0 && (
        <Field label="Effort">
          <Select label="Effort" value={n.effort ?? ""} options={[["", def], ...efforts.map((e): [string, string] => [e, e])]} onChange={(e) => edit({ effort: opt(e) })} />
        </Field>
      )}
    </>
  );
}

/** A role of the user's own, written here: a name, the result it gives, and its instructions. */
function NewRole({ onSave, onCancel }: { onSave: Choices["saveRole"]; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [shape, setShape] = useState<RoleDef["shape"]>("reviewer");
  const [instructions, setInstructions] = useState("");
  const [toFolder, setToFolder] = useState(true);
  const ok = !!name && !!instructions.trim();
  return (
    <div className="fi-new-role" role="group" aria-label="New role">
      <Field label="Its name">
        <input value={name} onChange={(e) => setName(toId(e.target.value))} placeholder="security-reviewer" aria-label="Role name" />
      </Field>
      <Field label="It gives">
        <Select label="It gives" value={shape} options={BUILTIN_ROLES} onChange={(s) => setShape(s as RoleDef["shape"])} />
      </Field>
      <Field label="Its instructions" help="What every step in this role is told, before its own task.">
        <textarea className="fi-task" rows={5} value={instructions} onChange={(e) => setInstructions(e.target.value)} aria-label="Role instructions" />
      </Field>
      <Field label="Saved">
        <Select label="Saved" value={toFolder ? "folder" : "mine"} options={[["folder", "In this folder (.kaptn/roles)"], ["mine", "In my roles (every folder)"]]} onChange={(v) => setToFolder(v === "folder")} />
      </Field>
      <span className="fi-row">
        <button className="btn" disabled={!ok} onClick={() => void onSave(name, { description: "", shape, instructions }, toFolder)}>
          Save role
        </button>
        <button onClick={onCancel}>Cancel</button>
      </span>
    </div>
  );
}

function AgentFields({ n, edit, choices, flow }: { n: FlowNode; edit: Edit; choices: Choices; flow: Flow }) {
  const [making, setMaking] = useState(false);
  const roles: [string, string][] = [...BUILTIN_ROLES, ...choices.roles.map((r): [string, string] => [r.name, `${r.name} (gives a ${r.shape}'s result)`]), ["", "New role…"]];
  const saveRole: Choices["saveRole"] = async (name, role, toFolder) => {
    const ok = await choices.saveRole(name, role, toFolder);
    if (ok) {
      setMaking(false);
      edit({ role: name });
    }
    return ok;
  };
  const earlier = nodes(flow).filter((o) => o.id !== n.id && kindOf(o) === "agent" && o.agent === n.agent && o.account === n.account && ancestors(flow, n.id).has(o.id));
  return (
    <>
      <WhoFields n={n} edit={edit} choices={choices} />
      <Field label="Role" help="A role's result decides what comes after it: a reviewer's verdict, or a coder's summary.">
        <Select label="Role" value={making ? "" : (n.role ?? "coder")} options={roles} onChange={(role) => (role ? edit({ role }) : setMaking(true))} />
      </Field>
      {making && <NewRole onSave={saveRole} onCancel={() => setMaking(false)} />}
      <ModelFields n={n} edit={edit} />
      <Field label="Access" help="Read-only is enforced by the agent's own sandbox or permission rules; it can still write its result.">
        <Select label="Access" value={n.access ?? ""} options={[["", "By its role (coders edit)"], ["read-only", "Read-only"], ["edit", "Can edit"]]} onChange={(a) => edit({ access: opt(a) as Access | undefined })} />
      </Field>
      <Field label="What it does" help="{input}: the run's task. {results}: what the steps before it reported. {round}: its round.">
        <textarea className="fi-task" value={n.task ?? ""} onChange={(e) => edit({ task: e.target.value })} rows={6} aria-label="What it does" />
      </Field>
      {earlier.length > 0 && (
        <Field label="Pane" help="Carrying on keeps that step's conversation.">
          <Select label="Pane" value={n.pane ?? ""} options={[["", "A new pane"], ...earlier.map((o): [string, string] => [o.id, `Carry on in ${o.id}'s`])]} onChange={(p) => edit({ pane: opt(p) })} />
        </Field>
      )}
    </>
  );
}

function KindFields({ n, edit, choices, flow }: { n: FlowNode; edit: Edit; choices: Choices; flow: Flow }) {
  switch (kindOf(n)) {
    case "agent":
      return <AgentFields n={n} edit={edit} choices={choices} flow={flow} />;
    case "check":
      return (
        <Field label="Command" help="kaptn runs it in the folder; it passes when it exits 0. {check} is the run's test command (a var).">
          <Commit value={n.run ?? ""} onCommit={(run) => edit({ run })} aria-label="Command" />
        </Field>
      );
    case "checkpoint":
      return (
        <Field label="Question" help="The run waits here for you to approve or reject, with a note for the next steps if you like.">
          <Commit value={n.ask ?? ""} onCommit={(ask) => edit({ ask })} aria-label="Question" />
        </Field>
      );
    case "exit":
      return (
        <Field label="What the flow delivers" help="Reached, kaptn writes the run's summary. Its rule: none of the steps before it rejected.">
          <Commit value={n.exit ?? ""} onCommit={(exit) => edit({ exit })} aria-label="What the flow delivers" />
        </Field>
      );
  }
}

function LoopFields({ n, edit, flow }: { n: FlowNode; edit: Edit; flow: Flow }) {
  const up = [...ancestors(flow, n.id)];
  if (!n.again?.length) return null;
  return (
    <Field label="Then again" help="Once it's done, these steps (and those between) run again, this many rounds at most. Draw a loop from its bottom handle.">
      <span className="fi-row">
        {n.again.map((a) => (
          <button key={a} className="fi-chip" title={`Stop looping back to ${a}`} onClick={() => edit({ again: n.again!.filter((x) => x !== a) })}>
            {a} ×
          </button>
        ))}
        <Commit className="fi-short" value={String(n.rounds ?? 2)} onCommit={(v) => edit({ rounds: num(v) })} aria-label="Rounds" inputMode="numeric" />
        <span className="fi-help">rounds</span>
      </span>
      {up.length === 0 && <span className="fi-help">It comes after nothing to go back to.</span>}
    </Field>
  );
}

/** How long it may take, and (an agent's) how many tokens it may use. */
function Limits({ n, edit }: { n: FlowNode; edit: Edit }) {
  if (kindOf(n) === "exit") return null;
  return (
    <span className="fi-row">
      <MinutesField value={n.minutes} onChange={(minutes) => edit({ minutes })} placeholder="30" label="Minutes" />
      {kindOf(n) === "agent" && <BudgetField value={n.budget} onChange={(budget) => edit({ budget })} label="Token budget" />}
    </span>
  );
}

const TITLE: Record<ReturnType<typeof kindOf>, string> = { agent: "Agent step", check: "Check", checkpoint: "Human in the loop", exit: "Exit" };

/** The selected step's settings. `onRename`: it's called that now (it stays selected). */
export function NodeInspector({ flow, n, onFlow, onRename, choices }: { flow: Flow; n: FlowNode; onFlow: (f: Flow) => void; onRename: (id: string) => void; choices: Choices }) {
  const edit: Edit = (p) => onFlow(patch(flow, n.id, p));
  const renameTo = (id: string) => {
    const f = rename(flow, n.id, id);
    if (f === flow) return;
    onFlow(f);
    onRename(id);
  };
  const conditional = (n.after?.length ?? 0) > 0 && kindOf(n) !== "exit";
  return (
    <div className="fi">
      <div className="fi-title">{TITLE[kindOf(n)]}</div>
      <Field label="Name" help="Letters, digits, - and _.">
        <Commit value={n.id} onCommit={(id) => renameTo(id.trim())} aria-label="Name" />
      </Field>
      <KindFields n={n} edit={edit} choices={choices} flow={flow} />
      {conditional && (
        <Field label="Runs">
          <Select label="Runs" value={n.when ?? ""} options={[["", "Always, after the steps before it"], ["rejected", "Only if one before it rejected"], ["approved", "Only if none before it rejected"]]} onChange={(w) => edit({ when: opt(w) as When | undefined })} />
        </Field>
      )}
      <LoopFields n={n} edit={edit} flow={flow} />
      <Limits n={n} edit={edit} />
    </div>
  );
}

function Vars({ flow, onFlow }: { flow: Flow; onFlow: (f: Flow) => void }) {
  const vars = flow.vars ?? {};
  const set = (next: Record<string, string>) => onFlow({ ...flow, vars: next });
  const [name, setName] = useState("");
  return (
    <Field label="Values" help="{name} in a step's task or command; a run can set each. A check whose command is empty is skipped.">
      {Object.entries(vars).map(([k, v]) => (
        <span className="fi-row" key={k}>
          <code>{`{${k}}`}</code>
          <Commit value={v} onCommit={(nv) => set({ ...vars, [k]: nv })} aria-label={`Default for ${k}`} placeholder="empty" />
          <button className="fi-chip" title={`Remove ${k}`} onClick={() => set(Object.fromEntries(Object.entries(vars).filter(([x]) => x !== k)))}>
            ×
          </button>
        </span>
      ))}
      <span className="fi-row">
        <input value={name} onChange={(e) => setName(toId(e.target.value))} placeholder="new value's name" aria-label="New value's name" />
        <button className="btn" disabled={!name || name in vars} onClick={() => (set({ ...vars, [name]: "" }), setName(""))}>
          Add
        </button>
      </span>
    </Field>
  );
}

/** The flow's own settings: shown when no step is selected. `folder`: where it works and saves. */
export function FlowInspector({ flow, onFlow, folder, onFolder }: { flow: Flow; onFlow: (f: Flow) => void; folder: string; onFolder: () => void }) {
  const put = (p: Partial<Flow>) => onFlow(clean({ ...flow, ...p }));
  return (
    <div className="fi">
      <div className="fi-title">Flow</div>
      <div className="fi-field">
        <span className="fi-label">Folder</span>
        <span className="fi-row">
          <span className="fe-folder" title={folder || "your home folder"}>
            {folder || "your home folder"}
          </span>
          <button className="link" onClick={onFolder}>
            Change…
          </button>
        </span>
        <span className="fi-help">Where its steps work, and where "this folder" saves it (.kaptn/flows).</span>
      </div>
      <Field label="Description">
        <Commit value={flow.description ?? ""} onCommit={(d) => put({ description: d })} aria-label="Description" />
      </Field>
      <Field label="Entry" help="Its input: the task you type when you run it, or a file's text (a spec) with what you type added.">
        <Commit value={flow.input_file ?? ""} onCommit={(f) => put({ input_file: opt(f.trim()) })} placeholder="the task you type (or a file, e.g. docs/spec.md)" aria-label="Input file" />
      </Field>
      <span className="fi-row">
        <MinutesField value={flow.minutes} onChange={(minutes) => put({ minutes })} placeholder="120" label="Run minutes" />
        <BudgetField value={flow.budget} onChange={(budget) => put({ budget })} label="Run token budget" />
      </span>
      <Vars flow={flow} onFlow={onFlow} />
      <p className="fi-help">Select a step to set it up. Drag from a step's right edge to the next step; from its bottom edge back to an earlier one, for a loop.</p>
    </div>
  );
}
