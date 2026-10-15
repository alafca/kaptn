import { useEffect, useState } from "react";
import type { ThemeName } from "./client";
import { Keys, type Item } from "./Palette";

export type Agent = { id: string; name: string };
export type Account = { id: string; agent: string; name: string; dir?: string };

const SECTIONS = ["theme", "coding agent accounts", "commands"] as const;
type Section = (typeof SECTIONS)[number];

/** Settings pop-up, laid out like herdr's: section tabs on top, the section below, esc to close. */
export function Settings(props: {
  theme: ThemeName;
  setTheme: (t: ThemeName) => void;
  agents: Agent[];
  accounts: Account[];
  commands: Item[];
  onAddAccount: (agent: string, name: string) => void;
  onRemoveAccount: (id: string) => void;
  /** Open a pane with this agent (account undefined = its default login). */
  onOpen: (agent: string, account?: string) => void;
  onClose: () => void;
}) {
  const [section, setSection] = useState<Section>("theme");
  const [adding, setAdding] = useState<string | null>(null); // agent id whose "add account" field is open
  const [confirm, setConfirm] = useState<string | null>(null); // account id awaiting "remove?" confirmation

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return;
      if (e.key === "Escape") props.onClose();
      else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const i = SECTIONS.indexOf(section) + (e.key === "ArrowRight" ? 1 : -1);
        setSection(SECTIONS[(i + SECTIONS.length) % SECTIONS.length]);
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [section]);

  const run = (i: Item) => {
    props.onClose();
    i.run();
  };

  return (
    <div className="overlay" onMouseDown={props.onClose}>
      <div className="settings" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-title">settings</div>
        <div className="settings-tabs">
          {SECTIONS.map((s) => (
            <button key={s} className={s === section ? "active" : ""} onClick={() => setSection(s)}>
              {s}
            </button>
          ))}
        </div>

        <div className="settings-body">
          {section === "theme" && (
            <>
              <div className="settings-help">// colors for the window and the terminals</div>
              {(["dark", "light"] as ThemeName[]).map((t) => (
                <button key={t} className={"choice" + (t === props.theme ? " on" : "")} onClick={() => props.setTheme(t)}>
                  <span className="radio">{t === props.theme ? "●" : "○"}</span>
                  {t === "dark" ? "dark · navy" : "light · paper"}
                </button>
              ))}
            </>
          )}

          {section === "coding agent accounts" && (
            <>
              <div className="settings-help">
                // each account has its own config folder and login. adding one opens a pane where you log in.
              </div>
              {props.agents.map((a) => (
                <div key={a.id} className="agent-block">
                  <div className="agent-name">{a.name}</div>
                  <div className="account-row">
                    <span className="account-name">default</span>
                    <span className="account-dir">your usual login</span>
                    <button className="link" onClick={() => (props.onClose(), props.onOpen(a.id))}>
                      open
                    </button>
                  </div>
                  {props.accounts
                    .filter((x) => x.agent === a.id)
                    .map((x) => (
                      <div key={x.id} className="account-row">
                        <span className="account-name">{x.name}</span>
                        <span className="account-dir" title={x.dir}>
                          {x.dir}
                        </span>
                        <button className="link" onClick={() => (props.onClose(), props.onOpen(a.id, x.id))}>
                          open
                        </button>
                        {confirm === x.id ? (
                          <button className="link danger" onClick={() => (setConfirm(null), props.onRemoveAccount(x.id))}>
                            remove? (login stays on disk)
                          </button>
                        ) : (
                          <button className="link danger" onClick={() => setConfirm(x.id)}>
                            remove
                          </button>
                        )}
                      </div>
                    ))}
                  {adding === a.id ? (
                    <input
                      className="account-input"
                      autoFocus
                      placeholder="account name, e.g. work · enter to add, esc to cancel"
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setAdding(null);
                        if (e.key === "Enter" && e.currentTarget.value.trim()) {
                          props.onClose();
                          props.onAddAccount(a.id, e.currentTarget.value.trim());
                        }
                      }}
                      onBlur={() => setAdding(null)}
                    />
                  ) : (
                    <button className="link add" onClick={() => setAdding(a.id)}>
                      + add {a.name} account
                    </button>
                  )}
                </div>
              ))}
            </>
          )}

          {section === "commands" && (
            <ul className="settings-commands">
              {props.commands.map((c) => (
                <li key={c.label} onClick={() => run(c)}>
                  <span className="label">{c.label}</span>
                  {c.keys && <Keys k={c.keys} />}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="settings-foot">
          <span>←/→ sections</span>
          <button onClick={props.onClose}>
            <kbd>ESC</kbd> close
          </button>
        </div>
      </div>
    </div>
  );
}
