// Home: triage first. A greeting with how things stand, then boxes: what needs you, what's running,
// the branches in flight, conversations to continue, your recent folders; the Captain's current chat
// at the bottom, with a message box that opens the Captain view. Arrows move through the rows;
// Enter acts.
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, FolderOpen } from "lucide-react";
import { client, MAC } from "./client";
import { basename, type Workspace } from "./layout";
import { agentName, wsName, type Panes } from "./names";
import type { Account, Alert, CaptainEvent, Conversation, Event, Finished, Groups, Leftover, Listed, Project, RunInfo, Ship, Watch } from "./protocol";
import { approve, Ask, chatActions, Composer, fold, lastReply, pendingAsk, read, StateChip, turns, useKnown, type Acts, type AskItem, type ComposerProps, type Item, type Known } from "./chat";
import type { MenuItem } from "./widgets";
import { arrowRows, Box, Dot, NeedsAccount, Page } from "./widgets";
import { useLatest } from "./util";
import { ago, lasted, needsYou, plural, prName, shortBranch, shortPath } from "./format";

type Props = Pick<ComposerProps, "panes" | "agents" | "settings" | "report"> & {
  name: (id: number) => string;
  /** The workspace a pane is in, by name. */
  where: (id: number) => string;
  runs: Record<string, RunInfo>;
  /** None at all (a first run): the Captain's card leads to setting one up (`onSetUp`). */
  accounts: Account[];
  onSetUp: () => void;
  /** The workspace a recent folder's card opens, if it has one (else a new one). */
  opens: (path: string) => Workspace | undefined;
  log: Record<number, CaptainEvent[]>;
  allowed: Record<number, string[]>;
  setLog: (m: Event<"captainlog">) => void;
  threads: Listed[];
  loadThreads: () => void;
  /** The Captain's current chat (the window's), and the Captain view to show it in. */
  thread: number | null;
  setThread: (id: number | null) => void;
  onCaptain: () => void;
  /** Worktree panes' branches on GitHub. */
  ships: Record<number, Ship>;
  onProject: (path: string) => void;
  onPane: (id: number) => void;
  onRuns: () => void;
  onResume: (c: Conversation) => void;
  /** A worktree left behind (by its folder): its changes; merged back or deleted (`then`: once done). */
  onReview: (path: string) => void;
  onEndWorktree: (path: string, branch: string, merge: boolean, then: () => void) => void;
  /** A worktree whose pull request is done, archived (asked first when that loses work). */
  onArchive: (f: Finished, then: () => void) => void;
  /** Alerts until cleared, and the Captain's watches (useDaemon). */
  alerts: Alert[];
  watches: Watch[];
  /** The worktrees whose pull request is done (the daemon says each minute; `setFinished`: read again). */
  finished: Finished[];
  setFinished: (f: Finished[]) => void;
  openUrl: (url: string) => void;
  menu: (e: React.MouseEvent, items: MenuItem[]) => void;
  /** A note in the window's toast, with an Undo. */
  note: (text: string, undo: () => void) => void;
};

/** What Home reads once for its sections: the worktrees left behind, the projects and groups; and
 *  the current chat's events read (`items`), and what it asks on its card. */
type Shared = { trees: Leftover[]; reloadTrees: () => void; known: Known | null; setKnown: (k: Known) => void; knownFailed: boolean; loadKnown: () => void; now: number; items: Item[]; onCard?: AskItem };

