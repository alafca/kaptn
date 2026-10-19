import { useEffect, useRef, useState } from "react";
import { client } from "./client";
import { THEMES } from "./themes";
import { AgentSettings } from "./AgentSettings";
import { X } from "lucide-react";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { Keys, Modal, type Item } from "./Palette";
import type { Account, Agent, KaptnSettings } from "./protocol";


export const SECTIONS = ["general", "theme", "accounts", "agent-settings", "shortcuts"] as const;
export type Section = (typeof SECTIONS)[number];
const SECTION_NAME: Record<Section, string> = {
  general: "General",
  theme: "Theme",
  accounts: "Agent accounts",
  "agent-settings": "Agent settings",
  shortcuts: "Keyboard shortcuts",
};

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
    setLogin({ account, agentName });
    const pane = await props.startLogin(account);
    if (pane === null) return setLogin({ account, agentName, failed: true });
    setLogin({ account, agentName, pane });
    props.onPaneExit(pane, (ok) => {
      client.drop(pane);
      if (ok) setLogin(null); // signed in: back to the list
      else setLogin((l) => l && { ...l, failed: true });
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
    <Modal onClose={close}>
      <div className="settings" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-title">
          Settings
          <button className="close-x" title="Close (Esc)" aria-label="Close settings" onClick={() => (login ? endLogin() : close())}>
            <X size={18} aria-hidden />
          </button>
        </div>
        <div className="settings-tabs">
          {SECTIONS.map((s) => (
            <button key={s} className={s === section ? "active" : ""} disabled={!!login} onClick={() => setSection(s)}>
              {SECTION_NAME[s]}
            </button>
          ))}
        </div>

        <div className="settings-body">
          {login ? (
            <LoginView login={login} onRetry={() => beginLogin(login.account, login.agentName)} onDone={endLogin} />
          ) : (
            <>
              {section === "general" && <General settings={props.settings} />}

              {section === "theme" && (
                <>
                  <p className="settings-help">Colors for the window and the terminals. The GBC ones are a Game Boy Color's palettes.</p>
                  <div className="themes">
                  {THEMES.map((t) => (
                    <button key={t.id} className={"choice" + (t.id === props.theme ? " on" : "")} onClick={() => props.setTheme(t.id)}>
                      <span className="radio">{t.id === props.theme ? "●" : "○"}</span>
                      <span className="swatch">
                        {t.swatch.map((c, i) => (
                          <i key={i} style={{ background: c }} />
                        ))}
                      </span>
                      <span className="label">{t.label}</span>
                    </button>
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

        <div className="settings-foot">
          <span>{login ? "Follow the sign-in below. This closes by itself once you're logged in." : "← → switch sections"}</span>
          <button onClick={() => (login ? endLogin() : close())}>
            <kbd>ESC</kbd> {login ? "Cancel" : "Close"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

const accountsIn = (n: number) => (n ? `${n} account${n > 1 ? "s" : ""}` : "not set up");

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
                + Add another account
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
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (login.pane === undefined || login.failed) return;
    const e = client.entry(login.pane);
    box.current!.appendChild(e.el);
    client.show(login.pane);
    client.focus(login.pane);
    return () => e.el.remove();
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
        <div className="login-term" ref={box} />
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
];

/** kaptn's own settings; the daemon keeps them, so they apply with the window closed too. Starting
 *  with the system is the OS's to keep. */
function General({ settings }: { settings: KaptnSettings | null }) {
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
      <input
        key={String(values[key])} // back to the saved value after a refused one
        aria-label={title}
        type={type}
        defaultValue={String(values[key])}
        placeholder={placeholder}
        onBlur={(e) => e.target.value !== String(values[key]) && set(key, type === "number" ? Number(e.target.value) : e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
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
      <div className="settings-group">Terminals</div>
      {field("font_family", "Font", "Any font installed on this computer.", "text", "Cascadia Mono")}
      {field("font_size", "Font size", "6 to 40.", "number")}
      {field("scrollback", "Scrollback", "Lines kept above the screen, up to 100,000.", "number")}
      {error && <div className="vs-warn">{error}</div>}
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
        <span className="vs-help">When you sign in to this computer.</span>
      </span>
    </label>
  );
}
