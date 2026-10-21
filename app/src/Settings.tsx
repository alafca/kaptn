import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { client } from "./client";
import { THEMES } from "./themes";
import { AgentSettings } from "./AgentSettings";
import { Terminal } from "./Panes";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { Commit, Keys, Sheet, type Item } from "./widgets";
import type { Account, Agent, KaptnSettings } from "./protocol";


const SECTIONS = ["general", "theme", "accounts", "agent-settings", "shortcuts"] as const;
export type Section = (typeof SECTIONS)[number];
const SECTION_NAME: Record<Section, string> = {
  general: "General",
  theme: "Theme",
  accounts: "Agent accounts",
  "agent-settings": "Agent settings",
  shortcuts: "Keyboard shortcuts",
};

/** kaptn's own themes, then the Game Boy Color's palettes. */
const THEME_GROUPS: [string, typeof THEMES][] = [
  ["kaptn", THEMES.filter((t) => !t.id.startsWith("gbc-"))],
  ["Game Boy Color palettes", THEMES.filter((t) => t.id.startsWith("gbc-"))],
];

/** A running sign-in: the account being logged in and its terminal pane. */
type Login = { account: Account; agentName: string; pane?: number; failed?: boolean };

/** Settings pop-up, laid out like herdr's: section tabs on top, the section below, esc to close. */
export function Settings(props: {
  section?: Section;
  theme: string;
  setTheme: (id: string) => void;
  agents: Agent[];
  accounts: Account[];
  commands: Item[];
  /** kaptn's settings, as the daemon last sent them (null until it has). */
  settings: KaptnSettings | null;
  /** Registers an account; resolves to it, or null on error (already reported). */
  addAccount: (agent: string, name: string, existing: boolean) => Promise<Account | null>;
  removeAccount: (id: string) => void;
  /** Starts the agent's sign-in for an account; resolves to the pane id. */
  startLogin: (account: Account) => Promise<number | null>;
  /** Calls back once with whether the pane's process exited successfully. */
  onPaneExit: (id: number, cb: (ok: boolean) => void) => void;
  onClose: () => void;
}) {
  const [section, setSection] = useState<Section>(props.section ?? "general");
  const [login, setLogin] = useState<Login | null>(null);
  const loginRef = useRef(login);
  loginRef.current = login;

  const close = () => {
    // Leaving mid-login cancels it; the account stays listed so it can be retried or removed.
    endLogin();
    props.onClose();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Escape closes from anywhere but a field that uses it itself (data-own-escape); arrows stay
      // with text fields and dropdowns. The sign-in terminal's textarea gets no arrows either.
      const t = e.target as HTMLElement;
      const editing = t.matches?.("textarea, select, input:not([type=checkbox], [type=radio])");
      if (e.key === "Escape" ? t.closest?.("[data-own-escape]") : editing) return;
      if (e.key === "Escape") {
        if (loginRef.current) endLogin();
        else close();
      }
      else if (!loginRef.current && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        const i = SECTIONS.indexOf(section) + (e.key === "ArrowRight" ? 1 : -1);
        setSection(SECTIONS[(i + SECTIONS.length) % SECTIONS.length]);
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [section]);

  const beginLogin = async (account: Account, agentName: string) => {
    if (loginRef.current && !loginRef.current.failed) return; // one at a time (a double click)
    setLogin((loginRef.current = { account, agentName }));
    const pane = await props.startLogin(account);
    if (pane === null) return setLogin({ account, agentName, failed: true });
    // Cancelled while it started: it ends here.
    if (loginRef.current?.account.id !== account.id) return client.send({ t: "kill", id: pane });
    setLogin({ account, agentName, pane });
    // What this sign-in's pane ending means, for this sign-in only (another may have begun since).
    props.onPaneExit(pane, (ok) => {
      client.drop(pane);
      setLogin((l) => (l?.pane !== pane ? l : ok ? null : { ...l, failed: true }));
    });
  };
  const endLogin = () => {
    const l = loginRef.current;
    if (l?.pane !== undefined && !l.failed) client.send({ t: "kill", id: l.pane });
    setLogin(null);
  };

  const run = (i: Item) => {
    props.onClose();
    i.run();
  };

  return (
    <Sheet
      title="Settings"
      onClose={() => (login ? endLogin() : close())}
      note={login ? "Follow the sign-in below. This closes by itself once you're logged in." : "← → switch sections"}
      closeText={login ? "Cancel" : "Close"}
    >
        <div className="settings-tabs" role="tablist" aria-label="Settings sections">
          {SECTIONS.map((s) => (
            <button key={s} role="tab" aria-selected={s === section} className={s === section ? "active" : ""} disabled={!!login} onClick={() => setSection(s)}>
              {SECTION_NAME[s]}
            </button>
          ))}
        </div>

        <div className="settings-body" role="tabpanel" aria-label={SECTION_NAME[section]}>
          {login ? (
            <LoginView login={login} onRetry={() => beginLogin(login.account, login.agentName)} onDone={endLogin} />
          ) : (
            <>
              {section === "general" && <General settings={props.settings} agents={props.agents} accounts={props.accounts} />}

              {section === "theme" && (
                <>
                  <p className="settings-help">Colors for the window and the terminals.</p>
                  <div role="radiogroup" aria-label="Theme">
                    {THEME_GROUPS.map(([group, themes]) => (
                      <div key={group}>
                        <h3 className="settings-group">{group}</h3>
                        <div className="themes">
                          {themes.map((t) => (
                            <button key={t.id} role="radio" aria-checked={t.id === props.theme} className={"choice" + (t.id === props.theme ? " on" : "")} onClick={() => props.setTheme(t.id)}>
                              <span className="radio" aria-hidden>
                                {t.id === props.theme ? "●" : "○"}
                              </span>
                              <span className="swatch">
                                {t.swatch.map((c, i) => (
                                  <i key={i} style={{ background: c }} />
                                ))}
                              </span>
                              <span className="label">{t.label}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {section === "accounts" && (
                <Accounts agents={props.agents} accounts={props.accounts} addAccount={props.addAccount} removeAccount={props.removeAccount} onLogin={beginLogin} />
              )}

              {section === "agent-settings" && <AgentSettings agents={props.agents} accounts={props.accounts} onSetUp={() => setSection("accounts")} />}

              {section === "shortcuts" && (
                <ul className="settings-commands">
                  {props.commands.map((c) => (
                    <li key={c.label}>
                      <button onClick={() => run(c)}>
                        <span className="label">{c.label}</span>
                        {c.keys && <Keys k={c.keys} />}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>

    </Sheet>
  );
}

const accountsIn = (n: number) => (n ? `${n} account${n > 1 ? "s" : ""}` : "Not set up");

/** Agent accounts, laid out like agent settings: the agents on the left, the chosen one's accounts
 *  on the right. An agent appears in the new-pane picker once it has an account. */
function Accounts(props: {
  agents: Agent[];
  accounts: Account[];
  addAccount: (agent: string, name: string, existing: boolean) => Promise<Account | null>;
  removeAccount: (id: string) => void;
  onLogin: (account: Account, agentName: string) => void;
}) {
  const [sel, setSel] = useState(props.agents[0]?.id);
  const [adding, setAdding] = useState(false); // the "add account" field is open
  const [confirm, setConfirm] = useState<string | null>(null); // account awaiting "remove?" confirmation
  const agent = props.agents.find((a) => a.id === sel);
  const mine = props.accounts.filter((x) => x.agent === sel);
  const count = (id: string) => props.accounts.filter((x) => x.agent === id).length;
  const add = async (name: string) => {
    setAdding(false);
    const acct = await props.addAccount(agent!.id, name, false);
    if (acct) props.onLogin(acct, agent!.name);
  };
  return (
    <div className="vs">
      <nav className="vs-nav">
        {props.agents.map((a) => (
          <button key={a.id} className={"vs-account" + (a.id === sel ? " on" : "")} onClick={() => (setSel(a.id), setAdding(false), setConfirm(null))}>
            {a.name}
            <span className="vs-hint">{accountsIn(count(a.id))}</span>
          </button>
        ))}
      </nav>
      {agent && (
        <section className="vs-body">
          <div className="vs-group-name">{agent.name}</div>
          {!mine.length && <p className="settings-help">No account yet: use your existing login, or add one kaptn keeps in its own folder.</p>}
          {mine.map((x) => (
            <div key={x.id} className="account-card">
              <div className="account-text">
                <div className="vs-key">{x.name}</div>
                <div className="account-dir" title={x.dir ?? ""}>
                  {x.existing ? "Your existing login" : x.dir}
                </div>
              </div>
              {!x.existing && (
                <button className="btn" onClick={() => props.onLogin(x, agent.name)}>
                  Log in again
                </button>
              )}
              {confirm === x.id ? (
                <button className="btn danger" title={x.existing ? "Your login is untouched" : "Its login stays on disk"} onClick={() => (setConfirm(null), props.removeAccount(x.id))}>
                  Remove?
                </button>
              ) : (
                <button className="btn" onClick={() => setConfirm(x.id)}>
                  Remove
                </button>
              )}
            </div>
          ))}
          <div className="account-actions">
            {!mine.some((x) => x.existing) && (
              <button className="btn" onClick={() => props.addAccount(agent.id, "my login", true)}>
                + Use my existing login
              </button>
            )}
            {adding ? (
              <input
                className="account-input"
                aria-label="Name for the new account"
                data-own-escape
                autoFocus
                placeholder="e.g. work · Enter to sign in, Esc to cancel"
                onKeyDown={(e) => {
                  if (e.key === "Escape") setAdding(false);
                  const name = e.currentTarget.value.trim();
                  if (e.key === "Enter" && name) add(name);
                }}
                onBlur={() => setAdding(false)}
              />
            ) : (
              <button className="btn" onClick={() => setAdding(true)}>
                {mine.length ? "+ Add another account" : "+ Add an account"}
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

/** The agent's own sign-in command, running in a small terminal inside the settings pop-up. */
function LoginView({ login, onRetry, onDone }: { login: Login; onRetry: () => void; onDone: () => void }) {
  useEffect(() => {
    if (login.pane !== undefined && !login.failed) client.focus(login.pane); // after the terminal's own effect
  }, [login.pane, login.failed]);
  return (
    <div className="login">
      <p className="settings-help">
        Signing in to {login.agentName} · {login.account.name}
      </p>
      {login.failed ? (
        <div className="login-failed">
          The sign-in didn't finish.{" "}
          <button className="link" onClick={onRetry}>
            Try again
          </button>{" "}
          ·{" "}
          <button className="link" onClick={onDone}>
            Back
          </button>
        </div>
      ) : (
        login.pane !== undefined && <Terminal id={login.pane} className="login-term" />
      )}
    </div>
  );
}

/** kaptn's on/off settings: key, title, one line of help. */
const SWITCHES: [string, string, string][] = [
  ["auto_continue", "Continue after a usage limit resets", "Types “continue” into the stopped pane. Claude Code already does this by default."],
  ["resume_last", "Resume the folder's last conversation", "New agent panes pick up their newest conversation in that folder."],
  ["kaptn_skill", "Agents can call other agents", "They can open other agents beside them and hand them work."],
  ["flow_close_old_panes", "Close a flow step's old pane", "When a step runs again, its previous pane closes."],
  ["confirm_close", "Ask before closing an agent", "Closing its pane, tab or workspace asks first."],
  ["notifications", "Desktop notifications", "When an agent needs you or finishes."],
  ["sound", "Sound", "A short chime when an agent needs you or finishes."],
  ["screen_reader", "Screen reader support", "Terminals keep their text where screen readers find it."],
];

/** kaptn's own settings; the daemon keeps them, so they apply with the window closed too. Starting
 *  with the system is the OS's to keep. */
function General({ settings, agents, accounts }: { settings: KaptnSettings | null; agents: Agent[]; accounts: Account[] }) {
  const [error, setError] = useState<string | null>(null);
  // The daemon tells every window of a change, this one too: `settings` comes back with it.
  const set = (key: string, value: unknown) => client.request({ t: "setsetting", key, value }).then(() => setError(null), (e) => setError(e.message));
  if (!settings) return <p className="settings-help">Loading…</p>;
  const values = settings as Record<string, unknown>;
  const field = (key: string, title: string, help: string, type: "text" | "number", placeholder?: string) => (
    <div className="setting">
      <span>
        <b>{title}</b>
        <span className="vs-help">{help}</span>
      </span>
      <Commit aria-label={title} type={type} value={String(values[key])} placeholder={placeholder} onCommit={(v) => set(key, type === "number" ? Number(v) : v)} />
    </div>
  );
  return (
    <>
      {SWITCHES.map(([key, title, help]) => (
        <label key={key} className="check">
          <input type="checkbox" checked={!!values[key]} onChange={(e) => set(key, e.target.checked)} />
          <span>
            <b>{title}</b>
            <span className="vs-help">{help}</span>
          </span>
        </label>
      ))}
      <StartWithSystem />
      <div className="settings-group">Captain</div>
      <div className="setting">
        <span>
          <b>Agent and account</b>
          <span className="vs-help">Who the Captain on Home is. Its messages use this account's usage.</span>
        </span>
        <select
          aria-label="Captain's account"
          value={`${settings.captain_agent}/${settings.captain_account}`}
          onChange={(e) => {
            const [agent, account] = e.target.value.split("/");
            void set("captain_agent", agent).then(() => set("captain_account", account));
          }}
        >
          {agents.map((g) => (
            <optgroup key={g.id} label={g.name}>
              <option value={`${g.id}/`}>{g.name}: its only or usual account</option>
              {accounts
                .filter((a) => a.agent === g.id)
                .map((a) => (
                  <option key={a.id} value={`${g.id}/${a.id}`}>
                    {g.name} · {a.name}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      </div>
      {field("captain_model", "Model", "The Captain's model: sonnet is enough for running kaptn, and cheaper. Empty: the agent's default.", "text", "sonnet")}
      <div className="settings-group">Usage limits</div>
      <Switching settings={settings} agents={agents} accounts={accounts} set={set} />
      <div className="settings-group">Terminals</div>
      {field("font_family", "Font", "Any font installed on this computer.", "text", "Cascadia Mono")}
      {field("font_size", "Font size", "6 to 40.", "number")}
      {field("scrollback", "Scrollback", "Lines kept above the screen, up to 100,000.", "number")}
      {error && <div className="vs-warn">{error}</div>}
    </>
  );
}

/** What happens when an agent's account runs out of usage: offer another account, or switch by
 *  itself among the ones ticked, in their order (switch.rs). */
function Switching({ settings, agents, accounts, set }: { settings: KaptnSettings; agents: Agent[]; accounts: Account[]; set: (key: string, value: unknown) => void }) {
  const list = settings.switch_accounts.filter((id) => accounts.some((a) => a.id === id));
  const shown = [...list.map((id) => accounts.find((a) => a.id === id)!), ...accounts.filter((a) => !list.includes(a.id))];
  const name = (a: Account) => `${agents.find((g) => g.id === a.agent)?.name ?? a.agent} · ${a.name}`;
  const move = (i: number, by: number) => {
    const l = [...list];
    [l[i], l[i + by]] = [l[i + by], l[i]];
    set("switch_accounts", l);
  };
  const check = (key: keyof KaptnSettings, title: string, help: string) => (
    <label className="check">
      <input type="checkbox" checked={!!settings[key]} onChange={(e) => set(key, e.target.checked)} />
      <span>
        <b>{title}</b>
        <span className="vs-help">{help}</span>
      </span>
    </label>
  );
  return (
    <>
      {check("switch_ask", "Offer another account", "When an agent stops on a usage limit, its pane offers to go on in another of the agent's accounts that has usage left.")}
      {check("switch_auto", "Switch accounts automatically", "When an agent stops on a usage limit, its conversation goes on in the next of the accounts ticked below that has usage left, in the same pane.")}
      {settings.switch_auto && (
        <>
          <div className="switch-list" role="group" aria-label="Accounts to switch between, best first">
            {!accounts.length && <p className="settings-help">No accounts yet: add them under Agent accounts.</p>}
            {shown.map((a) => {
              const i = list.indexOf(a.id);
              return (
                <div key={a.id} className="switch-row">
                  <label>
                    <input type="checkbox" checked={i >= 0} onChange={(e) => set("switch_accounts", e.target.checked ? [...list, a.id] : list.filter((x) => x !== a.id))} />
                    <span className="switch-rank">{i >= 0 ? i + 1 : ""}</span>
                    {name(a)}
                  </label>
                  {i >= 0 && (
                    <>
                      <button className="icon-btn" aria-label={`Move ${name(a)} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                        <ChevronUp size={14} aria-hidden />
                      </button>
                      <button className="icon-btn" aria-label={`Move ${name(a)} down`} disabled={i === list.length - 1} onClick={() => move(i, 1)}>
                        <ChevronDown size={14} aria-hidden />
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
          {check("switch_prefer_first", "Prefer the first", "On: always the highest account with usage left, and back to it once its limit resets. Off: the next one in turn, staying there until it runs out too.")}
        </>
      )}
    </>
  );
}

/** Open kaptn when you log in (the OS keeps this, not kaptn's settings). */
function StartWithSystem() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    isEnabled().then(setOn, () => setOn(null));
  }, []);
  if (on === null) return null; // not in the app (a browser)
  const toggle = async (v: boolean) => {
    await (v ? enable() : disable());
    setOn(await isEnabled());
  };
  return (
    <label className="check">
      <input type="checkbox" checked={on} onChange={(e) => void toggle(e.target.checked)} />
      <span>
        <b>Open kaptn when you log in</b>
      </span>
    </label>
  );
}