export function Home(p: Props) {
  const [trees, reloadTrees] = useLeftovers(p.panes, p.setFinished, p.report);
  const [known, setKnown, knownFailed, loadKnown] = useKnown(p.report);
  const now = useNow();
  const id = p.thread;
  const items = useMemo(() => (id === null ? [] : read(p.log[id] ?? [])), [p.log, id]);
  // What the current chat asks is on the card, not again under Needs you.
  const onCard = p.threads.some((t) => t.id === id) ? pendingAsk(items) : undefined;
  const s: Shared = { trees, reloadTrees, known, setKnown, knownFailed, loadKnown, now, items, onCard };
  const needs = needsRows({ ...p, ...s });
  const running = runningRows({ ...p, ...s });
  const prs = Object.values(p.ships).filter((x) => x.pr && (x.pr_state ?? "open") === "open").length;
  return (
    <Page title="Home" className="home">
      <div className="home-body" onKeyDown={arrowRows("[data-row]")}>
        <Greeting working={running.length} needs={needs.length + (onCard ? 1 : 0)} prs={prs} now={now} />
        <Rows title="Needs you" tone="needs" rows={needs} empty={onCard ? "Nothing else needs you." : "Nothing needs you."} />
        <Alerts {...p} />
        <div className="home-grid">
          <Rows title="Running now" rows={running} limit={SIDE_ROWS} empty="Nothing running." />
          <Rows title="Branches in flight" rows={branchRows({ ...p, ...s })} limit={SIDE_ROWS} empty="No branches in flight. A pane opened in a new worktree shows its branch here." />
          <Continue onResume={p.onResume} report={p.report} />
        </div>
        <Folders {...p} {...s} />
        <Watches {...p} />
      </div>
      <CaptainCard {...p} {...s} />
    </Page>
  );
}

/** What happened that the user should know (alerts.rs), newest first, until cleared: a click goes to
 *  the chat or pane it's about, else (a flow run's) to the runs. None: no box. */
function Alerts({ alerts, setThread, onCaptain, onPane, onRuns, report }: Props) {
  if (!alerts.length) return null;
  const clear = (id?: number) => void client.request({ t: "alertclear", id }).catch(report);
  const go = (a: Alert) => (a.thread !== undefined ? (setThread(a.thread), onCaptain()) : a.pane !== undefined ? onPane(a.pane) : onRuns());
  const rows: Row[] = [...alerts].reverse().map((a) => ({ key: `al${a.id}`, state: "done", text: a.text, meta: ago(a.at), title: a.text, go: () => go(a), actions: [{ label: "Clear", run: () => clear(a.id) }] }));
  const all = (
    <button className="link home-all" onClick={() => clear()}>
      Clear all
    </button>
  );
  return <Rows title="Alerts" rows={rows} limit={SIDE_ROWS} empty="" action={all} />;
}

/** The Captain's watches: what each does and when; a click opens its chat. Set up from the chat. */
function Watches({ watches, setThread, onCaptain, report }: Props) {
  const set = (id: number, change: { paused?: boolean; remove?: boolean }) => void client.request({ t: "watchset", id, ...change }).catch(report);
  // As the daemon says it (watches.rs `when`).
  const when = (w: Watch) => (w.every ? `every ${w.every} minutes` : `each day at ${String(Math.floor(w.at! / 60)).padStart(2, "0")}:${String(w.at! % 60).padStart(2, "0")}`);
  const rows: Row[] = watches.map((w) => ({
    key: `w${w.id}`,
    state: w.paused ? undefined : "idle",
    text: w.text,
    meta: [when(w), w.paused ? "paused" : "", w.thread !== undefined ? `ran ${ago(w.last)}` : "not run yet"].filter(Boolean).join(" · "),
    title: w.thread !== undefined ? "Open its chat" : "It hasn't run yet",
    go: () => w.thread !== undefined && (setThread(w.thread), onCaptain()),
    actions: [
      { label: w.paused ? "Resume" : "Pause", run: () => set(w.id, { paused: !w.paused }) },
      { label: "Delete", run: () => set(w.id, { remove: true }) },
    ],
  }));
  return <Rows title="Watches" rows={rows} empty="No watches. Ask the Captain to keep an eye on something, like “every morning at 9, what needs doing in my projects”." />;
}

/** The boxes side by side show this many rows each (one height for all three: main.css), the rest
 *  behind "Show all". */
const SIDE_ROWS = 3;

