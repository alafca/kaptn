// The phone page's screens: Now (what needs you, what runs, alerts, your issues), the Captain (the
// window's own chat view), and a pane's screen (read; typed into, if this phone may). Live from the
// daemon as the window is (useDaemon); what this phone may do comes from the daemon (DeviceMe), and
// what it may not isn't offered.
import { useCallback, useEffect, useRef, useState } from "react";
import { Anchor, Bell, BellOff, ChevronLeft, House, LayoutGrid, X } from "lucide-react";
import { client } from "../client";
import { Captain } from "../Captain";
import { useSeen } from "../chat";
import type { Layout } from "../layout";
import type { Device, Issue } from "../protocol";
import { paneName, type Panes } from "../names";
import { useDaemon, type Status } from "../useDaemon";
import { Confirm, ContextMenu, Dot, Palette, type Confirmation, type Item, type MenuItem } from "../widgets";
import { usePush, useOpened } from "./notify";
import { Now, waiting } from "./Now";
import { PaneView } from "./PaneView";
import { Workspaces } from "./Workspaces";

type Tab = "now" | "workspaces" | "captain";
/** A tab, or a pane opened from one (its tab stays lit, and Back goes there). */
type View = { k: Tab } | { k: "pane"; id: number; from: Tab };
const NAV = [
  ["now", House, "Now"],
  ["workspaces", LayoutGrid, "Workspaces"],
  ["captain", Anchor, "Captain"],
] as const;
/** Where a menu opens: at the tap, or (from the keyboard) near the top. */
const at = (e: React.MouseEvent | React.KeyboardEvent) => ("clientX" in e ? { x: e.clientX, y: e.clientY } : { x: 16, y: 120 });

