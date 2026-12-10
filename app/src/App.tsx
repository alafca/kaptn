// The window: wires the daemon, the layout and the keyboard to the sidebar, tabs and panes.
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { X } from "lucide-react";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { client, MAC } from "./client";
import { terminals } from "./terminals";
import { chordMatches, commands, type Command, type Main } from "./commands";
import { activeTab, activeWs, basename, sameDir, within, cyclePane, cycleTab, cycleWorkspace, focused, leaves, mapTab, mapWs, mergeTab, move, namePane, newWorkspace, norm, place, placed, placeNew, reveal, unplaced, setRatio, swap, withoutTab, withoutWorkspace, type Layout, type Tab, type Workspace } from "./layout";
import { agentName, paneInfo, paneName, tabName, wsName, type Panes } from "./names";
import { Confirm, ContextMenu, Keys, Page, Palette, type Confirmation, type Item, type MenuItem } from "./widgets";
import { HelperPane, nearestPane, SplitView, useFileDrop, usePaneDrag, useShips, type Zone } from "./Panes";
import { Settings, type Section, type Signable } from "./Settings";
import type { Account, Agent, Alert, Archived, CaptainEvent, Conversation, Finished, Issue, PaneState, Project, RunInfo, Target } from "./protocol";
import { Home, unsaved } from "./Home";
import { ago, archivedNote, isHome, needsYou as waiting, shortPath } from "./format";
import { remember, type Picked } from "./picks";
import { point, pointEnds, selecting } from "./nav";
import { Captain } from "./Captain";
import { helping, stateOf, useSeen, type ThreadState } from "./chat";
import { Sidebar } from "./Sidebar";
import { TabBar } from "./TabBar";
import { applyUi, themeById, THEMES } from "./themes";
import { useDaemon, type Status } from "./useDaemon";
import { useLayout } from "./useLayout";
import { Usage } from "./Usage";
import { Memory } from "./Memory";
import { Conversations } from "./Sessions";
import { Issues } from "./Issues";
import { Review } from "./Review";
import { Runs } from "./Runs";
import { Notepad, NotesSheet, WS_HINT } from "./Notepad";
// Flows (and React Flow, a third of the code) load when one is first shown.
const FlowFactory = lazy(() => import("./FlowEditor").then((m) => ({ default: m.FlowFactory })));
const FlowPane = lazy(() => import("./FlowPane").then((m) => ({ default: m.FlowPane })));
const ChangesPane = lazy(() => import("./ChangesPane").then((m) => ({ default: m.ChangesPane })));
const FilesPane = lazy(() => import("./FilesPane").then((m) => ({ default: m.FilesPane })));
const FlowPicker = lazy(() => import("./FlowPane").then((m) => ({ default: m.FlowPicker })));
import { isDirty, sameFile, type FlowView } from "./flowModel";
import { isPlain, isSide, notesOf, ofSide, sideOf, type SideKind } from "./sideViews";
import { store, stored, useLatest, useStoredFlag } from "./util";