/** Good morning, and how things stand: "3 working · 1 needs you · 2 PRs open". */
function Greeting({ working, needs, prs, now }: { working: number; needs: number; prs: number; now: number }) {
  const h = new Date(now).getHours();
  const hello = h >= 5 && h < 12 ? "Good morning" : h >= 12 && h < 18 ? "Good afternoon" : "Good evening";
  const said = [working && `${working} working`, needs && `${needs} ${needs === 1 ? "needs" : "need"} you`, prs && `${plural(prs, "PR")} open`].filter(Boolean).join(" · ");
  return (
    <div className="home-hello">
      <h2>{hello}</h2>
      <p>{said || "All quiet"}</p>
    </div>
  );
}

/** The time now, a minute at a time (how long things have been running). */
function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

// ---- the Captain ----

/** The current chat, at the bottom: its title and the Captain's last reply (or what it waits
 *  on you for), and the box to message it; sending opens the Captain view. */
function CaptainCard(p: Props & Shared) {
  const id = p.thread;
  const t = p.threads.find((x) => x.id === id);
  // Its events, read back once if this window has none yet.
  useEffect(() => {
    if (id !== null && !p.log[id]) client.request({ t: "captainthread", id }).then(p.setLog, p.report);
  }, [id]);
  const { busy, state, send, stop } = chatActions(id, t, p.panes, p.report, (thread) => (p.setThread(thread), p.loadThreads(), p.onCaptain()));
  return (
    <section className="home-dock home-captain" aria-label="Captain">
      <div className="home-dock-box">
        <header className="home-captain-head">
          <h2 className="box-title">Captain</h2>
          {t && (
            <span className="home-captain-thread" title={t.title}>
              {t.title}
            </span>
          )}
          <StateChip state={state} />
          <span className="grow" />
          <button className="link" onClick={p.onCaptain}>
            {t ? "Open chat" : "Open the Captain"}
          </button>
        </header>
        {t ? <Said items={p.items} busy={busy} ask={p.onCard} acts={{ open: p.openUrl, approve: approve(p.report), revoke: () => undefined }} /> : <NoChat {...p} />}
        <Composer {...p} known={p.known} locked={t?.agent} busy={busy} onSend={send} onStop={stop} />
      </div>
    </section>
  );
}

/** The chat as it stands: the Captain's last reply, or what it asks. */
function Said({ items, busy, ask, acts }: { items: Item[]; busy: boolean; ask?: AskItem; acts: Acts }) {
  const reply = lastReply(turns(fold(items)), busy);
  return (
    <div className="home-said">
      {ask ? (
        <Ask key={ask.id} item={ask} acts={acts} />
      ) : (
        <p className="home-said-text" title={reply}>
          {busy ? "Working on it…" : reply || "No reply yet."}
        </p>
      )}
    </div>
  );
}

/** No chat yet: what the Captain is for (or, with no account, the way to set one up). */
function NoChat({ agents, accounts, onSetUp }: Pick<Props, "agents" | "accounts" | "onSetUp">) {
  if (agents.length > 0 && !accounts.length) return <NeedsAccount who="The Captain" className="home-captain-none" onSetUp={onSetUp} />;
  return <p className="home-captain-none">The Captain runs kaptn for you: ask it to look into a project, or to get agents working on something.</p>;
}

// ---- the rows ----

/** A row: its mark, what it is, a detail after it; a click goes to it. `actions`: buttons beside it. */
export type Row = { key: string; state?: string; text: string; meta?: string; title?: string; mono?: boolean; go: () => void; actions?: { label: string; run: () => void }[] };

/** The row beside `from`'s (after it, else before): where the keyboard goes when its row may go. */
const nextRow = (from: HTMLElement) => {
  const line = from.closest(".box-line");
  return (line?.nextElementSibling ?? line?.previousElementSibling)?.querySelector<HTMLElement>("[data-row]");
};

/** A box of rows, their count in its strip; `empty`: what it says with none. `limit`: at most that
 *  many shown, the rest behind "Show all". */
