// Conversations: every account's recent conversations, to find one and continue it. Folders on the left
// (newest first), the conversations on the right by day, a search over what was typed, the folder
// and the account, and the agents to narrow to. Below the folders, the worktrees archived once their
// pull request was done, to restore.
import { useEffect, useId, useRef, useState } from "react";
import { client } from "./client";
import { basename } from "./layout";
import { agentName } from "./names";
import type { Account, Agent, Archived, Conversation } from "./protocol";
import { Page, type Confirmation, type MenuItem } from "./widgets";
import { date, day, month, prName, shortPath, time } from "./format";

type Props = {
  agents: Agent[];
  accounts: Account[];
  onResume: (c: Conversation) => void;
  onRestore: (a: Archived) => void;
  openUrl: (url: string) => void;
  report: (e: Error) => void;
  /** A right-click menu, where it was clicked (from the keyboard: at the row). */
  menu: (e: React.MouseEvent | React.KeyboardEvent, items: MenuItem[]) => void;
  confirm: (c: Confirmation) => void;
};

const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);

/** Which day group a time falls in, as the list heads it. */
function dayGroup(t: number, today: number) {
  const days = Math.round((today - startOfDay(t)) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "Previous 7 days";
  if (days < 30) return "Previous 30 days";
  return month(t);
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
  if (startOfDay(t) >= today - 86400000) return time(t);
  return new Date(t).getFullYear() === new Date(today).getFullYear() ? day(t) : date(t);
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

export function Conversations(p: Props) {
  const [all, setAll] = useState<Conversation[] | null>(null);
  const [q, setQ] = useState("");
  const [folder, setFolder] = useState<string>();
  /** The archived worktrees shown instead of the conversations. */
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [agent, setAgent] = useState<string>();
  const [sel, setSel] = useState(0);
  const [archived, setArchived] = useState<Archived[] | null>(null);
  useEffect(() => void client.request({ t: "sessions" }).then((m) => setAll(m.sessions), p.report), []);
  // Read again each time they're opened: kaptn may have archived one since. Worktrees are the dev
  // edition's.
  const loadArchived = () => void (__KAPTN_DEV__ && client.request({ t: "archives" }).then((m) => setArchived(m.archived), p.report));
  useEffect(loadArchived, []);
  const unarchive = (a: Archived) => void client.request({ t: "archivedremove", at: a.at }).then(() => setArchived((l) => l?.filter((x) => x.at !== a.at) ?? null), p.report);

  const who = (c: Conversation) => [agentName(p.agents, c.agent), p.accounts.find((a) => a.id === c.account)?.name].filter(Boolean).join(" · ");
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (all ?? []).filter((c) => {
    if (folder && folderKey(c.cwd) !== folder) return false;
    if (agent && c.agent !== agent) return false;
    const text = `${c.title} ${c.cwd} ${who(c)}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  useEffect(() => setSel(0), [q, folder, agent]);
  const agentsHere = [...new Set((all ?? []).map((c) => c.agent))];

  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => void list.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" }), [sel]);
  const resume = (c: Conversation | undefined) => c && p.onResume(c);
  const remove = (c: Conversation) => void client.request({ t: "sessiondelete", account: c.account, id: c.id }).then(() => setAll((l) => l?.filter((x) => x !== c) ?? null), p.report);
  const rowMenu = (e: React.MouseEvent | React.KeyboardEvent, c: Conversation) =>
    p.menu(e, [
      { label: "Continue", run: () => resume(c) },
      {
        label: "Delete conversation…",
        danger: true,
        run: () => p.confirm({ title: "Delete this conversation?", body: `"${c.title}" is deleted from ${agentName(p.agents, c.agent)}'s own history (${who(c)}). It can't be undone.`, action: "Delete", run: () => remove(c) }),
      },
    ]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") setSel((s) => Math.min(shown.length - 1, s + 1));
    else if (e.key === "ArrowUp") setSel((s) => Math.max(0, s - 1));
    else if (e.key === "Enter") resume(shown[sel]);
    else if (shown[sel] && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) rowMenu(e, shown[sel]);
    else return;
    e.preventDefault();
  };

  const today = startOfDay(Date.now());
  const empty = !all ? "Reading…" : !all.length ? "No conversations yet. Start an agent in a pane, and the conversation shows here." : "No conversation matches. Try other words, or another folder.";
  return (
    <Page title="Conversations" className="sessions" actions={<span className="page-note">Pick a conversation to continue it in a new tab, in the workspace of the conversation's folder. Right-click one to delete it.</span>}>
      <div className="vs">
        <FolderNav all={all} folder={folder} setFolder={setFolder} archivedOpen={archivedOpen} setArchivedOpen={(open) => (setArchivedOpen(open), open && loadArchived())} archived={archived} />
        {archivedOpen && <ArchivedList list={archived} today={today} onRestore={p.onRestore} onRemove={unarchive} openUrl={p.openUrl} />}
        <section className="sessions-body" hidden={archivedOpen}>
          <div className="sessions-bar">
            <input
              autoFocus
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
            {/* a box by hand: a listbox holds groups and options, not Box's section and heading */}
            {byDay(shown, today).map((g) => (
              <div key={g.name} role="group" aria-label={g.name} className="box">
                <div className="box-head" aria-hidden>
                  <span className="box-title">{g.name}</span>
                  <span className="box-count">{g.rows.length}</span>
                </div>
                {g.rows.map(([c, n]) => (
                  <div key={c.account + c.id} id={`${id}-${n}`} role="option" aria-selected={n === sel} className={"ses-row" + (n === sel ? " sel" : "")} onMouseEnter={() => setSel(n)} onMouseDown={(e) => e.preventDefault()} onClick={() => resume(c)} onContextMenu={(e) => rowMenu(e, c)}>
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
    </Page>
  );
}

/** The folders, newest first, to narrow to; then the archived worktrees (`archivedOpen`). */
function FolderNav({ all, folder, setFolder, archivedOpen, setArchivedOpen, archived }: { all: Conversation[] | null; folder?: string; setFolder: (f?: string) => void; archivedOpen: boolean; setArchivedOpen: (open: boolean) => void; archived: Archived[] | null }) {
  const pick = (f?: string) => (setFolder(f), setArchivedOpen(false));
  return (
    <nav className="vs-nav" aria-label="Folders">
      <button className={"nav-item" + (folder || archivedOpen ? "" : " on")} aria-current={!folder && !archivedOpen} onClick={() => pick(undefined)}>
        <span className="nav-name">All folders</span>
        <span className="nav-count">{all?.length ?? ""}</span>
      </button>
      {foldersOf(all ?? []).map(([k, f]) => (
        <button key={k} className={"nav-item" + (k === folder && !archivedOpen ? " on" : "")} aria-current={k === folder && !archivedOpen} title={f.cwd} onClick={() => pick(k)}>
          <span className="nav-name">{basename(f.cwd) || f.cwd}</span>
          <span className="nav-count">{f.n}</span>
          <span className="nav-sub">{shortPath(f.cwd)}</span>
        </button>
      ))}
      {__KAPTN_DEV__ && (
        <button className={"nav-item arch-nav" + (archivedOpen ? " on" : "")} aria-current={archivedOpen} onClick={() => setArchivedOpen(true)}>
          <span className="nav-name">Archived worktrees</span>
          <span className="nav-count">{archived?.length}</span>
          <span className="nav-sub">Archived once their pull request was done</span>
        </button>
      )}
    </nav>
  );
}

/** The worktrees archived, newest first: what each was, Restore (its worktree made again, its agent
 *  on its conversation), and Remove from list. */
function ArchivedList({ list, today, onRestore, onRemove, openUrl }: { list: Archived[] | null; today: number; onRestore: (a: Archived) => void; onRemove: (a: Archived) => void; openUrl: (url: string) => void }) {
  return (
    <section className="sessions-body ses-list" aria-label="Archived worktrees">
      {!list?.length && <p className="palette-none">{list ? "Nothing archived yet. kaptn archives a worktree once its pull request is merged and all its work is on GitHub." : "Reading…"}</p>}
      {list?.map((a) => (
        <div key={a.at} className="ses-row arch-row">
          <span className="ses-title" title={a.title}>
            {a.title}
          </span>
          <span className="ses-when">{when(a.at, today)}</span>
          <span className="ses-meta">
            <span className="mono" title={a.path}>
              {a.branch}
            </span>
            {a.workspace_name && ` · ${a.workspace_name}`}
            {a.pr && (
              <>
                {" · "}
                <button className="link" onClick={() => openUrl(a.pr)}>
                  {prName(a.pr)}
                </button>
              </>
            )}
          </span>
          <span className="arch-actions">
            <button className="btn" onClick={() => onRestore(a)}>
              Restore
            </button>
            <button className="btn" onClick={() => onRemove(a)}>
              Remove from list
            </button>
          </span>
        </div>
      ))}
    </section>
  );
}
