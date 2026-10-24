import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { client } from "./client";
import { THEMES } from "./themes";
import { Terminal } from "./Panes";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { Box, Commit, grouped, Keys, Sheet, type Item } from "./widgets";
import { captainPick, type Account, type Agent, type CaptainPick, type KaptnSettings, type TrackerAccount } from "./protocol";
import { count, shortPath } from "./format";

// "Agent options" (AgentSettings.tsx) is hidden for now: not polished, and not a priority.
const SECTIONS = ["general", "theme", "accounts", "trackers", "shortcuts"] as const;
export type Section = (typeof SECTIONS)[number];
const SECTION_NAME: Record<Section, string> = {
  general: "General",
  theme: "Theme",
  accounts: "Accounts",
  trackers: "Issue trackers",
  shortcuts: "Keyboard shortcuts",
};

/** The window's text sizes, in percent. */
const TEXT_SIZES = [85, 90, 95, 100, 110, 120];

/** kaptn's own themes, then the Game Boy Color's palettes. */
const THEME_GROUPS: [string, typeof THEMES][] = [
  ["kaptn", THEMES.filter((t) => !t.id.startsWith("gbc-"))],
  ["Retro palettes", THEMES.filter((t) => t.id.startsWith("gbc-"))],
];

/** An account that signs in: an agent's, or an issue tracker's. */
export type Signable = Account | TrackerAccount;
/** A running sign-in: the account being logged in and its terminal pane. */
type Login = { account: Signable; agentName: string; pane?: number; failed?: boolean };

