// The phone page's screens: Now (what needs you, what runs, alerts, your issues), the Captain (the
// window's own chat view), and a pane's screen (read; typed into, if this phone may). Live from the
// daemon as the window is (useDaemon); what this phone may do comes from the daemon (DeviceMe), and
// what it may not isn't offered.
import { useCallback, useEffect, useState } from "react";
import { Anchor, Bell, BellOff, ChevronLeft, House, LayoutGrid } from "lucide-react";
import { client } from "../client";
import { Captain } from "../Captain";
import { useSeen } from "../chat";
import type { Layout } from "../layout";
import type { Device, Issue } from "../protocol";
import { useDaemon } from "../useDaemon";
import { Confirm, ContextMenu, Palette, type Confirmation, type Item, type MenuItem } from "../widgets";
import { usePush, useOpened } from "./notify";
import { Now } from "./Now";
import { PaneView } from "./PaneView";
import { Workspaces } from "./Workspaces";

type View = { k: "now" } | { k: "workspaces" } | { k: "captain" } | { k: "pane"; id: number };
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
        {error && <p className="vs-warn">{error}</p>}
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
  const [view, setView] = useState<View>({ k: "now" });
  const [thread, setThread] = useState<number | null>(null);
  // The chats or one chat, each filling the screen (the window shows both side by side).
  const [chats, setChats] = useState(true);
  const openChat = (id: number | null) => (setThread(id), setChats(false));
  const toPane = (id: number) => setView({ k: "pane", id });
  const toThread = (id: number) => (openChat(id), setView({ k: "captain" }));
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
          onPane={toPane}
        />
      </div>
    ) : (
      <Now d={d} layout={layout} seen={seen} me={me} onPane={toPane} onThread={toThread} onStartIssue={startIssue} report={report} />
    );
  return (
    <div className="phone-app">
      <Head back={view.k === "now" ? undefined : () => setView({ k: "now" })} who={me?.name} connected={!!d.settings} report={report} />
      {d.status && (
        <div className={"phone-toast " + d.status.kind} role="status">
          {d.status.text}
        </div>
      )}
      <main className="phone-body">{body}</main>
      <nav className="phone-nav" aria-label="Views">
        {NAV.map(([k, Icon, label]) => (
          <button key={k} aria-current={view.k === k} onClick={() => setView({ k })}>
            <Icon size={20} aria-hidden /> {label}
          </button>
        ))}
      </nav>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {confirm && <Confirm title={confirm.title} body={confirm.body} confirm={confirm.action} onConfirm={confirm.run} onClose={() => setConfirm(null)} />}
      {pick && <Palette title={pick.title} items={pick.items} onClose={() => setPick(null)} />}
    </div>
  );
}

/** The top strip: Back (but on Now), kaptn, and this phone's name. */
function Head({ back, who, connected, report }: { back?: () => void; who?: string; connected: boolean; report: (e: Error) => void }) {
  const [notified, toggle] = usePush(connected, report);
  return (
    <header className="phone-head">
      {back && (
        <button className="phone-back" aria-label="Back" onClick={back}>
          <ChevronLeft size={20} aria-hidden />
        </button>
      )}
      <span className="phone-brand">KAPTN</span>
      <span className="phone-who">{who}</span>
      {notified !== null && (
        <button className="phone-bell" aria-pressed={notified} aria-label="Notifications" title={notified ? "Notifications on: when an agent or the Captain needs you" : "Turn on notifications: when an agent or the Captain needs you"} onClick={toggle}>
          {notified ? <Bell size={18} aria-hidden /> : <BellOff size={18} aria-hidden />}
        </button>
      )}
    </header>
  );
}
