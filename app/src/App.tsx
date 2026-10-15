import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { client, type ThemeName } from "./client";
import { basename, leaves, prune, setRatio, split, uid, type Layout, type Node, type Tab, type Workspace } from "./layout";
import { Ask, ContextMenu, Dot, Keys, Palette, Rename, type Item, type MenuItem } from "./Palette";
import { Settings, type Account, type Agent } from "./Settings";

/** One picker row: the shell, or an agent with one of its accounts (none = the agent's default config). */
type Choice = { label: string; hint: string; agent?: string; account?: string };

const K = {
  palette: "Ctrl+Shift+P",
  right: "Ctrl+Shift+D",
  down: "Ctrl+Shift+E",
  tab: "Ctrl+Shift+T",
  close: "Ctrl+Shift+W",
  workspace: "Ctrl+Shift+N",
  prevTab: "Ctrl+PageUp",
  nextTab: "Ctrl+PageDown",
  theme: "Ctrl+Shift+L",
  settings: "Ctrl+Shift+,",
};

// Per-window conveniences only; the layout itself lives in the daemon.
const stored = (k: string, d: string) => {
  try {
    return localStorage.getItem(k) ?? d;
  } catch {
    return d;
  }
};
const store = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    // private mode etc.
  }
};

type PaneInfo = { title: string; cwd: string; state: string };
const BLANK: PaneInfo = { title: "pane", cwd: "", state: "idle" };

/** The most urgent state among panes: needs you > working > done > idle. */
const RANK = ["idle", "done", "working", "needs"];
const worst = (states: (string | undefined)[]) => states.reduce<string>((a, s) => (RANK.indexOf(s ?? "idle") > RANK.indexOf(a) ? s! : a), "idle");

const newWorkspace = (path: string): Workspace => {
  const tab = uid();
  return { id: uid(), path, tab, tabs: [{ id: tab, root: null }] };
};

const activeWs = (l: Layout) => l.workspaces.find((w) => w.id === l.workspace) ?? l.workspaces[0];
const activeTab = (w: Workspace) => w.tabs.find((t) => t.id === w.tab) ?? w.tabs[0];
const allPanes = (l: Layout) => l.workspaces.flatMap((w) => w.tabs.flatMap((t) => leaves(t.root)));
const mapWs = (l: Layout, f: (w: Workspace) => Workspace, id = activeWs(l).id): Layout => ({
  ...l,
  workspaces: l.workspaces.map((w) => (w.id === id ? f(w) : w)),
});
const mapTab = (l: Layout, f: (t: Tab) => Tab, id?: string) =>
  mapWs(l, (w) => {
    const target = id ?? activeTab(w).id;
    return { ...w, tabs: w.tabs.map((t) => (t.id === target ? f(t) : t)) };
  });

/** Turns whatever the daemon stored into a valid layout over the panes that are actually alive. */
function restore(raw: unknown, alive: number[]): Layout {
  const r = (raw ?? {}) as Partial<Layout> & { projects?: Workspace[]; project?: string };
  // Layouts saved before "projects" became "workspaces": names were automatic then, so drop them.
  const workspaces = r.workspaces ?? r.projects?.map((p) => ({ ...p, name: undefined, tabs: p.tabs.map((t) => ({ ...t, name: undefined })) }));
  let l: Layout = workspaces?.length
    ? prune({ workspaces, workspace: r.workspace ?? r.project ?? "", names: r.names }, new Set(alive))
    : { workspaces: [newWorkspace("")], workspace: "" };
  if (!l.workspaces.some((w) => w.id === l.workspace)) l = { ...l, workspace: l.workspaces[0].id };
  // Panes the layout doesn't know about (an older window, the CLI) get a tab so they're never invisible.
  const orphans = alive.filter((id) => !allPanes(l).includes(id));
  if (orphans.length) {
    const root = orphans.slice(1).reduce<Node>((n, id, i) => split(n, orphans[i], "row", id), { pane: orphans[0] });
    const tab: Tab = { id: uid(), root, focus: orphans[0] };
    l = { ...l, workspaces: l.workspaces.map((w, i) => (i === 0 ? { ...w, tabs: [...w.tabs, tab] } : w)) };
  }
  return l;
}

