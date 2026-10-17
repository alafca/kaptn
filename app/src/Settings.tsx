import { useEffect, useRef, useState } from "react";
import { client } from "./client";
import { THEMES } from "./themes";
import { AgentSettings } from "./AgentSettings";
import { X } from "lucide-react";
import { Keys, Modal, type Item } from "./Palette";
import type { Account, Agent } from "./protocol";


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
  const [adding, setAdding] = useState<string | null>(null); // agent whose "add account" field is open
  const [confirm, setConfirm] = useState<string | null>(null); // account awaiting "remove?" confirmation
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
              {section === "general" && <KaptnSettings />}

              {section === "theme" && (
                <>
                  <p className="settings-help">
                    Colors for the window and the terminals. The GBC ones are the 12 palettes a Game Boy Color lets you pick
                    at boot (hold a direction, plus A or B).
                  </p>
                  {THEMES.map((t) => (
                    <button key={t.id} className={"choice" + (t.id === props.theme ? " on" : "")} onClick={() => props.setTheme(t.id)}>
                      <span className="radio">{t.id === props.theme ? "●" : "○"}</span>
                      <span className="swatch">
                        {t.swatch.map((c, i) => (
                          <i key={i} style={{ background: c }} />
                        ))}
                      </span>
                      <span className="label">{t.label}</span>
                      {t.combo && <kbd>{t.combo}</kbd>}
                    </button>
                  ))}
                </>
              )}

              {section === "accounts" && (
                <>
                  <p className="settings-help">
                    An agent appears in the new-pane picker once it has an account. Use the login you already have, or add
                    another one: kaptn keeps it in its own folder and opens the sign-in here.
                  </p>
                  {props.agents.map((a) => {
                    const mine = props.accounts.filter((x) => x.agent === a.id);
                    return (
                      <div key={a.id} className="agent-block">
                        <div className="agent-name">{a.name}</div>
                        {!mine.length && <div className="account-dir">Not set up</div>}
                        {mine.map((x) => (
                          <div key={x.id} className="account-row">
                            <span className="account-name">{x.name}</span>
                            <span className="account-dir" title={x.dir ?? ""}>
                              {x.existing ? "Your existing login" : x.dir}
                            </span>
                            {!x.existing && (
                              <button className="link" onClick={() => beginLogin(x, a.name)}>
                                Log in again
                              </button>
                            )}
                            {confirm === x.id ? (
                              <button className="link danger" onClick={() => (setConfirm(null), props.removeAccount(x.id))}>
                                {x.existing ? "Remove? (your login is untouched)" : "Remove? (its login stays on disk)"}
                              </button>
                            ) : (
                              <button className="link danger" onClick={() => setConfirm(x.id)}>
                                Remove
                              </button>
                            )}
                          </div>
                        ))}
                        <div className="account-actions">
                          {!mine.some((x) => x.existing) && (
                            <button className="link add" onClick={() => props.addAccount(a.id, "my login", true)}>
                              + Use my existing login
                            </button>
                          )}
                          {adding === a.id ? (
                            <input
                              className="account-input"
                              aria-label="Name for the new account"
                              data-own-escape
                              autoFocus
                              placeholder="e.g. work · Enter to sign in, Esc to cancel"
                              onKeyDown={async (e) => {
                                if (e.key === "Escape") setAdding(null);
                                const name = e.currentTarget.value.trim();
                                if (e.key === "Enter" && name) {
                                  setAdding(null);
                                  const acct = await props.addAccount(a.id, name, false);
                                  if (acct) beginLogin(acct, a.name);
                                }
                              }}
                              onBlur={() => setAdding(null)}
                            />
                          ) : (
                            <button className="link add" onClick={() => setAdding(a.id)}>
                              + Add another account
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </>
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

/** kaptn's own settings; the daemon keeps them, so they apply with the window closed too. */
function KaptnSettings() {
  const [values, setValues] = useState<Record<string, unknown> | null>(null);
  useEffect(() => {
    client.request({ t: "settings" }).then((m) => setValues(m.settings));
  }, []);
  const set = (key: string, value: unknown) =>
    client.request({ t: "setsetting", key, value }).then((m) => setValues(m.settings));
  if (!values) return <p className="settings-help">Loading…</p>;
  return (
    <>
      <p className="settings-help">How kaptn itself behaves.</p>
      <label className="check">
        <input type="checkbox" checked={!!values.auto_continue} onChange={(e) => set("auto_continue", e.target.checked)} />
        <span>
          <b>Continue automatically after a usage limit resets</b>
          <span className="vs-help">
            When an agent stops because its account hit its 5-hour or weekly limit, kaptn types “continue” into that pane
            right after the limit resets. The pane shows when. Typing in the pane yourself cancels it. Claude Code already
            does this on its own (its autoContinueAtUsageLimit setting, on by default), so kaptn only steps in for Claude
            accounts where that is turned off.
          </span>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={!!values.resume_last} onChange={(e) => set("resume_last", e.target.checked)} />
        <span>
          <b>New agent panes continue the folder's last conversation</b>
          <span className="vs-help">
            Opening Claude Code, Codex or opencode in a folder picks up that agent's newest conversation there, for the
            same account. A fresh one starts when there is none, or when that agent already has a pane open in the folder.
            To start over inside a pane: /clear in Claude Code, /new in Codex and opencode.
          </span>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={!!values.kaptn_skill} onChange={(e) => set("kaptn_skill", e.target.checked)} />
        <span>
          <b>Agents can work with other agents</b>
          <span className="vs-help">
            Agents get the kaptn skill: they can start other agents in panes beside theirs, hand them work and read
            their answers. Ask yours, for example, “review this with Codex and opencode”. kaptn puts the skill in each
            account's skills folder when an agent pane opens (for opencode, its config folder, which its accounts
            share).
          </span>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={!!values.flow_close_old_panes} onChange={(e) => set("flow_close_old_panes", e.target.checked)} />
        <span>
          <b>Flows close a step's old pane when it runs again</b>
          <span className="vs-help">
            When a flow runs a step again (a second review round) in a new pane, kaptn closes the pane of its last round,
            so a long flow doesn't pile up agents. What that round found stays in the run (Flow runs…). Turn this off to
            keep those panes open and look back at them.
          </span>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={!!values.notifications} onChange={(e) => set("notifications", e.target.checked)} />
        <span>
          <b>Desktop notifications</b>
          <span className="vs-help">
            A system notification when an agent needs you or finishes while you're looking elsewhere. The marks next to
            workspaces, tabs and panes show the same thing either way. Windows shows nothing if notifications are turned
            off in its own settings (System → Notifications).
          </span>
        </span>
      </label>
    </>
  );
}