/** What the new-pane picker remembers of a place (picks.ts), newest first. */
function storedPicks(place: string): Picked[] {
  try {
    const list: unknown = JSON.parse(stored(`picks:${norm(place)}`, "[]"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** One picker row: the shell, or an agent with one of its accounts (none = the agent's default config).
 *  A conversation resumed: its folder and id. */
/** `issue`: an issue of the folder's repository to work on, in a worktree of its own (trackers.rs). */
/** `cmd`: a terminal picked (its program), not the default shell. */
type Choice = { label: string; agent?: string; account?: string; cwd?: string; session?: string; worktree?: boolean; issue?: number; cmd?: string[] };

type Modal =
  | { title: string; items: Item[]; start?: number; filter?: boolean }
  | { commands: true }
  | { settings: true; section?: Section }
  /** The changes of a worktree left behind (its folder; its pane is gone). */
  | { review: string }
  | { flows: (id: number) => void }
  | { confirm: Confirmation }
  /** A workspace's notepad (its id). */
  | { notes: string }
  | null;
type Menu = { x: number; y: number; items: MenuItem[] } | null;
type Renaming = { kind: "ws" | "tab" | "pane"; id: string } | null;

/** What a new pane is for, beyond its agent: a worktree of its own; an issue (in one too); a folder. */
type Opts = Pick<Choice, "worktree" | "issue" | "cwd">;
const FLOW_TABS = [
  ["design", "Design"],
  ["runs", "Runs"],
] as const;

async function mayNotify() {
  return (await isPermissionGranted()) || (await requestPermission()) === "granted";
}

/** An agent needs you or finished, and you're not looking at it. */
const away = (l: Layout | null, id: number, state: PaneState) => (state === "needs" || state === "done") && !(document.hasFocus() && l && focused(l) === id);

/** Desktop notification of that. */
async function notify(name: string, state: PaneState) {
  if (await mayNotify()) sendNotification({ title: state === "needs" ? `${name} needs you` : `${name} is done`, body: "kaptn" });
}

/** A short two-note chime, made here: no sound file to ship. */
function chime() {
  const ctx = new AudioContext();
  [660, 880].forEach((hz, i) => {
    const [osc, gain] = [ctx.createOscillator(), ctx.createGain()];
    const t = ctx.currentTime + i * 0.12;
    osc.frequency.value = hz;
    gain.gain.setValueAtTime(0.15, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.25);
  });
  setTimeout(() => void ctx.close(), 600);
}

/** Bottom right: that kaptn was updated while its daemon ran (the old build serves this window until
 *  it restarts), and under it a note or a failure, which a click closes. The note's live region is
 *  always there, so a screen reader hears each new text. */
function Toasts({ stale, status, onClose }: { stale: boolean; status: Status; onClose: () => void }) {
  return (
    <div className="toasts">
      {stale && (
        <div className="status update" role="status">
          kaptn was updated. Restart it to finish; agents pick up their conversations again.
          <button className="btn" onClick={() => client.restart()}>
            Restart now
          </button>
        </div>
      )}
      <div role={status?.kind === "error" ? "alert" : "status"}>
        {status && (
          <div className={"status" + (status.kind === "error" ? " error" : "")} onClick={onClose}>
            {status.text}
            {status.undo && (
              <button className="btn" onClick={status.undo}>
                Undo
              </button>
            )}
            <button className="x" aria-label="Dismiss">
              <X size={14} aria-hidden />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Showing `v` in the factory, where `cur` is open, is showing it as it is: the same file (not a
 *  new flow, nor a draft brought along). */
const opensAs = (cur: FlowView, v: FlowView) => !!v.file && !v.draft && sameFile(cur, v);

/** A menu's "Move left / right" for an item in a list (what dragging it does), where it can move. */
function moveItems(list: { id: string }[], item: { id: string }, back: string, on: string, move: (from: number, to: number) => void): MenuItem[] {
  const i = list.findIndex((x) => x.id === item.id);
  return [...(i > 0 ? [{ label: back, run: () => move(i, i - 1) }] : []), ...(i < list.length - 1 ? [{ label: on, run: () => move(i, i + 1) }] : [])];
}

/** Where a context menu opens: at the pointer, or under the row when opened from the keyboard (a
 *  click from the keyboard has no pointer: 0, 0). Keeps the browser's own menu away. */
const at = (e: React.MouseEvent | React.KeyboardEvent) => {
  e.preventDefault();
  e.stopPropagation();
  if ("clientX" in e && (e.clientX || e.clientY)) return { x: e.clientX, y: e.clientY };
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  return { x: r.left, y: r.bottom };
};

/** The keyboard to a pane: its terminal, or what a view draws there (a flow pane's graph). */
function focusKeys(id: number) {
  if (!terminals.focus(id)) document.querySelector<HTMLElement>(`[data-pane="${id}"] .view-body > [tabindex], [data-pane="${id}"] .view-body textarea`)?.focus();
}

/** Once the layout first comes: Home, if no workspace has a pane. */
function useStartHome(layout: Layout | null, home: () => void) {
  const started = useRef(false);
  useEffect(() => {
    if (!layout || started.current) return;
    started.current = true;
    if (!layout.workspaces.some((w) => w.tabs.some((t) => t.root))) home();
  }, [layout, home]);
}

/** A main view's first control (the designer itself), past its own list (the pointer's). */
const PAGE_STOP = ".page-body .factory, .page-body input, .page-body button:not(.vs-nav *), .page-body textarea";
/** F6's areas, in order: where each one puts the keyboard (the stage: the focused pane). */
const AREAS: [string, string][] = [
  [".sidebar", ".sidebar .workspace.active, .sidebar .action.on"],
  [".tabs", ".tabs .tab.active .tab-label"],
  [".stage", ""],
  [".page", PAGE_STOP],
];

/** The focused pane gets the keyboard (unless a pop-up has it), and looking at it while it's done
 *  acknowledges it: done → idle. */
function useFocusedPane(tab: Tab | null, panes: Panes, popup: boolean) {
  const id = tab?.focus;
  const state = id !== undefined ? panes[id]?.state : undefined;
  useEffect(() => {
    const ack = () => id !== undefined && state === "done" && document.hasFocus() && client.send({ t: "seen", id });
    ack();
    window.addEventListener("focus", ack);
    return () => window.removeEventListener("focus", ack);
  }, [id, state]);
  useEffect(() => {
    if (popup || id === undefined) return;
    // A workspace or tab walked to with the keyboard keeps it (the mouse's clicks don't show focus),
    // as when the pointer, run from the palette, gets there just before.
    setTimeout(() => {
      const a = document.activeElement;
      if (!(a?.closest(".sidebar, .tabs") && a.matches(":focus-visible"))) focusKeys(id);
    }, 0);
  }, [tab?.id, id, popup]);
}

/** The sidebar's marks: the Captain's (`chats`: each chat's state; one asking, working, or done
 *  since seen), and Home's when something needs the user. */
function sidebarMarks(chats: ThreadState[], panes: Panes, runs: Record<string, RunInfo>) {
  const captainMark = (["needs", "working", "done"] as const).find((s) => chats.includes(s));
  const w = waiting(panes, runs);
  const needsYou = chats.includes("needs") || w.panes.length > 0 || w.runs.length > 0;
  return { captainMark, needsYou };
}

export default function App() {
  const { layout, ref, update, replace } = useLayout();
  const [said, setSaid] = useState("");
  const onState = useLatest((id: number, state: PaneState) => {
    // Screen readers hear it, wherever the agent is (a sound and a notification are opt-in).
    if (state === "needs" || state === "done") setSaid(`${paneName(ref.current, panes, id)} ${state === "needs" ? "needs you" : "is done"}`);
    if (!away(ref.current, id, state)) return;
    if (settings?.notifications) void notify(paneName(ref.current, panes, id), state);
    if (settings?.sound) chime();
  });
  // The Captain asks for something while you're not looking at it: a notification, as for panes.
  const onCaptain = useLatest((_thread: number, e: CaptainEvent) => {
    if (e.type !== "kaptn_approval" || (document.hasFocus() && main === "captain")) return;
    if (settings?.notifications) void mayNotify().then((ok) => ok && sendNotification({ title: "The Captain asks", body: String(e.what) }));
    if (settings?.sound) chime();
  });
  const { panes, setPanes, agentInfo, setAgentInfo, settings, status, setStatus, stale, exitWaiters, runs, captainLog, captainAllowed, setCaptainLog, threads, setThreads, finished, setFinished, alerts, watches, notes } = useDaemon(replace, onState, onCaptain);
  // A new alert while you're not on Home: a notification (those there when the window opened aren't new).
  // The public edition has no Home: the newest shows in the status line too.
  const alerted = useRef<number | null>(null);
  const announce = (fresh: Alert[]) => {
    if (!__KAPTN_DEV__) setStatus(fresh[fresh.length - 1].text);
    if (document.hasFocus() && main === "home") return;
    if (settings?.notifications) void mayNotify().then((ok) => ok && fresh.forEach((a) => sendNotification({ title: "kaptn", body: a.text })));
    if (settings?.sound) chime();
  };
  useEffect(() => {
    if (!alerts) return;
    const fresh = alerted.current === null ? [] : alerts.filter((a) => a.id > alerted.current!);
    alerted.current = Math.max(alerted.current ?? 0, ...alerts.map((a) => a.id));
    if (fresh.length) announce(fresh);
  }, [alerts]);
  // The Captain's chat open: the window's, kept across restarts.
  const [captainThread, setThreadState] = useState<number | null>(() => Number(stored("captain-thread", "")) || null);
  const setCaptainThread = (id: number | null) => (setThreadState(id), store("captain-thread", id === null ? "" : String(id)));
  /** The Captain's agent shown beside its chat, if one is. */
  const [captainPane, setCaptainPane] = useState<number | null>(null);
  const loadThreads = () => void client.request({ t: "captainthreads" }).then((m) => setThreads(m.threads), (e) => setStatus(e.message));
  const [seen, markSeen] = useSeen();
  const [modal, setModalState] = useState<Modal>(null);
  // Bumped per modal, so a list that replaces another starts fresh (no leftover filter text or selection).
  const [modalKey, setModalKey] = useState(0);
  /** Open recent's last list, to show at once. */
  const recent = useRef<Project[] | null>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const [renaming, setRenaming] = useState<Renaming>(null);
  const [theme, setTheme] = useState(stored("theme", "dark"));
  const [textSize, setTextSize] = useState(stored("text-size", "100"));
  const [narrow, toggleSidebar] = useStoredFlag("sidebar", "narrow");
  // The Captain's menu of chats, open (its shortcut opens the view too).
  const [captainListOpen, setCaptainListOpen] = useState(false);
  const toggleCaptainList = () => setCaptainListOpen((o) => !o);
  const closeCaptainList = useCallback(() => setCaptainListOpen(false), []);
  // A main view (Home, Flows…) fills the window instead of the tabs (this window's; the designer's
  // draft is the layout's). The dev edition starts on Home when no workspace has a pane.
  const [main, setMain] = useState<Main>(null);
  const [flowsTab, setFlowsTab] = useState<"design" | "runs">("design");
  /** A main view shown; "runs": Flows, on its Runs tab. */
  const go = (to: Exclude<Main, null> | "runs") => {
    if (to === "runs") setFlowsTab("runs");
    setMain(to === "runs" ? "flows" : to);
  };
  useStartHome(layout, () => __KAPTN_DEV__ && setMain("home"));
  // Bumped when a flow is saved: lists of flows, and panes showing one, read them again.
  const [flowsSaved, setFlowsSaved] = useState(0);

  const setModal = (m: Modal) => {
    setModalKey((k) => k + 1);
    setModalState(m);
  };
  /** Shows a failed request in the status toast; resolves to null so callers can bail out. */
  const report = (e: Error) => (setStatus(e.message), null);

  // ---- panes ----

  /** Where picks are remembered: the workspace (a `cd` moves its folder, not its picks) and its folder
   *  (they outlive a workspace closed and opened again); or a folder asked for (`cwd`). */
  const pickPlaces = (cwd?: string) => {
    const w = activeWs(ref.current!);
    return cwd ? [cwd] : [w.id, w.path].filter(Boolean);
  };
  /** The picks of the first of `places` that has any. */
  const picksAt = (places: string[]) => places.map(storedPicks).find((l) => l.length) ?? [];
  /** New pane picker: the last few picked in this folder (a terminal, an agent with its account:
   *  picks.ts), then the shell, then each agent that has an account (set up in settings). An agent
   *  with several accounts asks a second time: which account. Enter takes the first row. */
  const pickAgent = (title: string, then: (id: number) => void, o: Opts = {}) => {
    const { agents, accounts } = agentInfo;
    const ready = agents.filter((a) => accounts.some((x) => x.agent === a.id));
    const worktree = !!o.worktree || o.issue !== undefined;
    // Those that can still start: an account not removed since; no terminal for an issue.
    const picks = picksAt(pickPlaces(o.cwd)).filter((p) => (p.cmd ? o.issue === undefined : accounts.some((x) => x.id === p.account)));
    const shown = (p: Picked) => (p.cmd ? p.name : `${p.name} · ${accounts.find((x) => x.id === p.account)?.name}`);
    const again = (p: Picked) => runAgent({ label: p.name, agent: p.agent, account: p.account, cmd: p.cmd, ...o }, then);
    const rest: Item[] = [
      ...(o.issue !== undefined ? [] : [{ label: "Terminal…", hint: "PowerShell, cmd… (those installed here)", run: () => pickTerminal(then, worktree) }]),
      ...(worktree || !__KAPTN_DEV__ ? [] : [{ label: "Flow pane", hint: "A team of agents on one task", run: () => setModal({ flows: then }) }]),
      ...ready.map((a) => {
        const mine = accounts.filter((x) => x.agent === a.id);
        return {
          label: a.name,
          hint: mine.length === 1 ? mine[0].name : `${mine.length} accounts`,
          run: () => (mine.length === 1 ? runAgent({ label: a.name, agent: a.id, account: mine[0].id, ...o }, then) : pickAccount(a, mine, then, o)),
        };
      }),
      // No agent set up yet: where to (with some, Settings has them).
      ...(ready.length ? [] : [{ label: "Set up an agent account", hint: "Settings", run: () => setModal({ settings: true, section: "accounts" }) }]),
    ];
    // Nothing picked here yet: just the list.
    if (!picks.length) return setModal({ title, items: rest, start: 0 });
    const top: Item[] = picks.slice(0, 4).map((p) => ({ label: shown(p), hint: p.cmd ? p.cmd.join(" ") : "Agent", group: "Recent", run: () => again(p) }));
    setModal({ title, items: [...top, ...rest.map((i) => ({ ...i, group: "Everything" }))], start: 0 });
  };
  /** The terminals installed here (the daemon looks), to run one in the new pane: the one last picked
   *  in this folder first, marked. */
  const pickTerminal = (then: (id: number) => void, worktree: boolean) =>
    void client.request({ t: "shells" }).then(({ shells }) => {
      const last = picksAt(pickPlaces()).find((p) => p.cmd)?.name;
      const sorted = [...shells].sort((a, b) => +(b.name === last) - +(a.name === last));
      const items = sorted.map((s) => ({
        label: s.name,
        hint: (s.name === last ? "★ Last used here · " : "") + s.cmd.join(" "),
        run: () => runAgent({ label: s.name, cmd: s.cmd, worktree }, then),
      }));
      setModal({ title: "Which terminal?", items, start: 0 });
    }, report);
  const pickAccount = (a: Agent, mine: Account[], then: (id: number) => void, o: Opts) => {
    const last = stored(`account:${a.id}`, "");
    setModal({
      title: `${a.name} · Which account?`,
      start: Math.max(0, mine.findIndex((x) => x.id === last)),
      items: mine.map((x) => ({
        label: x.name,
        hint: x.existing ? "Your existing login" : "",
        run: () => {
          store(`account:${a.id}`, x.id);
          runAgent({ label: a.name, agent: a.id, account: x.id, ...o }, then);
        },
      })),
    });
  };
  const runAgent = async (c: Choice, then: (id: number) => void) => {
    const cwd = c.cwd ?? activeWs(ref.current!).path;
    // Now: the user may move on while it starts.
    const places = pickPlaces(c.cwd);
    const m = await client.request({ t: "spawn", agent: c.agent, account: c.account, cwd: cwd || undefined, session: c.session, worktree: c.worktree, issue: c.issue, cmd: c.cmd, terminal: !!c.cmd, cols: 80, rows: 24 }).catch(report);
    if (!m) return;
    // A pick of the user's that started (not a conversation continued, nor an issue's agent), for the picker.
    if (!c.session && c.issue === undefined) for (const p of places) store(`picks:${norm(p)}`, JSON.stringify(remember(storedPicks(p), { name: c.label, agent: c.agent, account: c.account, cmd: c.cmd })));
    setPanes((p) => ({ ...p, [m.id]: paneInfo(m) }));
    then(m.id);
  };
  /** A flow pane, running `state`'s flow: the daemon hands out its id, the window places it. */
  const newView = async (state: FlowView, then: (id: number) => void) => {
    const m = await client.request({ t: "newview" }).catch(report);
    if (!m) return;
    viewsMade.current.set(m.id, state);
    then(m.id);
  };
  // A view's state goes into the same edit that places it (spawnPane's), not one of its own.
  const viewsMade = useRef(new Map<number, FlowView>());
  const setView = (id: number, v: FlowView) => update((l) => (l.views?.[id] ? { ...l, views: { ...l.views, [id]: v } } : l));
  /** Panes with Changes and Files: a program's (an agent's, a shell's), or a flow pane. */
  const sideable = (id: number) => !!panes[id] || ref.current?.views?.[id]?.kind === "flow";
  /** Pane `id`'s Changes or Files pane: the one there is, else a new one beside it (to its right). */
  const openSide = async (kind: SideKind, id: number) => {
    const there = sideOf(ref.current!, kind, id);
    if (there !== undefined) return revealPane(there);
    const m = await client.request({ t: "newview" }).catch(report);
    if (!m) return;
    setMain(null);
    // Asked again in the edit: another came first (a key held down), or the pane closed meanwhile.
    update((l) => (sideOf(l, kind, id) !== undefined || !placed(l, id) ? l : placeNew({ ...reveal(l, id), views: { ...l.views, [m.id]: { kind, pane: id } } }, m.id, "right")));
  };
  /** Flow pane `id`'s flow, for its Changes pane to run again with comments (it then shows that run). */
  const flowOf = (id: number) => {
    const fv = ref.current?.views?.[id];
    return fv?.kind === "flow" ? { file: fv.file, from: fv.from, onRun: (run: string) => setView(id, { ...fv, run }) } : undefined;
  };
  /** Workspace `ws`'s notepad in a pane: the one there is, else a new one, right of the focused pane
   *  (an empty tab: in it). */
  const notesPane = async (ws: string) => {
    const there = notesOf(ref.current!, ws);
    if (there !== undefined) return revealPane(there);
    const m = await client.request({ t: "newview" }).catch(report);
    if (!m) return;
    setMain(null);
    update((l) => {
      // Asked again in the edit: another came first (a key held down), or the workspace closed meanwhile.
      if (notesOf(l, ws) !== undefined || !l.workspaces.some((w) => w.id === ws)) return l;
      const at: Layout = { ...l, workspace: ws, views: { ...l.views, [m.id]: { kind: "notes", ws } } };
      return placeNew(at, m.id, activeTab(activeWs(at)).root ? "right" : "here");
    });
  };
  const sideOfFocused = (kind: SideKind) => {
    const id = ref.current ? focused(ref.current) : undefined;
    if (id !== undefined && sideable(id)) onStage(() => void openSide(kind, id))();
  };
  // Which Changes or Files panes hold edits not saved (closing one, its agent, its tab or its
  // workspace asks first).
  // ponytail: an agent ending by itself (its /exit, a crash) takes them along unasked (the daemon
  // drops its views); keep the views of an ended agent, with its folder, if that bites.
  const sideDirty = useRef(new Map<number, boolean>());
  // A view gone forgets its edits (its id may come back as a new pane's after a restart).
  useEffect(() => sideDirty.current.forEach((_, k) => !layout?.views?.[k] && sideDirty.current.delete(k)), [layout]);
  const unsavedIn = (ids: number[]) => ids.some((id) => sideDirty.current.get(id) || Object.entries(ref.current?.views ?? {}).some(([k, v]) => isSide(v) && v.pane === id && sideDirty.current.get(+k)));
  /** `go`, once the user agreed to lose edits not saved in `ids` (or their Changes and Files panes). */
  const guardUnsaved = (ids: number[], go: () => void) => {
    if (!unsavedIn(ids)) return go();
    setModal({ confirm: { title: "Close with edits not saved?", body: "A Changes or Files pane here has edits that aren't saved. Closing loses them.", action: "Close", run: go } });
  };
  // Kept, not taken: an edit the daemon refuses (another came first) is made again, with it again.
  const withView = (l: Layout, id: number) => {
    const v = viewsMade.current.get(id);
    return v ? { ...l, views: { ...l.views, [id]: v } } : l;
  };
  const spawnPane = (where: "right" | "down" | "tab" | "here") =>
    pickAgent("New pane", (id) => {
      setMain(null);
      update((l) => placeNew(withView(l, id), id, where));
    });

  // ---- past conversations ----

  /** A past conversation continues in the workspace its folder is in (on it, or on a folder above
   *  it), in a new tab; with none, in a new workspace on its folder. */
  const resume = (c: Conversation) => {
    // In workspace `ws` (its own new one: there, whichever is shown by the time the agent started).
    const go = (where: "tab" | "here", ws?: string) =>
      runAgent({ label: agentName(agentInfo.agents, c.agent), agent: c.agent, account: c.account, cwd: c.cwd, session: c.id }, (id) => {
        setMain(null);
        update((l) => placeNew(ws ? { ...l, workspace: ws } : l, id, where));
      });
    const at = wsFor(c.cwd);
    if (at < 0) return addWorkspace(c.cwd, (ws) => go("here", ws));
    gotoWorkspace(at);
    go("tab");
  };

  /** An agent on an issue, in a worktree of its own: a new tab in the workspace for its folder. */
  const startIssue = (cwd: string, issue: Issue) =>
    pickAgent(`#${issue.number} · Which agent?`, (id) => {
      const at = wsAt(cwd);
      if (at >= 0) gotoWorkspace(at);
      setMain(null);
      update((l) => placeNew(l, id, "tab"));
    }, { issue: issue.number, cwd });

  // ---- the flow designer ----

  /** The designer shown, with flow `v` open (none: the one open there, as it is; that file open
   *  already: it, as it is). Replacing one with unsaved changes asks first. */
  const showFactory = (v?: FlowView, then?: () => void) => {
    const cur = ref.current?.factory;
    const keep = !v || (!!cur && opensAs(cur, v));
    const show = () => {
      if (!keep) update((l) => ({ ...l, factory: v }));
      setFlowsTab("design");
      setMain("flows");
      then?.();
    };
    if (keep || !cur || !isDirty(cur)) return show();
    setModal({ confirm: { title: "Open another flow?", body: "The flow you're drawing has unsaved changes. Opening another loses them.", action: "Open", run: show } });
  };
  /** A new flow in the designer, for the active workspace's folder. */
  const newFlow = () => showFactory({ kind: "flow", cwd: activeWs(ref.current!).path });
  /** A flow pane's flow, in the designer (a draft it has from before goes there). */
  const editFlow = (id: number, v: FlowView) => {
    const { draft, saved, run, ...file } = v;
    if (!isDirty(v)) return showFactory(file);
    showFactory({ ...file, draft, saved }, () => setView(id, { ...file, run }));
  };
  /** Commands that act on the tabs and panes: a main view gives way, so what they do shows. */
  const onStage =
    <A extends unknown[]>(f: (...a: A) => void) =>
    (...a: A) => {
      setMain(null);
      f(...a);
    };
  /** A pane in view (a step's, a run's), a main view put away; one a Captain chat started (in no
   *  workspace) beside its chat. */
  const revealPane = (id: number) => {
    const thread = panes[id]?.thread;
    if (thread !== undefined && !placed(ref.current!, id)) {
      // Its chat, unless that was deleted (the agent is shown all the same).
      if (threads.some((t) => t.id === thread)) setCaptainThread(thread);
      return (setCaptainPane(id), setMain("captain"));
    }
    setMain(null);
    update((l) => reveal(l, id));
  };
  const focusPane = (id: number) => update((l) => mapTab(l, (t) => ({ ...t, focus: id })));
  const killPane = (id: number) => client.send({ t: "kill", id });
  /** Closing stops what runs there and can't be undone: ask first when that's an agent or something busy. */
  const askClose = (ids: number[], title: string, action: string, run: () => void) => {
    const risky = ids.filter((id) => panes[id]?.agent || panes[id]?.state === "working" || panes[id]?.state === "needs");
    if (!risky.length || settings?.confirm_close === false) return run();
    const names = risky.map((id) => paneName(ref.current, panes, id)).join(", ");
    setModal({ confirm: { title, body: `This stops ${names}. The agent keeps the conversation, so a new pane in this folder can continue it.`, action, run } });
  };
  const closePane = (id?: number) => id !== undefined && guardUnsaved([id], () => closeChecked(id));
  const closeChecked = (id: number) => {
    const view = ref.current?.views?.[id];
    if (isPlain(view)) return killPane(id);
    if (view && isDirty(view))
      return setModal({ confirm: { title: "Close this flow pane?", body: "The flow in this pane has unsaved changes. Closing the pane loses them.", action: "Close", run: () => killPane(id) } });
    const branch = panes[id]?.worktree;
    if (branch) return closeWorktree(id, branch);
    askClose([id], "Close this pane?", "Close pane", () => killPane(id));
  };
  /** A pane with a worktree of its own closes keeping it, merging it back, or deleting it. */
  const closeWorktree = (id: number, branch: string) =>
    setModal({
      title: `Close ${paneName(ref.current, panes, id)}. What happens to the worktree on ${branch}?`,
      items: [
        { label: "Keep the branch and folder", hint: "Come back to them later, or merge them yourself", run: () => killPane(id) },
        { label: "Merge into the repo's branch", hint: "Keeps the commits, then removes the branch and folder", run: () => endWorktree({ pane: id }, branch, true) },
        { label: "Delete the branch and folder…", hint: "Work that isn't merged is lost", run: () => endWorktree({ pane: id }, branch, false) },
      ],
    });
  /** Merges a worktree back, or deletes it (asked first): a pane's (closing it), or one left behind
   *  (by its folder). `then`: once it's done. */
  const endWorktree = (on: Target, branch: string, merge: boolean, then?: () => void) => {
    const end = () => client.request({ t: "worktreeend", ...on, merge }).then(() => (setStatus(merge ? `Merged ${branch} and removed the worktree` : `Deleted ${branch} and the worktree`, "note"), then?.()), report);
    if (merge) return void end();
    setModal({ confirm: { title: `Delete ${branch}?`, body: "The branch and folder are removed. Anything not merged is lost.", action: "Delete", run: () => void end() } });
  };
  /** Archives a worktree whose pull request is done; asked first, naming it, when that loses work
   *  that isn't on GitHub. `then`: once it's done. */
  const archive = (f: Finished, then: () => void) => {
    const run = () => void client.request({ t: "archive", ...(f.pane === null ? { path: f.path } : { pane: f.pane }) }).then((a) => (setStatus(archivedNote(a), "note"), then()), report);
    const lost = unsaved(f);
    if (!lost) return run();
    setModal({ confirm: { title: `Archive ${f.branch}?`, body: `It has ${lost}. Archiving deletes its folder and branch, and those with them.`, action: "Archive", run } });
  };
  /** An archived worktree made again, its agent on its conversation in a new tab: in its workspace,
   *  or this one if that's gone. */
  const restore = (a: Archived) =>
    void client.request({ t: "restore", at: a.at }).then((m) => {
      const at = ref.current!.workspaces.findIndex((w) => w.id === a.workspace);
      if (at >= 0) gotoWorkspace(at);
      setPanes((p) => ({ ...p, [m.id]: paneInfo(m) }));
      setMain(null);
      update((l) => placeNew(l, m.id, "tab"));
    }, report);
  /** Stopped on a usage limit, a pane can offer another account to go on in. */
  const switchTarget = (id: number) => agentInfo.accounts.find((a) => a.id === panes[id]?.switch_to);
  const [ships, refreshShip] = useShips(Object.entries(panes).flatMap(([id, p]) => (p.worktree ? [+id] : [])));
  const openUrl = (url: string) => void client.request({ t: "openlink", target: url }).catch(report);
  /** Pushes a worktree pane's branch (from its menu or its Changes pane); how it is on GitHub, read again. */
  const push = (id: number, branch: string) => client.request({ t: "push", pane: id }).then(() => (setStatus(`Pushed ${branch}`, "note"), refreshShip(id)));
  /** A worktree pane's way out to GitHub: commit, push, a pull request (ship.rs). */
  const shipItems = (id: number | undefined): { label: string; run: () => void }[] => {
    const branch = id === undefined ? undefined : panes[id]?.worktree;
    if (id === undefined || !branch) return [];
    const pr = ships[id]?.pr;
    return [
      { label: "Commit…", run: () => openShip(id, "commit") },
      { label: "Push", run: () => void push(id, branch).catch(report) },
      pr ? { label: "View pull request", run: () => openUrl(pr) } : { label: "Open pull request…", run: () => openShip(id, "pr") },
    ];
  };
  /** Each worktree pane's commit or pull request form open in its Changes pane (kept here: the
   *  pane's menu opens one, and it outlives the Changes pane's being hidden). */
  const [shipForms, setShipForms] = useState<Record<number, "commit" | "pr" | undefined>>({});
  const shipForm = (id: number) => (form?: "commit" | "pr") => setShipForms((f) => ({ ...f, [id]: form }));
  const openShip = (id: number, form: "commit" | "pr") => (shipForm(id)(form), void openSide("changes", id));
  /** A worktree pane's way out to GitHub, for its Changes pane. */
  const shipOf = (id: number) => {
    const branch = panes[id]?.worktree;
    if (!branch) return undefined;
    return { pane: id, branch, form: shipForms[id], onForm: shipForm(id), ship: ships[id], refresh: () => refreshShip(id), push: () => push(id, branch), openUrl, note: (text: string) => setStatus(text, "note") };
  };
  const switchAccount = (id: number) => void client.request({ t: "switchaccount", id, account: panes[id]!.switch_to! }).catch(report);
  /** That offer, for the pane's menu and the palette (its header has a button). */
  const continueIn = (id: number | undefined): { label: string; run: () => void }[] => {
    const to = id === undefined ? undefined : switchTarget(id);
    return to ? [{ label: `Continue in ${to.name}`, run: () => switchAccount(id!) }] : [];
  };
  const moveFocus = (dx: number, dy: number) => {
    const id = nearestPane(ref.current ? focused(ref.current) : undefined, dx, dy);
    if (id !== undefined) focusPane(id);
  };
  const movePane = (dx: number, dy: number) => {
    const src = ref.current ? focused(ref.current) : undefined;
    const to = nearestPane(src, dx, dy);
    if (src !== undefined && to !== undefined) dropPane(src, to, "center");
  };
  /** The keyboard to what's shown: the focused pane (none: nowhere, so Enter opens one in an empty
   *  tab), or a main view's first control. */
  const focusShown = () => {
    if (!document.querySelector(".stage")) return document.querySelector<HTMLElement>(PAGE_STOP)?.focus();
    const id = ref.current ? focused(ref.current) : undefined;
    if (id !== undefined) focusKeys(id);
    else (document.activeElement as HTMLElement | null)?.blur();
  };
  const cycleArea = (d: number) => {
    const here = AREAS.filter(([a]) => document.querySelector(a)); // the stage, or the factory instead
    const at = here.findIndex(([a]) => document.activeElement?.closest(a));
    const [area, stop] = here[((at < 0 ? here.length - 1 : at) + d + here.length) % here.length]; // nowhere in particular: as in the last
    if (area === ".stage") return focusShown();
    document.querySelector<HTMLElement>(stop)?.focus();
  };
  const dropPane = (src: number, target: number, zone: Zone) =>
    update((l) =>
      mapTab(l, (t) => ({
        ...t,
        root: t.root && (zone === "center" ? swap(t.root, src, target) : place(t.root, src, target, zone)),
        focus: src,
      })),
    );
  const paneDrag = usePaneDrag(dropPane, (id) => paneName(ref.current, panes, id));

  // ---- accounts (settings) ----

  const addAccount = async (agent: string, name: string, existing: boolean): Promise<Account | null> => {
    const m = await client.request({ t: "addaccount", agent, name, existing }).catch(report);
    if (!m) return null;
    setAgentInfo((cur) => ({ ...cur, accounts: [...cur.accounts.filter((x) => x.id !== m.account.id), m.account] }));
    return m.account;
  };
  const removeAccount = (id: string) => client.request({ t: "removeaccount", id }).then((m) => setAgentInfo({ agents: m.agents, accounts: m.accounts }), report);
  const startLogin = async (account: Signable) => {
    const who = "kind" in account ? { tracker: account.id } : { agent: account.agent, account: account.id };
    const m = await client.request({ t: "spawn", ...who, login: true, cols: 90, rows: 18 }).catch(report);
    return m ? (m.id as number) : null;
  };

  // ---- tabs and workspaces ----

  const closeTab = (tabId: string, wsId = activeWs(ref.current!).id) => {
    const w = ref.current!.workspaces.find((w) => w.id === wsId)!;
    const ids = leaves(w.tabs.find((t) => t.id === tabId)?.root ?? null);
    guardUnsaved(ids, () => askClose(ids, "Close this tab?", "Close tab", () => removeTab(tabId, wsId, ids)));
  };
  const removeTab = (tabId: string, wsId: string, ids: number[]) => {
    ids.forEach(killPane);
    update((l) => withoutTab(l, wsId, tabId));
  };
  const closeWorkspace = (id: string) => {
    const ids = ref.current!.workspaces.find((w) => w.id === id)?.tabs.flatMap((t) => leaves(t.root)) ?? [];
    guardUnsaved(ids, () => askClose(ids, "Close this workspace?", "Close workspace", () => removeWorkspace(id, ids)));
  };
  const removeWorkspace = (id: string, ids: number[]) => {
    ids.forEach(killPane);
    update((l) => withoutWorkspace(l, id));
  };
  /** A new workspace on `path`, shown; `then` gets its id. */
  const addWorkspace = (path: string, then: (id: string) => void) => {
    const w = newWorkspace(path);
    update((l) => ({ ...l, workspaces: [...l.workspaces, w], workspace: w.id }));
    then(w.id);
  };
  /** The folders worked in (Home's Recent folders), newest first: one picked opens its workspace,
   *  else a new one on it. */
  const pickRecent = () => {
    const modal = (projects: Project[]) => ({ title: "Open recent", filter: true, items: projects.map((p) => ({ label: basename(p.path), hint: [shortPath(p.path), wsAt(p.path) >= 0 ? "open" : p.updated ? ago(p.updated) : ""].filter(Boolean).join(" · "), run: () => openProject(p.path) })) });
    // Shown at once from the last list, then the daemon's fresh one in its place (what's typed kept).
    const shown = recent.current && modal(recent.current);
    if (shown) setModal(shown);
    void client.request({ t: "projects" }).then(({ projects }) => {
      recent.current = projects;
      if (!shown) setModal(modal(projects));
      else setModalState((m) => (m === shown ? modal(projects) : m));
    }, report);
  };
  const startWorkspace = () =>
    setModal({
      title: "New workspace",
      items: [
        { label: "Open recent…", hint: "A folder you've worked in", run: pickRecent },
        {
          label: "Terminal…",
          hint: "In your home folder",
          run: () => addWorkspace("", () => pickTerminal((id) => update((l) => placeNew(l, id, "here")), false)),
        },
        {
          label: "Choose folder…",
          hint: "Then pick a terminal or an agent",
          run: async () => {
            const path = await open({ directory: true, title: "New workspace folder" });
            if (typeof path === "string") addWorkspace(path, () => spawnPane("here"));
          },
        },
      ],
    });
  /** Where the workspace's new panes start; panes already open stay where they are. */
  const changeFolder = async (w: Workspace) => {
    const path = await open({ directory: true, title: "Workspace folder", defaultPath: w.path || undefined });
    if (typeof path === "string") update((l) => mapWs(l, (x) => ({ ...x, path }), w.id));
  };

  const gotoWorkspace = (i: number) => {
    setMain(null);
    update((l) => (l.workspaces[i] ? { ...l, workspace: l.workspaces[i].id } : l));
  };
  const pickWorkspace = () => {
    const l = ref.current!;
    setModal({ title: "Go to workspace", start: l.workspaces.findIndex((w) => w.id === activeWs(l).id), items: l.workspaces.map((w, i) => ({ label: wsName(w), hint: w.path || "~", run: () => gotoWorkspace(i) })) });
  };
  const nextTheme = () => setTheme((id) => THEMES[(THEMES.findIndex((t) => t.id === id) + 1) % THEMES.length].id);

  /** Saves a rename; an empty name goes back to the automatic one. */
  const applyRename = (r: NonNullable<Renaming>, v: string | null) => {
    setRenaming(null);
    if (v === null) return;
    const name = v.trim() || undefined;
    if (r.kind === "ws") update((l) => mapWs(l, (w) => ({ ...w, name }), r.id));
    else if (r.kind === "tab") update((l) => mapTab(l, (t) => ({ ...t, name }), r.id));
    else update((l) => namePane(l, r.id, name));
  };
  const onRename = (v: string | null) => applyRename(renaming!, v);
  const renamingId = (kind: "ws" | "tab" | "pane") => (renaming?.kind === kind ? renaming.id : undefined);

  // ---- right-click menus ----

  const reloadPane = (id: number) => void client.request({ t: "reload", id }).catch(report);
  const paneMenu = (e: React.MouseEvent | React.KeyboardEvent, id: number) => {
    focusPane(id); // splits act on the focused pane
    const v = ref.current?.views?.[id];
    if (isPlain(v)) return setMenu({ ...at(e), items: [cmd.splitRight, cmd.splitDown, { ...cmd.closePane, danger: true, run: () => closePane(id) }] });
    const custom = !!ref.current?.names?.[id];
    setMenu({
      ...at(e),
      items: [
        { ...cmd.renamePane, run: () => setRenaming({ kind: "pane", id: String(id) }) },
        ...(custom ? [{ label: "Clear pane name", run: () => applyRename({ kind: "pane", id: String(id) }, "") }] : []),
        ...continueIn(id),
        ...(sideable(id) && __KAPTN_DEV__ ? [{ ...cmd.changes, run: () => void openSide("changes", id) }, { ...cmd.files, run: () => void openSide("files", id) }] : []),
        { label: "Reload", run: () => reloadPane(id) },
        ...shipItems(id),
        cmd.splitRight,
        cmd.splitDown,
        { ...cmd.closePane, danger: true, run: () => closePane(id) },
      ],
    });
  };
  /** "Move into tab ›" another tab: its panes join that tab's, on the right (what dragging it there does). */
  const intoTab = (t: Tab): MenuItem[] => {
    const others = activeWs(ref.current!).tabs.filter((o) => o.id !== t.id);
    if (!t.root || !others.length) return [];
    return [{ label: "Move into tab", items: others.map((o) => ({ label: tabName(ref.current!, panes, o), run: () => update((l) => mergeTab(l, t.id, o.id)) })) }];
  };
  const tabMenu = (e: React.MouseEvent | React.KeyboardEvent, t: Tab) =>
    setMenu({
      ...at(e),
      items: [
        cmd.newTab,
        { ...cmd.renameTab, run: () => setRenaming({ kind: "tab", id: t.id }) },
        ...moveItems(activeWs(ref.current!).tabs, t, "Move left", "Move right", (from, to) => update((l) => mapWs(l, (w) => ({ ...w, tabs: move(w.tabs, from, to) })))),
        ...intoTab(t),
        { ...cmd.closeTab, danger: true, run: () => closeTab(t.id) },
      ],
    });
  const wsMenu = (e: React.MouseEvent | React.KeyboardEvent, w: Workspace) =>
    setMenu({
      ...at(e),
      items: [
        { ...cmd.renameWorkspace, run: () => setRenaming({ kind: "ws", id: w.id }) },
        { ...cmd.changeFolder, run: () => changeFolder(w) },
        { ...cmd.notes, run: () => setModal({ notes: w.id }) },
        { ...cmd.notesPane, run: () => void notesPane(w.id) },
        { label: MAC ? "Open in Finder" : "Open in File Explorer", run: () => void client.request({ t: "openfolder", path: w.path }).catch(report) },
        { ...cmd.closeWorkspace, danger: true, run: () => closeWorkspace(w.id) },
      ],
    });

  // ---- commands and keys ----

  const cmd = commands({
    palette: () => setModal({ commands: true }),
    split: spawnPane,
    closePane: onStage(() => closePane(ref.current ? focused(ref.current) : undefined)),
    closeTab: onStage(() => closeTab(activeTab(activeWs(ref.current!)).id)),
    newWorkspace: onStage(startWorkspace),
    // In the active tab if it's empty, else a tab of its own.
    worktreePane: onStage(() => {
      const where = activeTab(activeWs(ref.current!)).root ? "tab" : "here";
      pickAgent("New pane in a worktree", (id) => update((l) => placeNew(withView(l, id), id, where)), { worktree: true });
    }),
    renameWorkspace: () => setRenaming({ kind: "ws", id: activeWs(ref.current!).id }),
    renameTab: onStage(() => setRenaming({ kind: "tab", id: activeTab(activeWs(ref.current!)).id })),
    renamePane: onStage(() => {
      const id = focused(ref.current!);
      if (id !== undefined) setRenaming({ kind: "pane", id: String(id) });
    }),
    changeFolder: () => changeFolder(activeWs(ref.current!)),
    notes: () => setModal({ notes: activeWs(ref.current!).id }),
    notesPane: () => void notesPane(activeWs(ref.current!).id),
    closeWorkspace: () => closeWorkspace(activeWs(ref.current!).id),
    gotoWorkspace,
    settings: (section) => setModal({ settings: true, section }),
    go,
    changes: () => sideOfFocused("changes"),
    files: () => sideOfFocused("files"),
    cycleTab: onStage((d: number) => update((l) => cycleTab(l, d))),
    cycleWorkspace: onStage((d: number) => update((l) => cycleWorkspace(l, d))),
    pickWorkspace,
    nextTheme,
    toggleSidebar,
    // From another view: the Captain view, its menu of chats open.
    toggleCaptainList: () => (main === "captain" ? toggleCaptainList() : (go("captain"), setCaptainListOpen(true))),
    moveFocus: onStage(moveFocus),
    point,
    // The keyboard goes with it, from a row too (the pointer's, F6's), which would keep it.
    cyclePane: onStage((d: number) => (update((l) => cyclePane(l, d)), setTimeout(focusShown, 0))),
    movePane: onStage(movePane),
    cycleArea,
  });
  const all: Command[] = Object.values(cmd);
  const listed = all.filter((c) => !c.hidden);

  // Enter on an empty tab opens the picker, when nothing else has the keyboard (a row, a button).
  const emptyTabEnter = (e: KeyboardEvent) => !elsewhere && e.key === "Enter" && (e.target === document.body || !!(e.target as HTMLElement).closest?.(".stage")) && !!ref.current && !activeTab(activeWs(ref.current)).root;
  const onKey = useLatest((e: KeyboardEvent) => {
    // Something open on top has the keyboard (a pop-up, a menu, the designer's own too, a rename), or
    // a text field keeps its Shift+arrows.
    if (modal || renaming || document.querySelector("dialog[open], .menu-backdrop") || selecting(e)) return;
    if (pointEnds(e, focusShown)) return;
    const act = all.find((c) => c.keys && chordMatches(c.keys, e))?.run ?? (emptyTabEnter(e) ? () => spawnPane("here") : undefined);
    if (!act) return;
    e.preventDefault();
    e.stopPropagation(); // keep the chord away from the terminal
    act();
  });
  useEffect(() => {
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onKey]);

  // ---- effects ----

  useEffect(() => {
    if (settings) terminals.setLook(settings.font_family, settings.font_size, settings.scrollback, settings.screen_reader);
  }, [settings]);

  useEffect(() => {
    const t = themeById(theme);
    applyUi(t);
    terminals.setTheme(t.term);
    store("theme", t.id);
  }, [theme]);

  // The window's own text, scaled (its type scale's sizes: main.css); the terminals keep theirs.
  useEffect(() => {
    document.documentElement.style.setProperty("--text-scale", String(Number(textSize) / 100 || 1));
    store("text-size", textSize);
  }, [textSize]);

  const ws = layout && activeWs(layout);
  const tab = ws && activeTab(ws);
  // A main view has the keyboard, as a pop-up would.
  const elsewhere = main !== null || !!(modal || menu || renaming);
  useFocusedPane(tab, panes, elsewhere);
  // The pane a file lands on takes the keyboard (the terminal too: it may already be the focused pane).
  useFileDrop(useLatest((id: number) => (focusPane(id), focusKeys(id))));

  if (!layout || !ws || !tab)
    return (
      <div className="boot">
        Connecting to kaptn…
        <Toasts stale={stale} status={status} onClose={() => setStatus(null)} />
      </div>
    );

  const closeModal = () => setModal(null);
  const renderModal = () => {
    if (!modal) return null;
    if ("settings" in modal)
      return (
        <Settings
          theme={theme}
          setTheme={setTheme}
          textSize={textSize}
          setTextSize={setTextSize}
          agents={agentInfo.agents}
          accounts={agentInfo.accounts}
          commands={all.filter((c) => c.keys && (!c.hidden || c === cmd.palette))}
          settings={settings}
          section={modal.section}
          addAccount={addAccount}
          removeAccount={removeAccount}
          startLogin={startLogin}
          onPaneExit={(id, cb) => exitWaiters.current.set(id, cb)}
          onClose={closeModal}
        />
      );
    if ("flows" in modal) {
      const cwd = activeWs(layout).path;
      const then = modal.flows;
      return (
        <Suspense>
          <FlowPicker
            cwd={cwd}
            agents={agentInfo.agents}
            version={flowsSaved}
            onSelect={(f) => (closeModal(), newView({ kind: "flow", cwd, file: f.name, from: f.from }, then))}
            onNew={() => (closeModal(), newFlow())}
            onClose={closeModal}
          />
        </Suspense>
      );
    }
    if ("notes" in modal) {
      const w = layout.workspaces.find((x) => x.id === modal.notes);
      if (!w) return null;
      return <NotesSheet name={wsName(w)} note={w.id} notes={notes} report={report} onPane={() => (closeModal(), void notesPane(w.id))} onClose={closeModal} />;
    }
    if ("review" in modal) return <Review path={modal.review} name={basename(modal.review)} onClose={closeModal} />;
    if ("confirm" in modal) {
      const c = modal.confirm;
      return <Confirm key={modalKey} title={c.title} body={c.body} confirm={c.action} onConfirm={c.run} onClose={closeModal} />;
    }
    if ("commands" in modal) return <Palette key={modalKey} title="Commands" filter items={[...[...continueIn(focused(layout)), ...shipItems(focused(layout))].map((c) => ({ ...c, group: "Pane" })), ...listed.map((c) => ({ ...c, run: () => void setTimeout(c.run, 0) }))]} onClose={closeModal} />; // a command runs once the palette has given the keyboard back: it may move it
    return <Palette key={modalKey} title={modal.title} start={modal.start} filter={modal.filter} items={modal.items} onClose={closeModal} />;
  };

  const renderTabs = () => (
    <>
      <TabBar
        layout={layout}
        ws={ws}
        active={tab}
        panes={panes}
        renaming={renamingId("tab")}
        onRename={onRename}
        onStartRename={(id) => setRenaming({ kind: "tab", id })}
        onReorder={(from, to) => update((l) => mapWs(l, (w) => ({ ...w, tabs: move(w.tabs, from, to) })))}
        onSelect={(id) => update((l) => mapWs(l, (w) => ({ ...w, tab: id })))}
        onShow={paneDrag.show}
        onMerge={(src, into, at) => update((l) => mergeTab(l, src, into, at))}
        onMenu={tabMenu}
        onClose={(id) => closeTab(id)}
        onNew={() => spawnPane("tab")}
        onNotes={cmd.notes.run}
        hasNotes={!!notes?.[ws.id]}
      />
      {renderStage(tab)}
    </>
  );

  /** The workspace on a folder, if there's one. */
  const wsAt = (path: string) => ref.current!.workspaces.findIndex((w) => sameDir(w.path, path));
  /** The workspace a folder is in: the one on it, else the one on the nearest folder above it (not
   *  one on a home folder: everything is in that). */
  const wsFor = (path: string) => {
    const ws = ref.current!.workspaces;
    const above = ws.map((w, i) => [w.path, i] as const).filter(([p]) => p && within(path, p) && (sameDir(path, p) || !isHome(p)));
    return above.length ? above.reduce((a, b) => (b[0].length > a[0].length ? b : a))[1] : -1;
  };
  /** A project's workspace (Home's recent folders): the one for its folder, else a new one, an agent picked for it. */
  const openProject = (path: string) => {
    const at = wsAt(path);
    if (at >= 0) return gotoWorkspace(at);
    setMain(null);
    addWorkspace(path, () => spawnPane("here"));
  };
  /** What Home and the Captain view both have: the panes, the Captain's chats, the accounts. */
  const captainProps = {
    panes,
    agents: agentInfo.agents,
    accounts: agentInfo.accounts,
    onSetUp: () => setModal({ settings: true, section: "accounts" }),
    settings,
    log: captainLog,
    allowed: captainAllowed,
    setLog: setCaptainLog,
    notes,
    threads,
    loadThreads,
    thread: captainThread,
    setThread: setCaptainThread,
    openUrl,
    menu: (e: React.MouseEvent | React.KeyboardEvent, items: MenuItem[]) => setMenu({ ...at(e), items }),
    report,
  };
  /** The workspace a pane is in, by name. */
  const paneWs = (id: number) => {
    const w = layout.workspaces.find((w) => w.tabs.some((t) => leaves(t.root).includes(id)));
    return w ? wsName(w) : "";
  };
  const renderHome = () => (
    <Home
      {...captainProps}
      name={(id) => paneName(layout, panes, id)}
      where={paneWs}
      runs={runs}
      ships={ships}
      onCaptain={() => go("captain")}
      onProject={openProject}
      onPane={revealPane}
      onRuns={() => go("runs")}
      onResume={resume}
      onReview={(path) => setModal({ review: path })}
      onEndWorktree={(path, branch, merge, then) => endWorktree({ path }, branch, merge, then)}
      onArchive={archive}
      finished={finished}
      setFinished={setFinished}
      alerts={alerts ?? []}
      watches={watches}
      opens={(path) => layout.workspaces[wsAt(path)]}
      note={(text, undo) => setStatus(text, "note", undo)}
      onStartIssue={startIssue}
      covered={!!modal}
    />
  );
  /** The agent beside the chat: the one opened, while it's open, the chat's own (or one whose chat
   *  was deleted), and in no workspace. */
  const helperShown = () => {
    const thread = captainPane === null ? undefined : panes[captainPane]?.thread;
    if (thread === undefined || placed(layout, captainPane!)) return null;
    return thread === captainThread || !threads.some((t) => t.id === thread) ? captainPane : null;
  };
  // Hidden or closed: the keyboard goes back to the chat.
  const hideHelper = () => (setCaptainPane(null), requestAnimationFrame(() => document.querySelector<HTMLElement>(".captain .composer textarea")?.focus()));
  const renderHelper = (id = helperShown()) =>
    id !== null && <HelperPane key={id} id={id} name={paneName(layout, panes, id)} state={panes[id].state} onHide={hideHelper} onClose={() => askClose([id], "Close this agent?", "Close", () => (killPane(id), hideHelper()))} />;
  const renderCaptain = () => <Captain {...captainProps} seen={seen} markSeen={markSeen} confirm={(c) => setModal({ confirm: c })} listOpen={captainListOpen} toggleList={toggleCaptainList} closeList={closeCaptainList} hideHelper={hideHelper} onPane={revealPane} helper={renderHelper()} />;

  const renderFactory = () => (
    <Suspense fallback={<div className="fe-loading">Loading…</div>}>
      <FlowFactory
        view={layout.factory ?? { kind: "flow", cwd: ws.path }}
        onView={(v) => update((l) => ({ ...l, factory: v }))}
        choices={agentInfo}
        report={report}
        confirm={(c) => setModal({ confirm: c })}
        focused={!modal && !menu}
        version={flowsSaved}
        onSaved={() => setFlowsSaved((n) => n + 1)}
        onRan={(id) => (setFlowsTab("runs"), setStatus(`Started run ${id}`, "note"))}
      />
    </Suspense>
  );

  /** Flows: the designer, and the runs. */
  const renderFlows = () => (
    <Page
      title="Flows"
      className="flows"
      actions={
        <div className="page-tabs" role="tablist" aria-label="Flows">
          {FLOW_TABS.map(([t, name]) => (
            <button key={t} role="tab" aria-selected={flowsTab === t} className={flowsTab === t ? "active" : ""} onClick={() => setFlowsTab(t)}>
              {name}
            </button>
          ))}
        </div>
      }
    >
      {flowsTab === "design" ? renderFactory() : <Runs runs={runs} onPane={revealPane} onDesign={() => setFlowsTab("design")} />}
    </Page>
  );

  /** The main views but Home and Flows. */
  const renderIssues = () => <Issues watches={watches} workspaces={layout.workspaces} folder={activeWs(layout).path} onStart={startIssue} openUrl={openUrl} onSettings={() => setModal({ settings: true, section: "trackers" })} covered={!!modal} />;
  const renderConversations = () => (
    <Conversations
      agents={agentInfo.agents}
      accounts={agentInfo.accounts}
      onResume={resume}
      onRestore={restore}
      openUrl={openUrl}
      report={report}
      menu={(e, items) => (e.preventDefault(), setMenu({ ...at(e), items }))}
      confirm={(c) => setModal({ confirm: c })}
    />
  );
  const renderMemory = () => <Memory key={ws.path} cwd={ws.path} agents={agentInfo.agents} accounts={agentInfo.accounts} />;
  const reorderAccounts = (agents: string[], accounts: string[]) =>
    void client.request({ t: "reorder", agents, accounts }).then((m) => setAgentInfo({ agents: m.agents, accounts: m.accounts }), report);
  const renderUsage = () => <Usage agents={agentInfo.agents} accounts={agentInfo.accounts} onSetUp={() => setModal({ settings: true, section: "accounts" })} onReorder={reorderAccounts} />;

  const renderStage = (tab: Tab) => (
    <div className="stage" onContextMenu={(e) => !tab.root && setMenu({ ...at(e), items: [{ label: "New pane", run: () => spawnPane("here") }] })}>
      {paneDrag.drag?.fill && (
        <div className="drop-zone fill">
          <span>Move {paneDrag.drag.label} here</span>
        </div>
      )}
      {tab.root ? (
        <SplitView
          node={tab.root}
          path=""
          focus={tab.focus}
          name={(id) => paneName(layout, panes, id)}
          state={(id) => panes[id]?.state}
          resumeAt={(id) => panes[id]?.resume_at ?? undefined}
          switchTo={(id) => switchTarget(id)?.name}
          onSwitch={switchAccount}
          branch={(id) => panes[id]?.worktree}
          issue={(id) => panes[id]?.issue}
          onChanges={(id) => void openSide("changes", id)}
          ci={(id) => ships[id]?.ci}
          onOpen={openUrl}
          renaming={renaming?.kind === "pane" ? +renaming.id : undefined}
          onRename={onRename}
          onStartRename={(id) => setRenaming({ kind: "pane", id: String(id) })}
          onFocus={focusPane}
          onReload={reloadPane}
          onClose={closePane}
          onMenu={paneMenu}
          drag={paneDrag.drag}
          onDragStart={paneDrag.start}
          onRatio={(path, r, done) => update((l) => mapTab(l, (t) => ({ ...t, root: t.root && setRatio(t.root, path, r) })), done)}
          renderView={(id) => {
            const v = layout.views?.[id];
            if (isSide(v)) {
              const Side = v.kind === "changes" ? ChangesPane : FilesPane;
              return (
                <Suspense fallback={<div className="fe-loading">Loading…</div>}>
                  <Side of={ofSide(layout, v)} name={paneName(layout, panes, v.pane)} report={report} onDirty={(d) => void sideDirty.current.set(id, d)} confirm={(c) => setModal({ confirm: c })} flow={flowOf(v.pane)} agent={!!panes[v.pane]?.agent} ship={shipOf(v.pane)} />
                </Suspense>
              );
            }
            if (v?.kind === "notes") return <Notepad note={v.ws} notes={notes} label="Workspace notepad" hint={WS_HINT} report={report} />;
            return v ? (
              <Suspense fallback={<div className="fe-loading">Loading…</div>}>
                <FlowPane view={v} onView={(nv) => setView(id, nv)} agents={agentInfo.agents} runs={runs} onPane={revealPane} onEdit={() => editFlow(id, v)} report={report} version={flowsSaved} focused={tab.focus === id && !modal && !menu} />
              </Suspense>
            ) : null;
          }}
        />
      ) : (
        <div className="empty" onClick={() => spawnPane("here")}>
          <div className="empty-title">{wsName(ws)}</div>
          <div>
            No panes here. Press <Keys k="Enter" /> or click to open one.
          </div>
        </div>
      )}
    </div>
  );

  const { captainMark, needsYou } = sidebarMarks(threads.map((t) => stateOf(t, seen, helping(panes, t.id))), panes, runs);

  return (
    <div className="app">
      <Sidebar
        layout={layout}
        panes={panes}
        renaming={renamingId("ws")}
        onRename={onRename}
        onStartRename={(id) => setRenaming({ kind: "ws", id })}
        onReorder={(from, to) => update((l) => ({ ...l, workspaces: move(l.workspaces, from, to) }))}
        onGoto={gotoWorkspace}
        onMenu={wsMenu}
        onNew={onStage(startWorkspace)}
        onPane={revealPane}
        helpers={unplaced(layout, panes).captains}
        main={main}
        captain={captainMark}
        needs={needsYou}
        onMain={go}
        onSettings={() => setModal({ settings: true })}
        narrow={narrow}
        onToggle={toggleSidebar}
      />

      <main>
        {{ home: renderHome, captain: renderCaptain, conversations: renderConversations, issues: renderIssues, memory: renderMemory, usage: renderUsage, flows: renderFlows, tabs: renderTabs }[main ?? "tabs"]()}
        {paneDrag.drag && (
          <div className="drag-ghost" style={{ left: paneDrag.drag.x + 12, top: paneDrag.drag.y + 12 }}>
            {paneDrag.drag.label}
          </div>
        )}
        <Toasts stale={stale} status={status} onClose={() => setStatus(null)} />
      </main>

      <div className="sr-only" aria-live="polite">
        {said}
      </div>
      {renderModal()}
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}
