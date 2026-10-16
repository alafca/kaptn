import { useEffect, useRef, useState } from "react";
import { client } from "./client";
import { THEMES } from "./themes";
import { AgentSettings } from "./AgentSettings";
import { Keys, Modal, type Item } from "./Palette";

export type Agent = { id: string; name: string };
export type Account = { id: string; agent: string; name: string; existing?: boolean; dir?: string };

export const SECTIONS = ["kaptn", "theme", "coding agent accounts", "coding agent settings", "keyboard shortcuts"] as const;
export type Section = (typeof SECTIONS)[number];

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
  const [section, setSection] = useState<Section>(props.section ?? "kaptn");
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
          settings
          <button className="close-x" title="close (esc)" aria-label="Close settings" onClick={() => (login ? endLogin() : close())}>
            ×
          </button>
        </div>
        <div className="settings-tabs">
          {SECTIONS.map((s) => (
            <button key={s} className={s === section ? "active" : ""} disabled={!!login} onClick={() => setSection(s)}>
              {s}
            </button>
          ))}
        </div>

        <div className="settings-body">
          {login ? (
            <LoginView login={login} onRetry={() => beginLogin(login.account, login.agentName)} onDone={endLogin} />
          ) : (
            <>
              {section === "kaptn" && <KaptnSettings />}

              {section === "theme" && (
                <>
                  <div className="settings-help">
                    // colors for the window and the terminals. the gbc ones are the 12 palettes a game boy color lets you
                    pick at boot (hold the direction, plus a or b).
                  </div>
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

              {section === "coding agent accounts" && (
                <>
                  <div className="settings-help">
                    // an agent appears in the new-pane picker once it has an account. use the login you already have, or add
                    another one: kaptn keeps it in its own folder and opens the sign-in here.
                  </div>
                  {props.agents.map((a) => {
                    const mine = props.accounts.filter((x) => x.agent === a.id);
                    return (
                      <div key={a.id} className="agent-block">
                        <div className="agent-name">{a.name}</div>
                        {!mine.length && <div className="account-dir">not set up</div>}
                        {mine.map((x) => (
                          <div key={x.id} className="account-row">
                            <span className="account-name">{x.name}</span>
                            <span className="account-dir" title={x.dir ?? ""}>
                              {x.existing ? "your existing login" : x.dir}
                            </span>
                            {!x.existing && (
                              <button className="link" onClick={() => beginLogin(x, a.name)}>
                                log in again
                              </button>
                            )}
                            {confirm === x.id ? (
                              <button className="link danger" onClick={() => (setConfirm(null), props.removeAccount(x.id))}>
                                {x.existing ? "remove? (your login is untouched)" : "remove? (its login stays on disk)"}
                              </button>
                            ) : (
                              <button className="link danger" onClick={() => setConfirm(x.id)}>
                                remove
                              </button>
                            )}
                          </div>
                        ))}
                        <div className="account-actions">
                          {!mine.some((x) => x.existing) && (
                            <button className="link add" onClick={() => props.addAccount(a.id, "my login", true)}>
                              + use my existing login
                            </button>
                          )}
                          {adding === a.id ? (
                            <input
                              className="account-input"
                              aria-label="Name for the new account"
                              data-own-escape
                              autoFocus
                              placeholder="name for the new account, e.g. work · enter to sign in, esc to cancel"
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
                              + add another account
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}

              {section === "coding agent settings" && <AgentSettings agents={props.agents} accounts={props.accounts} />}

              {section === "keyboard shortcuts" && (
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
          <span>{login ? "follow the sign-in below; this closes by itself when you're logged in" : "←/→ sections"}</span>
          <button onClick={() => (login ? endLogin() : close())}>
            <kbd>ESC</kbd> {login ? "cancel" : "close"}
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
      <div className="settings-help">
        // signing in to {login.agentName} · {login.account.name}
      </div>
      {login.failed ? (
        <div className="login-failed">
          sign-in didn't finish.{" "}
          <button className="link" onClick={onRetry}>
            try again
          </button>{" "}
          ·{" "}
          <button className="link" onClick={onDone}>
            back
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
  if (!values) return <div className="settings-help">// loading…</div>;
  return (
    <>
      <div className="settings-help">// how kaptn itself behaves</div>
      <label className="check">
        <input type="checkbox" checked={!!values.auto_continue} onChange={(e) => set("auto_continue", e.target.checked)} />
        <span>
          <b>continue automatically after a usage limit resets</b>
          <span className="vs-help">
            when an agent stops because its account hit its 5-hour or weekly limit, kaptn types "continue" into that pane
            right after the limit resets. the pane shows when. typing in the pane yourself cancels it. claude code already
            does this on its own (its autoContinueAtUsageLimit setting, on by default), so kaptn only steps in for claude
            accounts where that is turned off.
          </span>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={!!values.resume_last} onChange={(e) => set("resume_last", e.target.checked)} />
        <span>
          <b>new agent panes continue the folder's last conversation</b>
          <span className="vs-help">
            opening claude code, codex or opencode in a folder picks up that agent's newest conversation there, for the
            same account. a fresh one starts when there is none, or when that agent already has a pane open in the folder.
            to start over inside a pane: /clear in claude code, /new in codex and opencode.
          </span>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={!!values.notifications} onChange={(e) => set("notifications", e.target.checked)} />
        <span>
          <b>desktop notifications</b>
          <span className="vs-help">
            a system notification when an agent needs you or finishes while you're looking elsewhere. the dots next to
            workspaces, tabs and panes show the same thing either way. windows shows nothing if notifications are turned
            off in its own settings (system → notifications).
          </span>
        </span>
      </label>
    </>
  );
}