export function Phone({ paired, error }: { paired: boolean; error?: string }) {
  if (!paired)
    return (
      <main className="phone">
        <h1 className="phone-brand">KAPTN</h1>
        {error && <p className="vs-warn">Pairing didn't work ({error}). A code works once, for a few minutes: on your computer, show a new one.</p>}
        <p>This phone isn't paired. On your computer, open kaptn → Settings → Remote access → Add a phone, and scan the code.</p>
      </main>
    );
  return <Paired />;
}

function Paired() {
  const [layout, setLayout] = useState<Layout | null>(null);
  const replace = useCallback((l: Layout) => setLayout(l), []);
  const quiet = useCallback(() => {}, []);
  const d = useDaemon(replace, quiet, quiet);
  const [me, setMe] = useState<Device | null>(null);
  const { view, setView, tab, deep, up, chats, setChats, thread, openChat, toPane, toThread } = useNav();
  const [seen, markSeen] = useSeen();
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [pick, setPick] = useState<{ title: string; items: Item[] } | null>(null);
  const report = (e: Error) => d.setStatus(e.message);
  // What this phone may do, once connected (again after a reconnect: it may have changed).
  useEffect(() => void (d.settings && client.request({ t: "deviceme" }).then((m) => setMe(m.device), report)), [d.settings]);
  // A tapped notification: its pane, or its chat.
  useOpened(!!d.settings, (open) => {
    const [kind, id] = open.split("=");
    if (kind === "pane") toPane(+id);
    if (kind === "thread") toThread(+id);
  });

  /** An agent on an issue, in its folder (asked which agent: those with an account). */
  const startIssue = (cwd: string, issue: Issue) => {
    const items = d.agentInfo.accounts.map((a) => ({
      label: `${d.agentInfo.agents.find((x) => x.id === a.agent)?.name ?? a.agent} · ${a.name}`,
      run: () => void client.request({ t: "spawn", agent: a.agent, account: a.id, cwd, issue: issue.number, cols: 100, rows: 30 }).then((m) => toPane(m.id), report),
    }));
    setPick({ title: `#${issue.number} · Which agent?`, items });
  };
  const body =
    view.k === "pane" ? (
      <PaneView id={view.id} pane={d.panes[view.id]} layout={layout} panes={d.panes} typing={!!me?.perms.typing} report={report} />
    ) : view.k === "workspaces" ? (
      <Workspaces layout={layout} panes={d.panes} onPane={toPane} />
    ) : view.k === "captain" ? (
      <div className={"phone-captain" + (chats ? " list" : "")}>
        <Captain
          notes={d.notes}
          panes={d.panes}
          agents={d.agentInfo.agents}
          accounts={d.agentInfo.accounts}
          settings={d.settings}
          report={report}
          onSetUp={() => d.setStatus("Set up an agent account on the computer first.")}
          log={d.captainLog}
          allowed={d.captainAllowed}
          setLog={d.setCaptainLog}
          threads={d.threads}
          loadThreads={() => void client.request({ t: "captainthreads" }).then((m) => d.setThreads(m.threads), report)}
          thread={thread}
          setThread={openChat}
          seen={seen}
          markSeen={markSeen}
          openUrl={(url) => window.open(url, "_blank")}
          menu={(e, items) => (e.preventDefault(), setMenu({ ...at(e), items }))}
          confirm={setConfirm}
          listOpen={chats}
          toggleList={() => setChats(!chats)}
          // its chats are a screen of their own: only a chat picked (or Back) leaves it
          closeList={quiet}
          onPane={toPane}
        />
      </div>
    ) : (
      <Now d={d} layout={layout} me={me} onPane={toPane} onThread={toThread} onStartIssue={startIssue} report={report} />
    );
  return (
    <div className="phone-app">
      <Head back={deep ? up : undefined} title={paneTitle(view, d.panes, layout)} status={d.status} connected={!!d.settings} report={report} />
      <Toast status={d.status} onClose={() => d.setStatus(null)} />
      <main className="phone-body">{body}</main>
      <Nav tab={tab} needs={needing(d)} go={(k) => (k === tab && deep ? up() : setView({ k }))} />
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {confirm && <Confirm title={confirm.title} body={confirm.body} confirm={confirm.action} onConfirm={confirm.run} onClose={() => setConfirm(null)} />}
      {pick && <Palette title={pick.title} items={pick.items} onClose={() => setPick(null)} />}
    </div>
  );
}

/** Where the phone is: a tab, or a pane opened from one; on the Captain's, its chats or one chat
 *  (each filling the screen: the window shows both side by side). */
function useNav() {
  const [view, setView] = useState<View>({ k: "now" });
  const [thread, setThread] = useState<number | null>(null);
  const [chats, setChats] = useState(true);
  const openChat = (id: number | null) => (setThread(id), setChats(false));
  const tab = view.k === "pane" ? view.from : view.k;
  const toPane = (id: number) => setView({ k: "pane", id, from: tab });
  const toThread = (id: number) => (openChat(id), setView({ k: "captain" }));
  // A pane, or one chat: Back (the phone's own too) goes up, to its tab or the chats.
  const deep = view.k === "pane" || (view.k === "captain" && !chats);
  const up = () => (view.k === "pane" ? setView({ k: view.from }) : setChats(true));
  useBack(deep, up);
  return { view, setView, tab, deep, up, chats, setChats, thread, openChat, toPane, toThread };
}

/** How many things need you, by tab: Now has them all, the Captain's tab its chats. */
function needing(d: ReturnType<typeof useDaemon>): Partial<Record<Tab, number>> {
  const chats = waiting(d).length;
  return { now: chats + Object.values(d.panes).filter((p) => p.state === "needs").length, captain: chats };
}

/** The tabs, at the bottom: the one you're on lit (a pane's too), with how many need you. */
function Nav({ tab, needs, go }: { tab: Tab; needs: Partial<Record<Tab, number>>; go: (k: Tab) => void }) {
  return (
    <nav className="phone-nav" aria-label="Views">
      {NAV.map(([k, Icon, label]) => (
        <button key={k} aria-current={tab === k ? "page" : undefined} onClick={() => go(k)}>
          <span className="phone-nav-icon">
            <Icon size={20} aria-hidden />
            {!!needs[k] && (
              <span className="phone-nav-count" aria-hidden>
                {needs[k]}
              </span>
            )}
          </span>
          {label}
          {!!needs[k] && <span className="sr-only">, {needs[k] === 1 ? "1 needs you" : `${needs[k]} need you`}</span>}
        </button>
      ))}
    </nav>
  );
}

/** The head's title on a pane: its name, with its state (else kaptn's). */
function paneTitle(view: View, panes: Panes, layout: Layout | null) {
  if (view.k !== "pane") return undefined;
  return (
    <span className="phone-title">
      <Dot state={panes[view.id]?.state} />
      <b>{paneName(layout, panes, view.id)}</b>
    </span>
  );
}

/** While `deep`, the phone's own Back (a history entry of its own) calls `up` instead of leaving the
 *  page, and a pop that leaves it still deep (a pane opened from a chat) puts the entry back; left
 *  another way (Back in the page, a tab), the entry goes.
 *  ponytail: an entry pushed without a tap (a notification's pane) may be skipped by Chrome's Back. */
function useBack(deep: boolean, up: () => void) {
  const latest = useRef(up);
  latest.current = up;
  const [pops, setPops] = useState(0);
  useEffect(() => {
    if (!deep) return;
    history.pushState({ deep: true }, "");
    const on = () => (setPops((n) => n + 1), latest.current());
    addEventListener("popstate", on);
    return () => {
      removeEventListener("popstate", on);
      if (history.state?.deep) history.back();
    };
  }, [deep, pops]);
}

/** A message from kaptn (an error stays until closed); not waiting to reconnect: the head says that. */
function Toast({ status, onClose }: { status: Status; onClose: () => void }) {
  if (!status || status.kind === "wait") return null;
  return (
    <div className={"phone-toast " + status.kind} role={status.kind === "error" ? "alert" : "status"}>
      <span>{status.text}</span>
      <button className="phone-toast-x" aria-label="Dismiss" onClick={onClose}>
        <X size={16} aria-hidden />
      </button>
    </div>
  );
}

/** The top strip: Back (from a pane or a chat), kaptn (a pane's name, on one), whether it's
 *  connected, notifications. */
type HeadProps = { back?: () => void; title?: React.ReactNode; status: Status; connected: boolean; report: (e: Error) => void };
function Head({ back, title, status, connected, report }: HeadProps) {
  const [notified, toggle] = usePush(connected, report);
  return (
    <header className="phone-head">
      {back && (
        <button className="phone-back" aria-label="Back" onClick={back}>
          <ChevronLeft size={20} aria-hidden />
        </button>
      )}
      {title || <span className="phone-brand">KAPTN</span>}
      <span className="phone-conn" role="status">
        {status?.kind === "wait" && status.text}
      </span>
      {notified !== null && (
        <button className="phone-bell" aria-pressed={notified} aria-label="Notifications" title={notified ? "Notifications on: when an agent or the Captain needs you" : "Turn on notifications: when an agent or the Captain needs you"} onClick={toggle}>
          {notified ? <Bell size={18} aria-hidden /> : <BellOff size={18} aria-hidden />}
        </button>
      )}
    </header>
  );
}