type Modal =
  | { title: string; items: Item[]; start?: number; filter?: boolean }
  | { ask: string; onAnswer: (v: string) => void }
  | { settings: true }
  | null;
type Menu = { x: number; y: number; items: MenuItem[] } | null;
type Renaming = { kind: "ws" | "tab" | "pane"; id: string } | null;

export default function App() {
  const [layout, setLayoutState] = useState<Layout | null>(null);
  const ref = useRef<Layout | null>(null);
  const [panes, setPanes] = useState<Record<number, PaneInfo>>({});
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const [status, setStatus] = useState<string | null>(null);
  const [modal, setModalState] = useState<Modal>(null);
  const modalRef = useRef<Modal>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const [renaming, setRenaming] = useState<Renaming>(null);
  const [theme, setThemeState] = useState<ThemeName>(stored("theme", "dark") as ThemeName);
  // Ref for the once-registered key handler, state so the settings pop-up re-renders.
  const agentsRef = useRef<{ agents: Agent[]; accounts: Account[] }>({ agents: [], accounts: [] });
  const [agentInfo, setAgentInfo] = useState(agentsRef.current);
  const setAgents = (v: { agents: Agent[]; accounts: Account[] }) => {
    agentsRef.current = v;
    setAgentInfo(v);
  };

  const setModal = (m: Modal) => {
    modalRef.current = m;
    setModalState(m);
  };
  /** Applies `f` to the layout; `send` = persist in the daemon and share with other windows. */
  const update = (f: (l: Layout) => Layout, send = true) => {
    if (!ref.current) return;
    const l = f(ref.current);
    ref.current = l;
    setLayoutState(l);
    if (send) client.send({ t: "setlayout", layout: l });
  };

  // ---- names: the user's, else derived from what's running ----

  const paneName = (id: number) => layout?.names?.[id] || panes[id]?.title || "pane";
  const tabName = (t: Tab) => t.name || leaves(t.root).map(paneName).join(" · ") || "empty";
  /** The folder the workspace is "in": its focused pane's cwd (follows `cd`), else where it was opened. */
  const wsDir = (w: Workspace) => panes[activeTab(w).focus ?? -1]?.cwd || w.path;
  const wsName = (w: Workspace) => w.name || (wsDir(w) ? basename(wsDir(w)) : "home");

  // ---- actions (read state through refs: the key handler is registered once) ----

  const choices = (): Choice[] => {
    const { agents, accounts } = agentsRef.current;
    return [
      { label: "Shell", hint: "default shell" },
      ...agents.flatMap((a) => [
        { label: a.name, hint: "default account", agent: a.id },
        ...accounts.filter((x) => x.agent === a.id).map((x) => ({ label: `${a.name} · ${x.name}`, hint: "account", agent: a.id, account: x.id })),
      ]),
    ];
  };
  const pickAgent = (title: string, then: (id: number) => void) => {
    const all = choices();
    const last = Math.max(0, all.findIndex((c) => c.label === stored("agent", "Shell")));
    setModal({
      title,
      start: last,
      items: [
        ...all.map((c) => ({ label: c.label, hint: c.hint, run: () => runAgent(c, then) })),
        { label: "+ Add account…", hint: "then log in", run: () => addAccount(then) },
      ],
    });
  };
  /** New account = its own config dir; the pane it opens in is where you log in. */
  const addAccount = (then: (id: number) => void) =>
    setModal({
      title: "add account for",
      items: agentsRef.current.agents.map((a) => ({
        label: a.name,
        run: () => setModal({ ask: `name for the new ${a.name} account (e.g. work, personal)`, onAnswer: (name) => createAccount(a.id, name, then) }),
      })),
    });
  /** Creates the account and opens a pane with it, where the user logs in. */
  const createAccount = async (agent: string, name: string, then: (id: number) => void) => {
    const m = await client.request({ t: "addaccount", agent, name });
    if (m.t === "error") return setStatus(m.error);
    const cur = agentsRef.current;
    setAgents({ ...cur, accounts: [...cur.accounts.filter((x) => x.id !== m.account.id), m.account] });
    openAgent(agent, m.account.id, then);
  };
  const openAgent = (agent: string, account?: string, then = placePane) => {
    const a = agentsRef.current.agents.find((x) => x.id === agent);
    const acct = agentsRef.current.accounts.find((x) => x.id === account);
    runAgent({ label: acct ? `${a?.name} · ${acct.name}` : (a?.name ?? agent), hint: "", agent, account }, then);
  };
  /** Puts a new pane next to the focused one (or fills an empty tab). */
  const placePane = (id: number) =>
    update((l) => mapTab(l, (t) => ({ ...t, root: t.root ? split(t.root, t.focus, "row", id) : { pane: id }, focus: id })));
  const spawnPane = (where: "right" | "down" | "tab" | "here") =>
    pickAgent(`new pane · enter repeats last`, (id) =>
      update((l) => {
        if (where === "tab") {
          const tab: Tab = { id: uid(), root: { pane: id }, focus: id };
          return mapWs(l, (w) => ({ ...w, tabs: [...w.tabs, tab], tab: tab.id }));
        }
        return mapTab(l, (t) => ({
          ...t,
          root: where === "here" ? { pane: id } : split(t.root, t.focus, where === "right" ? "row" : "col", id),
          focus: id,
        }));
      }),
    );
  const runAgent = async (c: Choice, then: (id: number) => void) => {
    store("agent", c.label);
    // New panes start where the focused pane is now, so they follow `cd`.
    const w = ref.current && activeWs(ref.current);
    const cwd = w ? panesRef.current[activeTab(w).focus ?? -1]?.cwd || w.path : "";
    const m = await client.request({ t: "spawn", agent: c.agent, account: c.account, cwd: cwd || undefined, cols: 80, rows: 24 });
    if (m.t === "error") return setStatus(m.error);
    setPanes((p) => ({ ...p, [m.id]: { title: m.title, cwd: m.cwd, state: "idle" } }));
    then(m.id);
  };
  const focusPane = (id: number) => update((l) => mapTab(l, (t) => ({ ...t, focus: id })));
  const closePane = (id?: number) => id !== undefined && client.send({ t: "kill", id });
  const closeTab = (tabId: string, wsId = activeWs(ref.current!).id) => {
    const w = ref.current!.workspaces.find((w) => w.id === wsId)!;
    leaves(w.tabs.find((t) => t.id === tabId)?.root ?? null).forEach((id) => closePane(id));
    update((l) =>
      mapWs(
        l,
        (w) => {
          const tabs = w.tabs.filter((t) => t.id !== tabId);
          if (!tabs.length) tabs.push({ id: uid(), root: null });
          return { ...w, tabs, tab: tabs.some((t) => t.id === w.tab) ? w.tab : tabs[tabs.length - 1].id };
        },
        wsId,
      ),
    );
  };
  const closeWorkspace = (id: string) => {
    ref.current!.workspaces.find((w) => w.id === id)?.tabs.forEach((t) => leaves(t.root).forEach((p) => closePane(p)));
    update((l) => {
      const workspaces = l.workspaces.filter((w) => w.id !== id);
      if (!workspaces.length) workspaces.push(newWorkspace(""));
      return { ...l, workspaces, workspace: workspaces.some((w) => w.id === l.workspace) ? l.workspace : workspaces[0].id };
    });
  };
  const addWorkspace = (path: string, then: () => void) => {
    const w = newWorkspace(path);
    update((l) => ({ ...l, workspaces: [...l.workspaces, w], workspace: w.id }));
    then();
  };
  const startWorkspace = () =>
    setModal({
      title: "new workspace",
      items: [
        {
          label: "Shell",
          hint: "in your home folder",
          run: () => addWorkspace("", () => runAgent(choices()[0], (id) => update((l) => mapTab(l, (t) => ({ ...t, root: { pane: id }, focus: id }))))),
        },
        {
          label: "Choose folder…",
          hint: "then pick shell or agent",
          run: async () => {
            const path = await open({ directory: true, title: "New workspace folder" });
            if (typeof path === "string") addWorkspace(path, () => spawnPane("here"));
          },
        },
      ],
    });
  const cycleTab = (d: number) =>
    update((l) =>
      mapWs(l, (w) => {
        const i = w.tabs.findIndex((t) => t.id === activeTab(w).id);
        return { ...w, tab: w.tabs[(i + d + w.tabs.length) % w.tabs.length].id };
      }),
    );
  const gotoWorkspace = (i: number) => update((l) => (l.workspaces[i] ? { ...l, workspace: l.workspaces[i].id } : l));
  const toggleTheme = () =>
    setThemeState((t) => {
      const n = t === "dark" ? "light" : "dark";
      store("theme", n);
      return n;
    });
  /** Saves a rename; an empty name goes back to the automatic one. */
  const applyRename = (r: NonNullable<Renaming>, v: string | null) => {
    setRenaming(null);
    if (v === null) return;
    const name = v.trim() || undefined;
    if (r.kind === "ws") update((l) => mapWs(l, (w) => ({ ...w, name }), r.id));
    else if (r.kind === "tab") update((l) => mapTab(l, (t) => ({ ...t, name }), r.id));
    else
      update((l) => {
        const names = { ...l.names };
        if (name) names[r.id] = name;
        else delete names[r.id];
        return { ...l, names };
      });
  };
  /** Moves focus to the nearest pane on screen in direction (dx, dy). */
  const moveFocus = (dx: number, dy: number) => {
    const cur = ref.current && activeTab(activeWs(ref.current)).focus;
    const els = [...document.querySelectorAll<HTMLElement>(".stage [data-pane]")];
    const from = els.find((e) => +e.dataset.pane! === cur)?.getBoundingClientRect();
    if (!from) return;
    let best: [number, number] | undefined;
    for (const e of els) {
      const r = e.getBoundingClientRect();
      const gap = dx ? (dx > 0 ? r.left - from.right : from.left - r.right) : dy > 0 ? r.top - from.bottom : from.top - r.bottom;
      if (gap < -2) continue;
      const off = dx ? Math.abs(r.top + r.height / 2 - (from.top + from.height / 2)) : Math.abs(r.left + r.width / 2 - (from.left + from.width / 2));
      const score = gap + off / 4;
      if (+e.dataset.pane! !== cur && (!best || score < best[0])) best = [score, +e.dataset.pane!];
    }
    if (best) focusPane(best[1]);
  };

  // ---- right-click menus (same items as herdr's) ----

  const at = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    return { x: e.clientX, y: e.clientY };
  };
  const paneMenu = (e: React.MouseEvent, id: number) => {
    focusPane(id); // splits act on the focused pane
    const custom = !!ref.current?.names?.[id];
    setMenu({
      ...at(e),
      items: [
        { label: "Rename pane", run: () => setRenaming({ kind: "pane", id: String(id) }) },
        ...(custom ? [{ label: "Clear pane name", run: () => applyRename({ kind: "pane", id: String(id) }, "") }] : []),
        { label: "Split right", run: () => spawnPane("right") },
        { label: "Split down", run: () => spawnPane("down") },
        { label: "Close pane", danger: true, run: () => closePane(id) },
      ],
    });
  };
  const tabMenu = (e: React.MouseEvent, t: Tab) =>
    setMenu({
      ...at(e),
      items: [
        { label: "New tab", run: () => spawnPane("tab") },
        { label: "Rename", run: () => setRenaming({ kind: "tab", id: t.id }) },
        { label: "Close", danger: true, run: () => closeTab(t.id) },
      ],
    });
  const wsMenu = (e: React.MouseEvent, w: Workspace) =>
    setMenu({
      ...at(e),
      items: [
        { label: "Rename", run: () => setRenaming({ kind: "ws", id: w.id }) },
        { label: "Close", danger: true, run: () => closeWorkspace(w.id) },
      ],
    });

  const commands: Item[] = [
    { label: "Split right", keys: K.right, run: () => spawnPane("right") },
    { label: "Split down", keys: K.down, run: () => spawnPane("down") },
    { label: "New tab", keys: K.tab, run: () => spawnPane("tab") },
    { label: "Close pane", keys: K.close, run: () => closePane(layout ? activeTab(activeWs(layout)).focus : undefined) },
    { label: "Close tab", run: () => layout && closeTab(activeTab(activeWs(layout)).id) },
    { label: "New workspace…", keys: K.workspace, run: startWorkspace },
    { label: "Rename workspace", run: () => layout && setRenaming({ kind: "ws", id: activeWs(layout).id }) },
    { label: "Close workspace", run: () => layout && closeWorkspace(activeWs(layout).id) },
    { label: "Settings…", keys: K.settings, run: () => setModal({ settings: true }) },
    { label: "Next tab", keys: K.nextTab, run: () => cycleTab(1) },
    { label: "Previous tab", keys: K.prevTab, run: () => cycleTab(-1) },
    { label: `Switch to ${theme === "dark" ? "light" : "dark"} theme`, keys: K.theme, run: toggleTheme },
  ];

  // ---- wiring ----

  useEffect(() => {
    client.onStatus = setStatus;
    client.onOpen = async () => {
      const [lm, pm, am] = await Promise.all([client.request({ t: "layout" }), client.request({ t: "list" }), client.request({ t: "agents" })]);
      setAgents({ agents: am.agents, accounts: am.accounts });
      const list: ({ id: number } & PaneInfo)[] = pm.panes;
      setPanes(Object.fromEntries(list.map((p) => [p.id, { title: p.title, cwd: p.cwd, state: p.state }])));
      ref.current = restore(lm.layout, list.map((p) => p.id));
      update((l) => l);
    };
    client.onEvent = (m) => {
      if (m.t === "layout" && m.layout) {
        ref.current = m.layout;
        setLayoutState(m.layout);
      } else if (m.t === "exit") {
        client.drop(m.id);
        update((l) => prune(l, new Set(allPanes(l).filter((p) => p !== m.id))));
      } else if (m.t === "cwd") {
        setPanes((p) => ({ ...p, [m.id]: { ...BLANK, ...p[m.id], cwd: m.cwd } }));
      } else if (m.t === "state") {
        setPanes((p) => ({ ...p, [m.id]: { ...BLANK, ...p[m.id], state: m.state } }));
        notifyIfAway(m.id, m.state);
      } else if (m.t === "agents") {
        setAgents({ agents: m.agents, accounts: m.accounts });
      } else if (m.t === "error") setStatus(m.error);
    };
    client.connect();

    const chords: Record<string, () => void> = {
      KeyP: () => setModal({ title: "commands", filter: true, items: [] }), // items filled at render
      KeyD: () => spawnPane("right"),
      KeyE: () => spawnPane("down"),
      KeyT: () => spawnPane("tab"),
      KeyW: () => closePane(ref.current ? activeTab(activeWs(ref.current)).focus : undefined),
      KeyN: startWorkspace,
      KeyL: toggleTheme,
      Comma: () => setModal({ settings: true }),
      ArrowLeft: () => moveFocus(-1, 0),
      ArrowRight: () => moveFocus(1, 0),
      ArrowUp: () => moveFocus(0, -1),
      ArrowDown: () => moveFocus(0, 1),
    };
    const onKey = (e: KeyboardEvent) => {
      let act: (() => void) | undefined;
      const typing = e.target instanceof HTMLInputElement;
      if (e.ctrlKey && e.shiftKey && !e.altKey) {
        act = chords[e.code];
        const digit = /^Digit([1-9])$/.exec(e.code); // e.code: works on every keyboard layout
        if (digit) act = () => gotoWorkspace(+digit[1] - 1);
      } else if (e.ctrlKey && !e.shiftKey && (e.code === "PageUp" || e.code === "PageDown")) {
        act = () => cycleTab(e.code === "PageUp" ? -1 : 1);
      } else if (e.key === "Enter" && !typing && !modalRef.current && ref.current && !activeTab(activeWs(ref.current)).root) {
        act = () => spawnPane("here");
      }
      if (!act || modalRef.current) return;
      e.preventDefault();
      e.stopPropagation(); // keep the chord away from the terminal
      act();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    client.setTheme(theme);
  }, [theme]);

  /** Desktop notification when an agent needs you or finishes and you're not looking at it. */
  const notifyIfAway = async (id: number, state: string) => {
    if (state !== "needs" && state !== "done") return;
    const l = ref.current;
    const looking = document.hasFocus() && l && activeTab(activeWs(l)).focus === id;
    if (looking) return;
    if (!(await isPermissionGranted()) && (await requestPermission()) !== "granted") return;
    const name = l?.names?.[id] || panesRef.current[id]?.title || "pane";
    sendNotification({ title: state === "needs" ? `${name} needs you` : `${name} is done`, body: "kaptn" });
  };

  const ws = layout && activeWs(layout);
  const tab = ws && activeTab(ws);
  // Looking at a finished pane acknowledges it: done → idle.
  const focusedState = tab?.focus !== undefined ? panes[tab.focus]?.state : undefined;
  useEffect(() => {
    const ack = () => tab?.focus !== undefined && focusedState === "done" && document.hasFocus() && client.send({ t: "seen", id: tab.focus });
    ack();
    window.addEventListener("focus", ack);
    return () => window.removeEventListener("focus", ack);
  }, [tab?.focus, focusedState]);
  useEffect(() => {
    if (!modal && !menu && !renaming && tab?.focus !== undefined) setTimeout(() => client.focus(tab.focus!), 0);
  }, [tab?.id, tab?.focus, modal, menu, renaming]);

  if (!layout || !ws || !tab) return <div className="boot">{status ?? "connecting to kaptn daemon…"}</div>;

  const isRenaming = (kind: "ws" | "tab" | "pane", id: string) => renaming?.kind === kind && renaming.id === id;
  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">KAPTN</div>
        <div className="section">// workspaces</div>
        {layout.workspaces.map((w, i) => (
          <div
            key={w.id}
            className={"workspace" + (w.id === ws.id ? " active" : "")}
            onClick={() => gotoWorkspace(i)}
            onContextMenu={(e) => wsMenu(e, w)}
          >
            <span className="num">#{i + 1}</span>
            <Dot state={worst(w.tabs.flatMap((t) => leaves(t.root).map((p) => panes[p]?.state)))} />
            <div className="workspace-text">
              {isRenaming("ws", w.id) ? (
                <Rename value={w.name ?? wsName(w)} onDone={(v) => applyRename(renaming!, v)} />
              ) : (
                <div className="workspace-name">{wsName(w)}</div>
              )}
              <div className="workspace-path">{wsDir(w) || "~"}</div>
            </div>
            {i < 9 && <Keys k={`Ctrl+Shift+${i + 1}`} />}
          </div>
        ))}
        <button className="action" onClick={startWorkspace}>
          + new workspace <Keys k={K.workspace} />
        </button>
        <div className="grow" />
        <button className="action" onClick={() => setModal({ settings: true })}>
          settings <Keys k={K.settings} />
        </button>
      </aside>

      <main>
        <div className="tabs">
          {ws.tabs.map((t, i) => (
            <div
              key={t.id}
              className={"tab" + (t.id === tab.id ? " active" : "")}
              onClick={() => update((l) => mapWs(l, (w) => ({ ...w, tab: t.id })))}
              onContextMenu={(e) => tabMenu(e, t)}
            >
              <span className="num">#{i + 1}</span>
              <Dot state={worst(leaves(t.root).map((p) => panes[p]?.state))} />
              {isRenaming("tab", t.id) ? (
                <Rename value={t.name ?? ""} onDone={(v) => applyRename(renaming!, v)} />
              ) : (
                <span className="tab-label">{tabName(t)}</span>
              )}
              <span className="x" onClick={(e) => (e.stopPropagation(), closeTab(t.id))}>
                ×
              </span>
            </div>
          ))}
          <button className="tab-new" onClick={() => spawnPane("tab")}>
            + <Keys k={K.tab} />
          </button>
          <div className="grow" />
          <span className="hints">
            split <Keys k={K.right} /> <Keys k={K.down} /> close <Keys k={K.close} /> move <kbd>CTRL⇧←↑→↓</kbd>
          </span>
        </div>
        <div className="stage">
          {tab.root ? (
            <SplitView
              node={tab.root}
              path=""
              focus={tab.focus}
              name={paneName}
              state={(id) => panes[id]?.state}
              renaming={renaming?.kind === "pane" ? +renaming.id : undefined}
              onRename={(v) => applyRename(renaming!, v)}
              onFocus={focusPane}
              onClose={closePane}
              onMenu={paneMenu}
              onRatio={(path, r, done) => update((l) => mapTab(l, (t) => ({ ...t, root: t.root && setRatio(t.root, path, r) })), done)}
            />
          ) : (
            <div className="empty" onClick={() => spawnPane("here")}>
              <div className="empty-title">{wsName(ws)}</div>
              <div>
                // no panes here. new pane <kbd>ENTER</kbd>
              </div>
            </div>
          )}
        </div>
        {status && (
          <div className="status" onClick={() => setStatus(null)}>
            {status}
          </div>
        )}
      </main>

      {modal && "settings" in modal && (
        <Settings
          theme={theme}
          setTheme={(t) => t !== theme && toggleTheme()}
          agents={agentInfo.agents}
          accounts={agentInfo.accounts}
          commands={commands.filter((c) => c.label !== "Settings…")}
          onAddAccount={(agent, name) => createAccount(agent, name, placePane)}
          onRemoveAccount={(id) => client.request({ t: "removeaccount", id }).then((m) => m.t === "agents" && setAgents({ agents: m.agents, accounts: m.accounts }))}
          onOpen={(agent, account) => openAgent(agent, account)}
          onClose={() => setModal(null)}
        />
      )}
      {modal && "ask" in modal && <Ask title={modal.ask} onAnswer={modal.onAnswer} onClose={() => setModal(null)} />}
      {modal && "items" in modal && (
        <Palette
          key={modal.title} // a new modal is a fresh list: no leftover filter text or selection
          title={modal.title}
          start={modal.start}
          filter={modal.filter}
          items={modal.filter ? commands : modal.items}
          onClose={() => setModal(null)}
        />
      )}
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

type SplitProps = {
  node: Node;
  path: string;
  focus?: number;
  name: (id: number) => string;
  state: (id: number) => string | undefined;
  renaming?: number;
  onRename: (v: string | null) => void;
  onFocus: (id: number) => void;
  onClose: (id: number) => void;
  onMenu: (e: React.MouseEvent, id: number) => void;
  onRatio: (path: string, ratio: number, done: boolean) => void;
};

function SplitView(props: SplitProps) {
  const { node, path } = props;
  if ("pane" in node) return <Leaf id={node.pane} {...props} />;
  const drag = (e: React.MouseEvent) => {
    e.preventDefault();
    const box = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
    let r = node.ratio;
    const move = (ev: MouseEvent) => {
      r = node.dir === "row" ? (ev.clientX - box.left) / box.width : (ev.clientY - box.top) / box.height;
      props.onRatio(path, r, false); // live, local only
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("dragging", "row", "col");
      props.onRatio(path, r, true); // persist once
    };
    document.body.classList.add("dragging", node.dir);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  return (
    <div className={"split " + node.dir}>
      <div className="cell" style={{ flex: `${node.ratio} 1 0` }}>
        <SplitView {...props} node={node.a} path={path + "a"} />
      </div>
      <div className="divider" onMouseDown={drag} />
      <div className="cell" style={{ flex: `${1 - node.ratio} 1 0` }}>
        <SplitView {...props} node={node.b} path={path + "b"} />
      </div>
    </div>
  );
}

function Leaf({ id, focus, name, state, renaming, onRename, onFocus, onClose, onMenu }: SplitProps & { id: number }) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const e = client.entry(id);
    body.current!.appendChild(e.el);
    client.show(id);
    const ro = new ResizeObserver(() => client.show(id));
    ro.observe(body.current!);
    return () => {
      ro.disconnect();
      e.el.remove();
    };
  }, [id]);
  return (
    <div
      className={"leaf" + (focus === id ? " focused" : "")}
      data-pane={id}
      onMouseDown={(e) => e.button === 0 && focus !== id && onFocus(id)}
      onContextMenu={(e) => onMenu(e, id)}
    >
      <div className="leaf-head">
        <span className="num">#{id}</span>
        <Dot state={state(id)} />
        {renaming === id ? <Rename value={name(id)} onDone={onRename} /> : <span className="leaf-title">{name(id)}</span>}
        <span className="x" onMouseDown={(e) => e.stopPropagation()} onClick={() => onClose(id)}>
          ×
        </span>
      </div>
      <div className="leaf-body" ref={body} />
    </div>
  );
}
