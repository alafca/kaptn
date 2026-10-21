// "Agent options": VS Code-style editor. Accounts (grouped by agent) on the left,
// that account's settings on the right. Each change is written to the agent's own file at once.
import { useEffect, useId, useState } from "react";
import { client } from "./client";
import { AGENT_SETTINGS, type Field } from "./settingsCatalog";
import type { Account, Agent, ConfigFile } from "./protocol";
import { AccountNav, Commit, EmptyAccounts } from "./widgets";
import { shortPath } from "./format";

const get = (obj: unknown, key: string) => key.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);

/** `onSetUp`: go to agent accounts (shown when there are none yet). */
export function AgentSettings({ agents, accounts, onSetUp }: { agents: Agent[]; accounts: Account[]; onSetUp: () => void }) {
  const [sel, setSel] = useState(accounts[0]?.id);
  const [files, setFiles] = useState<ConfigFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const account = accounts.find((a) => a.id === sel);

  useEffect(() => {
    if (!sel) return;
    setFiles(null);
    client.request({ t: "config", account: sel }).then((m) => setFiles(m.files), (e) => setError(e.message));
  }, [sel]);

  const save = async (field: Field, value: unknown) => {
    setError(null);
    try {
      const m = await client.request({ t: "setconfig", account: sel, file: field.file, key: field.key, value: value ?? null });
      setFiles(m.files);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!accounts.length) return <EmptyAccounts what="Each agent's own settings show here, per account." onSetUp={onSetUp} />;
  const spec = account && AGENT_SETTINGS[account.agent];
  const q = filter.toLowerCase();

  return (
    <div className="vs">
      <nav className="vs-nav">
        <AccountNav agents={agents} accounts={accounts} sel={sel} onSel={setSel} />
      </nav>
      <section className="vs-body">
        {!spec && <NoOptions agents={agents} account={account} />}
        {account && spec && (
          <>
            <div className="vs-head">
              <input className="vs-filter" aria-label="Search settings" placeholder="Search settings…" value={filter} onChange={(e) => setFilter(e.target.value)} />
              {files?.map((file) => (
                <div key={file.id} className="vs-file">
                  <span title={file.path}>{shortPath(file.path, 60)}</span>
                  <button className="link" onClick={() => client.request({ t: "openconfig", account: sel, file: file.id }).catch((e) => setError(e.message))}>
                    Open file
                  </button>
                  {!file.editable && <span className="vs-warn">The file has comments, so it's read-only here.</span>}
                </div>
              ))}
              {error && <div className="vs-warn">{error}</div>}
            </div>
            {!files ? (
              <p className="settings-help">Loading…</p>
            ) : (
              spec.groups.map(([group, fields]) => {
                const shown = fields.filter((fd) => !q || (fd.key + " " + fd.help).toLowerCase().includes(q));
                if (!shown.length) return null;
                return (
                  <div key={group} className="vs-group">
                    <div className="vs-group-name">{group}</div>
                    {shown.map((fd) => {
                      const file = files.find((x) => x.id === fd.file);
                      return <Row key={fd.file + fd.key} field={fd} value={get(file?.values, fd.key)} disabled={!file?.editable} onSave={(v) => save(fd, v)} />;
                    })}
                  </div>
                );
              })
            )}
          </>
        )}
      </section>
    </div>
  );
}

/** What the right side is for, while it has nothing to show: no account picked, or an agent kaptn
 *  lists no options of. */
function NoOptions({ agents, account }: { agents: Agent[]; account?: Account }) {
  const name = account && (agents.find((a) => a.id === account.agent)?.name ?? account.agent);
  return <p className="settings-help">{name ? `kaptn lists no options for ${name} yet. Change them in ${name}'s own files.` : "Pick an account to see the agent's options. Changes are written to the agent's own files."}</p>;
}

/** One setting: name and help on the left, its control on the right. Unset = the agent's default. */
function Row({ field, value, disabled, onSave }: { field: Field; value: unknown; disabled: boolean; onSave: (v: unknown) => void }) {
  const set = value !== undefined;
  // The control is named by the row's key and described by its help text.
  const id = useId();
  const named = { "aria-labelledby": id + "key", "aria-describedby": id + "help" };
  let control;
  if (field.type === "bool") {
    control = (
      <select {...named} disabled={disabled} value={set ? String(value) : ""} onChange={(e) => onSave(e.target.value === "" ? null : e.target.value === "true")}>
        <option value="">Default</option>
        <option value="true">On</option>
        <option value="false">Off</option>
      </select>
    );
  } else if (field.type === "enum") {
    const opts = set && !field.options!.includes(String(value)) ? [...field.options!, String(value)] : field.options!;
    control = (
      <select {...named} disabled={disabled} value={set ? String(value) : ""} onChange={(e) => onSave(e.target.value || null)}>
        <option value="">Default</option>
        {opts.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  } else {
    const commit = (v: string) => {
      const t = v.trim();
      if (t === (set ? String(value) : "")) return;
      onSave(t === "" ? null : field.type === "number" ? Number(t) : t);
    };
    control = (
      <Commit {...named} disabled={disabled} type={field.type === "number" ? "number" : "text"} value={set ? String(value) : ""} placeholder="Default" onCommit={commit} />
    );
  }
  return (
    <div className={"vs-row" + (set ? " set" : "")}>
      <div className="vs-text">
        <div className="vs-key" id={id + "key"}>
          {field.label}
        </div>
        <div className="vs-help" id={id + "help"}>
          {field.help}
        </div>
      </div>
      <div className="vs-control">{control}</div>
    </div>
  );
}