/** Settings pop-up, laid out like herdr's: section tabs on top, the section below, esc to close. */
export function Settings(props: {
  section?: Section;
  theme: string;
  setTheme: (id: string) => void;
  /** The window's own text size, in percent ("100"); the terminals have their own. */
  textSize: string;
  setTextSize: (v: string) => void;
  agents: Agent[];
  accounts: Account[];
  /** The commands that have a shortcut (the Shortcuts tab lists them). */
  commands: Item[];
  /** kaptn's settings, as the daemon last sent them (null until it has). */
  settings: KaptnSettings | null;
  /** Registers an account; resolves to it, or null on error (already reported). */
  addAccount: (agent: string, name: string, existing: boolean) => Promise<Account | null>;
  removeAccount: (id: string) => void;
  /** Starts the sign-in for an account (an agent's, a tracker's); resolves to the pane id. */
  startLogin: (account: Signable) => Promise<number | null>;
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

  // Escape closes from anywhere but a field that uses it itself (data-own-escape).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || (e.target as HTMLElement).closest?.("[data-own-escape]")) return;
      if (loginRef.current) endLogin();
      else close();
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  // ← → on the tabs switch sections, the keyboard going along (one tab stop: the selected tab).
  const tabKeys = (e: React.KeyboardEvent<HTMLElement>) => {
    const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!d) return;
    e.preventDefault();
    const i = (SECTIONS.indexOf(section) + d + SECTIONS.length) % SECTIONS.length;
    setSection(SECTIONS[i]);
    (e.currentTarget.children[i] as HTMLElement).focus();
  };

  const beginLogin = async (account: Signable, agentName: string) => {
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
        <div className="settings-tabs" role="tablist" aria-label="Settings sections" onKeyDown={tabKeys}>
          {SECTIONS.map((s) => (
            <button key={s} role="tab" aria-selected={s === section} tabIndex={s === section ? 0 : -1} data-autofocus={s === section || undefined} className={s === section ? "active" : ""} disabled={!!login} onClick={() => setSection(s)}>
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
                  <Group title="Text">
                    <Row title="Text size" help="The window's own text: menus, Home, the Captain. The terminals' font size is under General.">
                      <Choice label="Text size" value={props.textSize} options={TEXT_SIZES.map((n) => [String(n), n === 100 ? "100% (default)" : `${n}%`])} set={props.setTextSize} />
                    </Row>
                  </Group>
                  <p className="settings-help">Colors for the window and the terminals.</p>
                  <div role="radiogroup" aria-label="Theme" className="set-cards">
                    {THEME_GROUPS.map(([group, themes]) => (
                      <Box key={group} title={group} h="h3">
                        <div className="themes">
                          {themes.map((t) => (
                            <label key={t.id} className={"choice" + (t.id === props.theme ? " on" : "")}>
                              <input type="radio" name="theme" checked={t.id === props.theme} onChange={() => props.setTheme(t.id)} />
                              <span className="swatch">
                                {t.swatch.map((c, i) => (
                                  <i key={i} style={{ background: c }} />
                                ))}
                              </span>
                              <span className="label">{t.label}</span>
                            </label>
                          ))}
                        </div>
                      </Box>
                    ))}
                  </div>
                </>
              )}

              {section === "accounts" && (
                <Accounts agents={props.agents} accounts={props.accounts} addAccount={props.addAccount} removeAccount={props.removeAccount} onLogin={beginLogin} />
              )}

              {section === "trackers" && <Trackers onLogin={beginLogin} />}

              {section === "shortcuts" &&
                grouped(props.commands.filter((c) => c.keys)).map(([group, rows]) => (
                  <Box key={group} title={group || "Other"} h="h3">
                    <ul className="settings-commands">
                      {rows.map(([c]) => (
                        <li key={c.label}>
                          <button onClick={() => run(c)}>
                            <span className="label">{c.label}</span>
                            {c.keys && <Keys k={c.keys} />}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </Box>
                ))}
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
  const accountsOf = (id: string) => props.accounts.filter((x) => x.agent === id).length;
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
            <span className="vs-hint">{accountsIn(accountsOf(a.id))}</span>
          </button>
        ))}
      </nav>
      {agent && (
        <section className="vs-body">
          <div className="vs-group-name">{agent.name}</div>
          {!mine.length && (
            <p className="settings-help">
              {agent.accounts ? "No accounts yet. Use your existing login, or add an account kaptn keeps in a folder of its own." : `No account yet. Use your existing login (${agent.name} switches between its own accounts).`}
            </p>
          )}
          {mine.map((x) => (
            <div key={x.id} className="account-card">
              <div className="account-text">
                <div className="vs-key">{x.name}</div>
                <div className="account-dir" title={x.dir ?? ""}>
                  {x.existing ? "Your existing login" : shortPath(x.dir ?? "")}
                </div>
              </div>
              {!x.existing && (
                <button className="btn" onClick={() => props.onLogin(x, agent.name)}>
                  Log in again
                </button>
              )}
              {confirm === x.id ? (
                <button className="btn danger" title={x.existing ? "Your login is untouched" : "The account's login stays on disk"} onClick={() => (setConfirm(null), props.removeAccount(x.id))}>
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
            {!agent.accounts ? null : adding ? (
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

const TRACKERS = [
  ["github", "GitHub", "gh", "https://cli.github.com", "github.com"],
  ["gitlab", "GitLab", "glab", "https://gitlab.com/gitlab-org/cli", "gitlab.com"],
] as const;

/** Issue trackers' accounts, laid out like the agents' accounts: GitHub and GitLab on the left, the
 *  chosen one's accounts on the right. They sign in with the tracker's own tool (gh, glab), which
 *  keeps the login; several accounts can be on one host (a folder is linked to one in Issues). */
function Trackers({ onLogin }: { onLogin: (a: TrackerAccount, name: string) => void }) {
  const [sel, setSel] = useState<TrackerAccount["kind"]>("github");
  const [all, setAll] = useState<TrackerAccount[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState("");
  const load = () => client.request({ t: "trackers" }).then((m) => setAll(m.accounts), (e: Error) => setError(e.message));
  useEffect(() => void load(), []);
  const [, name, tool, site, host] = TRACKERS.find(([k]) => k === sel)!;
  const mine = (all ?? []).filter((a) => a.kind === sel);
  const add = async (form: HTMLFormElement) => {
    const f = new FormData(form);
    const m = await client.request({ t: "trackeradd", kind: sel, name: String(f.get("name")), host: String(f.get("host")) }).catch((e: Error) => setError(e.message));
    if (m) onLogin(m.account, name);
  };
  const existing = () => client.request({ t: "trackeradd", kind: sel, name: "my login", existing: true }).then(load, (e: Error) => setError(e.message));
  const remove = (id: string) => client.request({ t: "trackerremove", id }).then(load, (e: Error) => setError(e.message));
  return (
    <div className="vs">
      <nav className="vs-nav">
        {TRACKERS.map(([k, n]) => (
          <button key={k} className={"vs-account" + (k === sel ? " on" : "")} onClick={() => (setSel(k), setAdding(false), setConfirm(null), setError(""))}>
            {n}
            <span className="vs-hint">{accountsIn((all ?? []).filter((a) => a.kind === k).length)}</span>
          </button>
        ))}
      </nav>
      <section className="vs-body">
        <div className="vs-group-name">{name}</div>
        <p className="settings-help">
          Issues and their sign-in come from {name}'s own tool, <span className="mono">{tool}</span> ({site}). Each account kaptn adds keeps its sign-in in a folder of its own; kaptn never reads it. Agents in a folder linked to an account use it too.
        </p>
        {error && <p className="settings-help issues-error">{error}</p>}
        {all === null && <p className="settings-help">Checking who each account is…</p>}
        {mine.map((x) => (
          <div key={x.id} className="account-card">
            <div className="account-text">
              <div className="vs-key">{x.name}</div>
              <div className="account-dir">
                {x.host} · {x.user ? `signed in as ${x.user}` : "not signed in"}
                {x.existing ? ` · your ${tool} login` : ""}
              </div>
            </div>
            <button className="btn" onClick={() => onLogin(x, name)}>
              {x.user ? "Sign in again" : "Sign in"}
            </button>
            {confirm === x.id ? (
              <button className="btn danger" title="Its sign-in stays on disk" onClick={() => (setConfirm(null), remove(x.id))}>
                Remove?
              </button>
            ) : (
              <button className="btn" onClick={() => setConfirm(x.id)}>
                Remove
              </button>
            )}
          </div>
        ))}
        {adding ? (
          <form className="tracker-add" onSubmit={(e) => (e.preventDefault(), setAdding(false), add(e.currentTarget))}>
            <input name="name" aria-label="Name for the new account" placeholder="Name, e.g. work" required autoFocus data-own-escape onKeyDown={(e) => e.key === "Escape" && setAdding(false)} />
            <input name="host" aria-label="Server" placeholder={`Server: ${host}, or your own`} data-own-escape onKeyDown={(e) => e.key === "Escape" && setAdding(false)} />
            <button className="btn primary">Add and sign in</button>
            <button type="button" className="btn" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <div className="account-actions">
            {all && !mine.some((x) => x.existing) && (
              <button className="btn" onClick={existing}>
                + Use my {tool} login
              </button>
            )}
            <button className="btn" onClick={() => setAdding(true)}>
              {mine.length ? "+ Add another account" : "+ Add an account"}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

/** The account's sign-in command, running in a small terminal inside the settings pop-up. */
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

type SetFn = (key: string, value: unknown) => Promise<void>;

/** A group of settings: a box of rows. */
function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Box title={title} className="set-card" h="h3">
      {children}
    </Box>
  );
}

/** One setting: its name and a line of help, its control on the right. `label`: the whole row is
 *  the control's label, so a click anywhere on it works the control (a switch). */
function Row({ title, help, label, children }: { title: string; help?: string; label?: boolean; children: React.ReactNode }) {
  const Line = label ? "label" : "div";
  return (
    <Line className="set-row">
      <span>
        <b>{title}</b>
        {help && <span className="vs-help">{help}</span>}
      </span>
      {children}
    </Line>
  );
}

/** An on/off switch. */
function Toggle({ on, label, set }: { on: boolean; label: string; set: (on: boolean) => void }) {
  return <button role="switch" aria-checked={on} aria-label={label} className="toggle" onClick={() => set(!on)} />;
}

/** A dropdown of `[value, label]` options. */
function Choice({ label, value, options, set }: { label: string; value: string; options: [string, string][]; set: (v: string) => void }) {
  return (
    <select aria-label={label} value={value} onChange={(e) => set(e.target.value)}>
      {options.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );
}

/** An on/off setting of kaptn's. */
function OnOff({ settings, set, k, title, help }: { settings: KaptnSettings; set: SetFn; k: keyof KaptnSettings; title: string; help: string }) {
  return (
    <Row title={title} help={help} label>
      <Toggle on={!!settings[k]} label={title} set={(v) => void set(k, v)} />
    </Row>
  );
}

/** kaptn's own settings; the daemon keeps them, so they apply with the window closed too. Starting
 *  with the system is the OS's to keep. */
function General({ settings, agents, accounts }: { settings: KaptnSettings | null; agents: Agent[]; accounts: Account[] }) {
  const [error, setError] = useState<string | null>(null);
  // The daemon tells every window of a change, this one too: `settings` comes back with it.
  const set: SetFn = (key, value) => client.request({ t: "setsetting", key, value }).then(() => setError(null), (e) => setError(e.message));
  if (!settings) return <p className="settings-help">Loading…</p>;
  const p = { settings, set };
  return (
    <div className="set-cards">
      <Group title="Agents">
        <OnOff {...p} k="resume_last" title="Resume the folder's last conversation" help="A new agent pane picks up the agent's newest conversation in that folder." />
        <OnOff {...p} k="kaptn_skill" title="Agents can call other agents" help="They can open other agents beside them and hand them work." />
        <OnOff {...p} k="flow_close_old_panes" title="Close a flow step's old pane" help="When a step runs again, the step's previous pane closes." />
      </Group>
      <Group title="Captain">
        <CaptainSettings {...p} agents={agents} accounts={accounts} />
      </Group>
      <Group title="Notifications">
        <Row title="When an agent needs you or finishes" help="Only while you're not looking at the agent. The Captain asking for something counts too.">
          <Choice
            label="When an agent needs you or finishes"
            value={settings.notifications ? (settings.sound ? "both" : "note") : "none"}
            options={[
              ["none", "Do nothing"],
              ["note", "Notification"],
              ["both", "Notification and sound"],
            ]}
            set={(v) => void set("notifications", v !== "none").then(() => set("sound", v === "both"))}
          />
        </Row>
      </Group>
      <Group title="Usage limits">
        <Limits {...p} agents={agents} accounts={accounts} />
      </Group>
      <Group title="Terminals">
        <Terminals {...p} />
      </Group>
      <Group title="Startup and windows">
        <StartWithSystem />
        <OnOff {...p} k="confirm_close" title="Ask before closing an agent" help="Closing the agent's pane, tab or workspace asks first." />
      </Group>
      <Group title="Accessibility">
        <OnOff {...p} k="screen_reader" title="Screen reader support" help="Terminals keep their text where screen readers find it." />
      </Group>
      {error && <div className="vs-warn">{error}</div>}
    </div>
  );
}

/** What happens when an agent's account runs out: one choice over auto_continue, switch_ask and
 *  switch_auto. Offering or switching also waits and continues when there's no other account. */
const LIMITS: Record<string, [boolean, boolean, boolean]> = { none: [false, false, false], wait: [true, false, false], offer: [true, true, false], switch: [true, false, true] };

function Limits({ settings, set, agents, accounts }: { settings: KaptnSettings; set: SetFn; agents: Agent[]; accounts: Account[] }) {
  const mode = settings.switch_auto ? "switch" : settings.switch_ask ? "offer" : settings.auto_continue ? "wait" : "none";
  const pick = async (m: string) => {
    const [cont, ask, auto] = LIMITS[m];
    await set("auto_continue", cont);
    await set("switch_ask", ask);
    await set("switch_auto", auto);
  };
  return (
    <>
      <Row title="When an account runs out" help="An agent stopped because the account hit its usage limit.">
        <Choice
          label="When an account runs out"
          value={mode}
          options={[
            ["none", "Do nothing"],
            ["wait", "Wait, then continue"],
            ["offer", "Offer another account"],
            ["switch", "Switch accounts automatically"],
          ]}
          set={(m) => void pick(m)}
        />
      </Row>
      {mode === "switch" && (
        <>
          <SwitchAccounts settings={settings} agents={agents} accounts={accounts} set={set} />
          <Row title="Order" help="Best first uses the highest account with usage left, and goes back to it once it resets. In turn uses the next account until that one runs out too.">
            <Choice
              label="Order"
              value={settings.switch_prefer_first ? "best" : "turn"}
              options={[
                ["best", "Best first"],
                ["turn", "In turn"],
              ]}
              set={(v) => void set("switch_prefer_first", v === "best")}
            />
          </Row>
        </>
      )}
    </>
  );
}

/** The accounts switched between, ticked and in order (switch.rs). */
function SwitchAccounts({ settings, agents, accounts, set }: { settings: KaptnSettings; agents: Agent[]; accounts: Account[]; set: SetFn }) {
  const list = settings.switch_accounts.filter((id) => accounts.some((a) => a.id === id));
  const shown = [...list.map((id) => accounts.find((a) => a.id === id)!), ...accounts.filter((a) => !list.includes(a.id))];
  const name = (a: Account) => `${agents.find((g) => g.id === a.agent)?.name ?? a.agent} · ${a.name}`;
  const move = (i: number, by: number) => {
    const l = [...list];
    [l[i], l[i + by]] = [l[i + by], l[i]];
    void set("switch_accounts", l);
  };
  return (
    <div className="switch-list" role="group" aria-label="Accounts to switch between, best first">
      {!accounts.length && <p className="settings-help">No accounts yet. Add them under Accounts.</p>}
      {shown.map((a) => {
        const i = list.indexOf(a.id);
        return (
          <div key={a.id} className="switch-row">
            <label>
              <input type="checkbox" checked={i >= 0} onChange={(e) => void set("switch_accounts", e.target.checked ? [...list, a.id] : list.filter((x) => x !== a.id))} />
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
  );
}

/** Who the Captain on Home is: its agent, account and model (its own list of models). */
function CaptainSettings({ settings, set, agents, accounts }: { settings: KaptnSettings; set: SetFn; agents: Agent[]; accounts: Account[] }) {
  const agent = settings.captain_agent;
  const [models, setModels] = useState<string[]>([]);
  useEffect(() => void client.request({ t: "models", agent }).then((m) => setModels(m.models.map((x) => x.id)), () => setModels([])), [agent]);
  const name = agents.find((a) => a.id === agent)?.name ?? agent;
  // Each agent keeps its own: switching agents and back finds them as they were.
  const pick = captainPick(settings, agent);
  const setPick = (change: Partial<CaptainPick>) => void set("captain", { ...settings.captain, [agent]: { ...pick, ...change } });
  return (
    <>
      <Row title="Agent" help="Which of your agents the Captain is.">
        <Choice label="Captain's agent" value={agent} options={agents.filter((a) => a.captain).map((a) => [a.id, a.name])} set={(v) => void set("captain_agent", v)} />
      </Row>
      <Row title="Account" help="The Captain's messages count against this account's usage.">
        <Choice label="Captain's account" value={pick.account} options={[["", `${name}'s only or usual account`], ...accounts.filter((a) => a.agent === agent).map((a): [string, string] => [a.id, a.name])]} set={(account) => setPick({ account })} />
      </Row>
      <Row title="Model" help="Sonnet is enough for running kaptn, and cheaper.">
        <Choice label="Captain's model" value={pick.model} options={[["", "The agent's default"], ...[...new Set([...models, ...(pick.model ? [pick.model] : [])])].map((m): [string, string] => [m, m])]} set={(model) => setPick({ model })} />
      </Row>
    </>
  );
}

const SIZES = [10, 11, 12, 13, 14, 15, 16, 18, 20];
const SCROLLBACK = [1000, 5000, 10000, 50000, 100000];

/** The terminals' font, its size, and the lines kept above the screen. */
function Terminals({ settings, set }: { settings: KaptnSettings; set: SetFn }) {
  const with_ = (list: number[], v: number) => [...new Set([...list, v])].sort((a, b) => a - b);
  return (
    <>
      <Row title="Font" help="Any font installed on this computer. Leave it empty for the built-in one.">
        <Commit aria-label="Font" list="term-fonts" value={settings.font_family} placeholder="JetBrains Mono" onCommit={(v) => void set("font_family", v)} />
        <datalist id="term-fonts">
          {["Cascadia Mono", "Cascadia Code", "JetBrains Mono", "Consolas", "Fira Code", "Menlo", "SF Mono"].map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </Row>
      <Row title="Size">
        <Choice label="Font size" value={String(settings.font_size)} options={with_(SIZES, settings.font_size).map((n) => [String(n), `${n} px`])} set={(v) => void set("font_size", Number(v))} />
      </Row>
      <Row title="Scrollback" help="Lines each terminal keeps above its screen.">
        <Choice label="Scrollback" value={String(settings.scrollback)} options={with_(SCROLLBACK, settings.scrollback).map((n) => [String(n), `${count(n)} lines`])} set={(v) => void set("scrollback", Number(v))} />
      </Row>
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
    <Row title="Open kaptn when you log in" label>
      <Toggle on={on} label="Open kaptn when you log in" set={(v) => void toggle(v)} />
    </Row>
  );
}
