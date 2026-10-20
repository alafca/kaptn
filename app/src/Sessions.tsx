// Sessions: every account's recent conversations, to find one and continue it. Folders on the left
// (newest first), the conversations on the right by day, a search over what was typed, the folder
// and the account, and the agents to narrow to.
import { useEffect, useId, useRef, useState } from "react";
import { client } from "./client";
import { basename } from "./layout";
import { agentName } from "./names";
import type { Account, Agent, Conversation } from "./protocol";
import { Sheet, useEscape } from "./widgets";

type Props = { agents: Agent[]; accounts: Account[]; onResume: (c: Conversation) => void; onClose: () => void; report: (e: Error) => void };

const TIME = new Intl.DateTimeFormat([], { timeStyle: "short" });
const DAY = new Intl.DateTimeFormat([], { day: "numeric", month: "short" });
const MONTH = new Intl.DateTimeFormat([], { month: "long", year: "numeric" });
const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);

/** Which day group a time falls in, as the list heads it. */
function dayGroup(t: number, today: number) {
  const days = Math.round((today - startOfDay(t)) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "Previous 7 days";
  if (days < 30) return "Previous 30 days";
  return MONTH.format(t);
}

/** The folder a conversation was in, as one key (the OS's case and separators aside). */
const folderKey = (cwd: string) => cwd.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();

/** The folders of `all`, newest first (as `all` comes), each with how many it has. */
function foldersOf(all: Conversation[]) {
  const folders = new Map<string, { cwd: string; n: number }>();
  for (const c of all) {
    const k = folderKey(c.cwd);
    folders.set(k, { cwd: c.cwd, n: (folders.get(k)?.n ?? 0) + 1 });
  }
  return [...folders];
}

/** When a conversation last changed, as its row says it (its day group says the rest). */
function when(t: number, today: number) {
  if (startOfDay(t) >= today - 86400000) return TIME.format(t);
  return new Date(t).getFullYear() === new Date(today).getFullYear() ? DAY.format(t) : new Date(t).toLocaleDateString();
}

/** `shown` in its day groups, each row with its place in `shown` (what the keys move through). */
function byDay(shown: Conversation[], today: number) {
  const groups: { name: string; rows: [Conversation, number][] }[] = [];
  shown.forEach((c, n) => {
    const name = dayGroup(c.updated, today);
    if (groups[groups.length - 1]?.name !== name) groups.push({ name, rows: [] });
    groups[groups.length - 1].rows.push([c, n]);
  });
  return groups;
}

export function Sessions(p: Props) {
  const [all, setAll] = useState<Conversation[] | null>(null);
  const [q, setQ] = useState("");
  const [folder, setFolder] = useState<string>();
  const [agent, setAgent] = useState<string>();
  const [sel, setSel] = useState(0);
  useEffect(() => void client.request({ t: "sessions" }).then((m) => setAll(m.sessions), p.report), []);

  const who = (c: Conversation) => [agentName(p.agents, c.agent), p.accounts.find((a) => a.id === c.account)?.name].filter(Boolean).join(" · ");
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (all ?? []).filter((c) => {
    if (folder && folderKey(c.cwd) !== folder) return false;
    if (agent && c.agent !== agent) return false;
    const text = `${c.title} ${c.cwd} ${who(c)}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  useEffect(() => setSel(0), [q, folder, agent]);
  useEscape(p.onClose);
  const agentsHere = [...new Set((all ?? []).map((c) => c.agent))];

  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => void list.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" }), [sel]);
  const resume = (c: Conversation | undefined) => c && (p.onClose(), p.onResume(c));
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") setSel((s) => Math.min(shown.length - 1, s + 1));
    else if (e.key === "ArrowUp") setSel((s) => Math.max(0, s - 1));
    else if (e.key === "Enter") resume(shown[sel]);
    else return;
    e.preventDefault();
  };

  const today = startOfDay(Date.now());
  const empty = !all ? "Reading…" : !all.length ? "No conversations yet: the ones your agents have show here." : "No conversation matches.";
  return (
    <Sheet title="Sessions" className="sessions" onClose={p.onClose} note="Pick one to continue it in a new tab, in its folder's workspace.">
      <div className="vs">
        <nav className="vs-nav" aria-label="Folders">
          <button className={"nav-item" + (folder ? "" : " on")} aria-current={!folder} onClick={() => setFolder(undefined)}>
            <span className="nav-name">All folders</span>
            <span className="nav-count">{all?.length ?? ""}</span>
          </button>
          {foldersOf(all ?? []).map(([k, f]) => (
            <button key={k} className={"nav-item" + (k === folder ? " on" : "")} aria-current={k === folder} title={f.cwd} onClick={() => setFolder(k)}>
              <span className="nav-name">{basename(f.cwd) || f.cwd}</span>
              <span className="nav-count">{f.n}</span>
              <span className="nav-sub">{f.cwd}</span>
            </button>
          ))}
        </nav>
        <section className="sessions-body">
          <div className="sessions-bar">
            <input
              data-autofocus
              type="search"
              role="combobox"
              aria-label="Search conversations"
              aria-expanded
              aria-controls={id}
              aria-activedescendant={shown[sel] ? `${id}-${sel}` : undefined}
              placeholder="Search what was asked, a folder, an account…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={onKey}
            />
            {agentsHere.length > 1 && (
              <div className="chips" role="group" aria-label="Agents">
                {[undefined, ...agentsHere].map((a) => (
                  <button key={a ?? ""} className="chip" aria-pressed={agent === a} onClick={() => setAgent(a)}>
                    {a ? agentName(p.agents, a) : "All"}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div ref={list} id={id} className="ses-list" role="listbox" aria-label="Conversations">
            {!shown.length && <p className="palette-none">{empty}</p>}
            {byDay(shown, today).map((g) => (
              <div key={g.name} role="group" aria-label={g.name}>
                <div className="ses-day" aria-hidden>
                  {g.name}
                </div>
                {g.rows.map(([c, n]) => (
                  <div key={c.account + c.id} id={`${id}-${n}`} role="option" aria-selected={n === sel} className={"ses-row" + (n === sel ? " sel" : "")} onMouseEnter={() => setSel(n)} onMouseDown={(e) => e.preventDefault()} onClick={() => resume(c)}>
                    <span className="ses-title" title={c.title}>
                      {c.title}
                    </span>
                    <span className="ses-when">{when(c.updated, today)}</span>
                    <span className="ses-meta">
                      {who(c)}
                      {!folder && <span title={c.cwd}> · {basename(c.cwd) || c.cwd}</span>}
                    </span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>
      </div>
    </Sheet>
  );
}