export function Rows({ title, rows, empty, tone, limit, action }: { title: string; rows: Row[]; empty: string; tone?: "needs"; limit?: number; action?: React.ReactNode }) {
  const [all, setAll] = useState(false);
  const more = limit !== undefined && rows.length > limit;
  const toggle = more && (
    <button className="link home-all" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? "Show fewer" : `Show all ${rows.length}`} <ChevronDown size={13} aria-hidden />
    </button>
  );
  return (
    <Box title={title} count={rows.length} tone={rows.length ? tone : undefined} action={(toggle || action) && <>{toggle}{action}</>}>
      {rows.length ? (
        <div className="box-rows">
          {(more && !all ? rows.slice(0, limit) : rows).map((r, i) => (
            <div key={r.key} className="box-line">
              <button className="box-row" data-row tabIndex={i ? -1 : 0} onClick={r.go} title={r.title}>
                <span className="dot-slot">
                  <Dot state={r.state} />
                </span>
                <span className={"box-row-text" + (r.mono ? " mono" : "")} title={r.text}>
                  {r.text}
                </span>
                {r.meta && (
                  <span className="box-row-meta" title={r.meta}>
                    {r.meta}
                  </span>
                )}
              </button>
              {r.actions?.map((a) => (
                <button key={a.label} className="btn" onClick={(e) => (nextRow(e.currentTarget)?.focus(), a.run())}>
                  {a.label}
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <p className="box-empty">{empty}</p>
      )}
    </Box>
  );
}

/** The panes' worktrees left behind, and those whose pull request is done (`setFinished`), read
 *  again as worktree panes come and go (one closing may leave one). A PR merged on GitHub: the
 *  daemon says so (`finished`). */
function useLeftovers(panes: Panes, setFinished: (f: Finished[]) => void, report: (e: Error) => void) {
  const [trees, setTrees] = useState<Leftover[]>([]);
  const load = () => {
    client.request({ t: "worktrees" }).then((m) => setTrees(m.worktrees), report);
    client.request({ t: "finished" }).then((m) => setFinished(m.worktrees), report);
  };
  useEffect(load, [Object.keys(panes).filter((id) => panes[+id].worktree).join()]);
  return [trees, load] as const;
}

const ahead = (w: Leftover) => [w.commits && `${plural(w.commits, "commit")} ahead`, w.changed && `${plural(w.changed, "file")} not committed`].filter(Boolean).join(", ");

/** A worktree left behind: a click reviews it; Merge, or Delete (asked first). */
function treeRow(w: Leftover, p: Pick<Props, "onReview" | "onEndWorktree">, reload: () => void): Row {
  const end = (merge: boolean) => p.onEndWorktree(w.path, w.branch, merge, reload);
  return {
    key: `w${w.path}`,
    state: "needs",
    text: `${w.branch} in ${basename(w.repo)} was left behind`,
    meta: ahead(w) || "nothing new",
    title: `${w.path}. Click to review its changes.`,
    go: () => p.onReview(w.path),
    actions: [
      { label: "Merge", run: () => end(true) },
      { label: "Delete…", run: () => end(false) },
    ],
  };
}

/** What removing a worktree would lose: "2 unpushed commits, 1 uncommitted file" ("": nothing). */
export const unsaved = (f: Finished) => [f.unpushed && plural(f.unpushed, "unpushed commit"), f.changed && plural(f.changed, "uncommitted file")].filter(Boolean).join(", ");

/** A worktree whose pull request is done, that kaptn didn't archive by itself: Archive, or Keep it
 *  (not asked about again). */
function finishedRow(f: Finished, p: Pick<Props, "name" | "onPane" | "onReview" | "onArchive" | "report">, reload: () => void): Row {
  const lost = unsaved(f);
  const who = f.pane === null ? shortBranch(f.branch) : p.name(f.pane);
  const keep = () => void client.request({ t: "prkeep", pr: f.pr }).then(reload, p.report);
  return {
    key: `f${f.path}`,
    state: "needs",
    text: `${prName(f.pr)} ${f.merged ? "merged" : "closed"}${lost ? ` · ${who} has ${lost}` : ""}`,
    meta: f.branch,
    title: `${f.path}. Click to ${f.pane === null ? "review its changes" : "go to its pane"}.`,
    go: () => (f.pane === null ? p.onReview(f.path) : p.onPane(f.pane)),
    actions: [
      { label: lost ? "Archive…" : "Archive", run: () => p.onArchive(f, reload) },
      { label: "Keep", run: keep },
    ],
  };
}

/** What waits for the user: what the Captain asks, panes that ask or are out of usage, flows
 *  waiting, worktrees whose pull request is done, worktrees left behind. */
function needsRows({ panes, runs, threads, onCard, onRuns, setThread, onCaptain, trees, finished, reloadTrees, ...p }: Props & Shared): Row[] {
  const { name, onPane } = p;
  // What the current chat asks is on the Captain's card above, with its buttons.
  const asks = threads.flatMap((t) => t.asks.filter((a) => a.id !== onCard?.id).map((a) => ({ thread: t.id, ...a })));
  const rows: Row[] = asks.map(({ thread, id, what }) => ({ key: `a${id}`, state: "needs", text: `The Captain asks: ${what}?`, go: () => (setThread(thread), onCaptain()) }));
  const waiting = needsYou(panes, runs);
  for (const [id, x] of waiting.panes) rows.push({ key: `n${id}`, state: "needs", text: `${name(+id)} needs you`, meta: x.asking, go: () => onPane(+id) });
  for (const [id, x] of Object.entries(panes)) {
    if (x.switch_to || x.resume_at) rows.push({ key: `l${id}`, state: "needs", text: `${name(+id)} is out of usage`, go: () => onPane(+id) });
  }
  for (const r of waiting.runs) rows.push({ key: `r${r.id}`, state: "needs", text: `Flow ${r.flow} waits for you`, go: onRuns });
  const done = finished.map((f) => finishedRow(f, p, reloadTrees));
  const left = trees.filter((w) => !finished.some((f) => f.path === w.path)).map((w) => treeRow(w, p, reloadTrees));
  return [...rows, ...done, ...left];
}

/** A pane's name with its agent's before it, unless it starts with it already ("Claude · work"). */
const withAgent = (agent: string, name: string) => (name.startsWith(agent) ? name : `${agent} · ${name}`);

/** Every pane working, in every workspace, and the flow runs going. */
function runningRows({ panes, name, where, agents, runs, onPane, onRuns, now }: Props & Shared): Row[] {
  const rows: Row[] = Object.entries(panes)
    .filter(([, x]) => x.state === "working")
    .map(([id, x]) => ({
      key: `p${id}`,
      state: "working",
      text: withAgent(x.agent ? agentName(agents, x.agent) : "Shell", name(+id)),
      meta: [where(+id), x.since && lasted(x.since, now)].filter(Boolean).join(" · "),
      go: () => onPane(+id),
    }));
  for (const r of Object.values(runs).filter((r) => !r.ended)) {
    const done = r.nodes.filter((n) => n.state === "done" || n.state === "skipped").length;
    rows.push({ key: `r${r.id}`, state: "working", text: `Flow ${r.flow}`, meta: `step ${Math.min(done + 1, r.nodes.length)} of ${r.nodes.length}`, go: onRuns });
  }
  return rows;
}

const CI_NAME = { pending: "CI running", passing: "CI passed", failing: "CI failed" } as const;

/** The branches being worked on: each worktree pane's (its pull request and CI, when GitHub has
 *  them). Those left behind are under Needs you. */
function branchRows({ panes, name, ships, onPane, openUrl }: Props & Shared): Row[] {
  return Object.entries(panes).flatMap(([id, x]) => {
    if (!x.worktree) return [];
    const ship = ships[+id];
    const pr = ship?.pr;
    return [
      {
        key: `b${id}`,
        state: x.state === "idle" ? undefined : x.state,
        text: x.worktree,
        mono: true,
        meta: [name(+id), pr ? `pull request ${ship.pr_state ?? "open"}` : "", ship?.ci ? CI_NAME[ship.ci.state] : ""].filter(Boolean).join(" · "),
        go: () => onPane(+id),
        actions: pr ? [{ label: "View PR", run: () => openUrl(pr) }] : undefined,
      },
    ];
  });
}

/** The last few conversations of every account, to continue (as the Conversations view does). */
function Continue({ onResume, report }: Pick<Props, "onResume" | "report">) {
  const [list, setList] = useState<Conversation[] | "failed" | null>(null);
  const load = () => (setList(null), void client.request({ t: "sessions" }).then((m) => setList(m.sessions.slice(0, 10)), (e) => (setList("failed"), report(e))));
  useEffect(load, []);
  if (!Array.isArray(list))
    return (
      <Box title="Continue">{list ? <Failed what="Couldn't read your conversations." retry={load} /> : <p className="box-empty">Reading your conversations…</p>}</Box>
    );
  const rows: Row[] = list.map((c) => ({ key: c.id, text: c.title, meta: [basename(c.cwd), ago(c.updated)].filter(Boolean).join(" · "), title: `${c.cwd}. Click to continue it in a new tab.`, go: () => onResume(c) }));
  return <Rows title="Continue" rows={rows} limit={SIDE_ROWS} empty="No past conversations yet." />;
}

/** A section that couldn't be read: what failed, and a way to try again. */
function Failed({ what, retry }: { what: string; retry: () => void }) {
  return (
    <p className="box-empty">
      {what}{" "}
      <button className="link" onClick={retry}>
        Try again
      </button>
    </p>
  );
}

// ---- recent folders ----

const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();

/** The recent folders, a row of names; "All folders" opens them all as cards, with their groups (a
 *  card's right-click adds it to one, or hides it). */
function Folders(p: Props & Shared) {
  const { known, setKnown, report, note, menu, onProject } = p;
  const groups = known?.groups ?? { groups: [], hidden: [] };
  const [all, setAll] = useState(false);
  const save = (g: Groups) => client.request({ t: "projectssave", groups: g }).then(setKnown, report);
  const inGroup = (name: string, path: string, add: boolean) =>
    save({ ...groups, groups: groups.groups.map((g) => (g.name !== name ? g : { ...g, folders: add ? [...g.folders, path] : g.folders.filter((f) => !samePath(f, path)) })) });
  // A project in a group by one of its root folders can't leave it on its own: only those picked by hand.
  const groupItems = (pr: Project): MenuItem[] =>
    groups.groups.flatMap((g) => {
      if (!pr.groups.includes(g.name)) return [{ label: `Add to ${g.name}`, run: () => void inGroup(g.name, pr.path, true) }];
      return g.folders.some((f) => samePath(f, pr.path)) ? [{ label: `Remove from ${g.name}`, run: () => void inGroup(g.name, pr.path, false) }] : [];
    });
  // The groups as they are by then (another change may have come in between).
  const unhide = useLatest((path: string) => void save({ ...groups, hidden: groups.hidden.filter((h) => !samePath(h, path)) }));
  const hide = (path: string) => {
    void save({ ...groups, hidden: [...groups.hidden, path] });
    note(`Hid ${basename(path)}`, () => unhide(path));
  };
  const folderMenu = (e: React.MouseEvent, pr: Project) =>
    menu(e, [
      { label: "Open", run: () => onProject(pr.path) },
      { label: MAC ? "Open in Finder" : "Open in File Explorer", run: () => void client.request({ t: "openfolder", path: pr.path }).catch(report) },
      ...groupItems(pr),
      { label: "Hide", danger: true, run: () => hide(pr.path) },
    ]);
  const projects = known?.projects;
  return (
    <Box
      title="Recent folders"
      action={
        <button className="link home-all" aria-expanded={all} onClick={() => setAll(!all)}>
          All folders <ChevronDown size={13} aria-hidden />
        </button>
      }
    >
      {!projects && (p.knownFailed ? <Failed what="Couldn't read your folders." retry={p.loadKnown} /> : <p className="box-empty">Reading your folders…</p>)}
      {projects && !projects.length && <p className="box-empty">No folders yet. Open a workspace on a folder, and the folder shows here.</p>}
      {!all && (
        <div className="home-folders">
          {[...(projects ?? [])]
            .sort((a, b) => b.updated - a.updated)
            .slice(0, 8)
            .map((pr, i) => (
              <button key={pr.path} className="chip home-folder" data-row tabIndex={i ? -1 : 0} data-path={pr.path} title={`${pr.path}\nRight-click for more`} onClick={() => onProject(pr.path)} onContextMenu={(e) => (e.preventDefault(), folderMenu(e, pr))}>
                {basename(pr.path)}
                {pr.needs > 0 && <Dot state="needs" />}
              </button>
            ))}
        </div>
      )}
      {all && <AllFolders {...p} groups={groups} save={save} folderMenu={folderMenu} unhide={unhide} />}
    </Box>
  );
}

/** Every recent folder as a card, by group: a group picked, or a new one named. */
function AllFolders({ known, groups, save, folderMenu, unhide, menu, agents, onProject, opens }: Props & Shared & { groups: Groups; save: (g: Groups) => void; folderMenu: (e: React.MouseEvent, pr: Project) => void; unhide: (path: string) => void }) {
  const [group, setGroup] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const hiddenMenu = (e: React.MouseEvent) => menu(e, groups.hidden.map((path) => ({ label: `Show ${basename(path)}`, run: () => unhide(path) })));
  const shown = (known?.projects ?? []).filter((pr) => !group || pr.groups.includes(group));
  return (
    <>
      <div className="chips" role="group" aria-label="Groups">
        {[null, ...groups.groups.map((g) => g.name)].map((g) => (
          <button key={g ?? ""} className="chip" aria-pressed={group === g} onClick={() => setGroup(g)}>
            {g ?? "All"}
          </button>
        ))}
        {naming ? (
          <input
            className="chip-input"
            aria-label="New group's name"
            autoFocus
            onBlur={() => setNaming(false)}
            onKeyDown={(e) => {
              const name = e.currentTarget.value.trim();
              if (e.key === "Escape") setNaming(false);
              if (e.key !== "Enter" || !name) return;
              setNaming(false);
              void save({ ...groups, groups: [...groups.groups, { name, roots: [], folders: [] }] });
            }}
          />
        ) : (
          <button className="chip" onClick={() => setNaming(true)} title="Make a group of projects. Add a project to the group from the card's right-click menu.">
            + Group
          </button>
        )}
        {groups.hidden.length > 0 && (
          <button className="chip" aria-haspopup="menu" title="Projects you hid. Pick one to show it again." onClick={hiddenMenu}>
            Hidden ({groups.hidden.length})
          </button>
        )}
      </div>
      {group && !shown.length && <p className="box-empty">No projects in {group} yet. Add one from a card's right-click menu.</p>}
      <div className="recent">
        {shown.map((pr, i) => (
          <button key={pr.path} className="project" data-row tabIndex={i ? -1 : 0} data-path={pr.path} onClick={() => onProject(pr.path)} onContextMenu={(e) => (e.preventDefault(), folderMenu(e, pr))} title={pr.path}>
            <span className="project-name">
              <FolderOpen size={14} aria-hidden /> {basename(pr.path)}
              {pr.needs > 0 && <Dot state="needs" />}
            </span>
            <span className="project-path">{shortPath(pr.path)}</span>
            <span className="project-meta">{[ago(pr.updated), pr.branch, pr.panes ? `${pr.panes} open` : "", pr.agents.map((a) => agentName(agents, a)).join(", ")].filter(Boolean).join(" · ")}</span>
            <span className="project-opens">{opens(pr.path) ? `Opens workspace ${wsName(opens(pr.path)!)}` : "Opens a new workspace"}</span>
          </button>
        ))}
      </div>
    </>
  );
}
