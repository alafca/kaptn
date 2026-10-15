// "coding agent settings": VS Code-style editor. Accounts (grouped by agent) on the left,
// that account's settings on the right. Each change is written to the agent's own file at once.
import { useEffect, useState } from "react";
import { client } from "./client";
import { AGENT_SETTINGS, type Field } from "./settingsCatalog";
import type { Account, Agent } from "./Settings";

type ConfigFile = { id: string; path: string; values: Record<string, unknown>; editable: boolean; error?: string };

const get = (obj: unknown, key: string) => key.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);

export function AgentSettings({ agents, accounts }: { agents: Agent[]; accounts: Account[] }) {
  const [sel, setSel] = useState(accounts[0]?.id);
  const [files, setFiles] = useState<ConfigFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const account = accounts.find((a) => a.id === sel);

  useEffect(() => {
    if (!sel) return;
    setFiles(null);
    client.request({ t: "config", account: sel }).then((m) => (m.t === "config" ? setFiles(m.files) : setError(m.error)));
  }, [sel]);

  const save = async (field: Field, value: unknown) => {
    setError(null);
    const m = await client.request({ t: "setconfig", account: sel, file: field.file, key: field.key, value: value ?? null });
    if (m.t === "config") setFiles(m.files);
    else setError(m.error);
  };

  if (!accounts.length) return <div className="settings-help">// add an account in "coding agent accounts" first.</div>;
  const spec = account && AGENT_SETTINGS[account.agent];
  const q = filter.toLowerCase();

  return (
    <div className="vs">
      <nav className="vs-nav">
        {agents
          .filter((a) => accounts.some((x) => x.agent === a.id))
          .map((a) => (
            <div key={a.id}>
              <div className="vs-agent">{a.name}</div>
              {accounts
                .filter((x) => x.agent === a.id)
                .map((x) => (
                  <button key={x.id} className={"vs-account" + (x.id === sel ? " on" : "")} onClick={() => setSel(x.id)}>
                    {x.name}
                  </button>
                ))}
            </div>
          ))}
      </nav>
      <section className="vs-body">
        {account && spec && (
          <>
            <div className="vs-head">
              <input className="vs-filter" placeholder="search settings" value={filter} onChange={(e) => setFilter(e.target.value)} />
              {files?.map((file) => (
                <div key={file.id} className="vs-file">
                  <span title={file.path}>{file.path}</span>
                  <button className="link" onClick={() => client.request({ t: "openconfig", account: sel, file: file.id }).then((m) => m.t === "error" && setError(m.error))}>
                    open file
                  </button>
                  {!file.editable && <span className="vs-warn">has comments: read-only here</span>}
                </div>
              ))}
              {error && <div className="vs-warn">{error}</div>}
            </div>
            {!files ? (
              <div className="settings-help">// loading…</div>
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

/** One setting: name and help on the left, its control on the right. Unset = the agent's default. */
function Row({ field, value, disabled, onSave }: { field: Field; value: unknown; disabled: boolean; onSave: (v: unknown) => void }) {
  const set = value !== undefined;
  let control;
  if (field.type === "bool") {
    control = (
      <select disabled={disabled} value={set ? String(value) : ""} onChange={(e) => onSave(e.target.value === "" ? null : e.target.value === "true")}>
        <option value="">default</option>
        <option value="true">on</option>
        <option value="false">off</option>
      </select>
    );
  } else if (field.type === "enum") {
    const opts = set && !field.options!.includes(String(value)) ? [...field.options!, String(value)] : field.options!;
    control = (
      <select disabled={disabled} value={set ? String(value) : ""} onChange={(e) => onSave(e.target.value || null)}>
        <option value="">default</option>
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
      <input
        key={String(value)} // refresh when the file changes
        disabled={disabled}
        type={field.type === "number" ? "number" : "text"}
        defaultValue={set ? String(value) : ""}
        placeholder="default"
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && commit(e.currentTarget.value)}
      />
    );
  }
  return (
    <div className={"vs-row" + (set ? " set" : "")}>
      <div className="vs-text">
        <div className="vs-key">{field.label}</div>
        <div className="vs-help">{field.help}</div>
      </div>
      <div className="vs-control">{control}</div>
    </div>
  );
}
