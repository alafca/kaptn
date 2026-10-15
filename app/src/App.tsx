import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { client, type ThemeName } from "./client";
import { leaves, prune, setRatio, split, uid, type Layout, type Node, type Project, type Tab } from "./layout";
import { Keys, Palette, type Item } from "./Palette";

// ponytail: agents are hardcoded until agents/*.toml lands with accounts (M3).
const AGENTS: { label: string; hint: string; cmd?: string[] }[] = [
  { label: "Shell", hint: "default shell" },
  { label: "Claude Code", hint: "claude", cmd: ["claude"] },
  { label: "Codex", hint: "codex", cmd: ["codex"] },
  { label: "opencode", hint: "opencode", cmd: ["opencode"] },
];

const K = {
  palette: "Ctrl+Shift+P",
  right: "Ctrl+Shift+D",
  down: "Ctrl+Shift+E",
  tab: "Ctrl+Shift+T",
  close: "Ctrl+Shift+W",
  project: "Ctrl+Shift+O",
  prevTab: "Ctrl+PageUp",
  nextTab: "Ctrl+PageDown",
  theme: "Ctrl+Shift+L",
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

const newProject = (path: string): Project => {
  const tab = uid();
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? "home";
  return { id: uid(), name, path, tab, tabs: [{ id: tab, name: "", root: null }] };
};

const activeProject = (l: Layout) => l.projects.find((p) => p.id === l.project) ?? l.projects[0];
const activeTab = (p: Project) => p.tabs.find((t) => t.id === p.tab) ?? p.tabs[0];
const allPanes = (l: Layout) => l.projects.flatMap((p) => p.tabs.flatMap((t) => leaves(t.root)));
const mapProject = (l: Layout, f: (p: Project) => Project): Layout => {
  const id = activeProject(l).id;
  return { ...l, projects: l.projects.map((p) => (p.id === id ? f(p) : p)) };
};
const mapTab = (l: Layout, f: (t: Tab) => Tab) =>
  mapProject(l, (p) => {
    const id = activeTab(p).id;
    return { ...p, tabs: p.tabs.map((t) => (t.id === id ? f(t) : t)) };
  });

/** Turns whatever the daemon stored into a valid layout over the panes that are actually alive. */
function restore(raw: unknown, alive: number[]): Layout {
  const ok = raw && typeof raw === "object" && Array.isArray((raw as Layout).projects) && (raw as Layout).projects.length;
  let l = ok ? prune(raw as Layout, new Set(alive)) : { projects: [newProject("")], project: "" };
  if (!l.projects.some((p) => p.id === l.project)) l = { ...l, project: l.projects[0].id };
  // Panes the layout doesn't know about (an older window, the CLI) get a tab so they're never invisible.
  const orphans = alive.filter((id) => !allPanes(l).includes(id));
  if (orphans.length) {
    const root = orphans.slice(1).reduce<Node>((n, id, i) => split(n, orphans[i], "row", id), { pane: orphans[0] });
    const tab: Tab = { id: uid(), name: "", root, focus: orphans[0] };
    l = { ...l, projects: l.projects.map((p, i) => (i === 0 ? { ...p, tabs: [...p.tabs, tab] } : p)) };
  }
  return l;
}

type Modal = { kind: "palette" } | { kind: "picker"; then: (id: number) => void } | null;

export default function App() {
  const [layout, setLayoutState] = useState<Layout | null>(null);
  const ref = useRef<Layout | null>(null);
  const [titles, setTitles] = useState<Record<number, string>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [modal, setModalState] = useState<Modal>(null);
  const modalRef = useRef<Modal>(null);
  const [theme, setThemeState] = useState<ThemeName>(stored("theme", "dark") as ThemeName);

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

  // ---- actions (read state through refs: the key handler is registered once) ----

  const pick = (then: (id: number) => void) => setModal({ kind: "picker", then });
  const spawnPane = (where: "right" | "down" | "tab" | "here") =>
    pick((id) =>
      update((l) => {
        if (where === "tab") {
          const tab: Tab = { id: uid(), name: "", root: { pane: id }, focus: id };
          return mapProject(l, (p) => ({ ...p, tabs: [...p.tabs, tab], tab: tab.id }));
        }
        return mapTab(l, (t) => ({
          ...t,
          root: where === "here" ? { pane: id } : split(t.root, t.focus, where === "right" ? "row" : "col", id),
          focus: id,
        }));
      }),
    );
  const runAgent = async (a: (typeof AGENTS)[number], then: (id: number) => void) => {
    store("agent", a.label);
    const p = ref.current && activeProject(ref.current);
    const m = await client.request({ t: "spawn", cmd: a.cmd, cwd: p?.path || undefined, cols: 80, rows: 24 });
    if (m.t === "error") return setStatus(m.error);
    setTitles((t) => ({ ...t, [m.id]: m.title }));
    then(m.id);
  };
  const focusPane = (id: number) => update((l) => mapTab(l, (t) => ({ ...t, focus: id })));
  const closePane = (id?: number) => id !== undefined && client.send({ t: "kill", id });
  const closeTab = (tabId: string) => {
    const p = activeProject(ref.current!);
    leaves(p.tabs.find((t) => t.id === tabId)?.root ?? null).forEach((id) => closePane(id));
    update((l) =>
      mapProject(l, (p) => {
        const tabs = p.tabs.filter((t) => t.id !== tabId);
        if (!tabs.length) tabs.push({ id: uid(), name: "", root: null });
        return { ...p, tabs, tab: tabs.some((t) => t.id === p.tab) ? p.tab : tabs[tabs.length - 1].id };
      }),
    );
  };
  const closeProject = (id: string) => {
    const p = ref.current!.projects.find((p) => p.id === id);
    p?.tabs.forEach((t) => leaves(t.root).forEach((pane) => closePane(pane)));
    update((l) => {
      const projects = l.projects.filter((p) => p.id !== id);
      if (!projects.length) projects.push(newProject(""));
      return { projects, project: projects.some((p) => p.id === l.project) ? l.project : projects[0].id };
    });
  };
  const openProject = async () => {
    const path = await open({ directory: true, title: "Open project folder" });
    if (typeof path !== "string") return;
    const existing = ref.current!.projects.find((p) => p.path === path);
    if (existing) return update((l) => ({ ...l, project: existing.id }));
    const p = newProject(path);
    update((l) => ({ ...l, projects: [...l.projects, p], project: p.id }));
    spawnPane("here");
  };
  const cycleTab = (d: number) =>
    update((l) =>
      mapProject(l, (p) => {
        const i = p.tabs.findIndex((t) => t.id === activeTab(p).id);
        return { ...p, tab: p.tabs[(i + d + p.tabs.length) % p.tabs.length].id };
      }),
    );
  const gotoProject = (i: number) => update((l) => (l.projects[i] ? { ...l, project: l.projects[i].id } : l));
  const toggleTheme = () =>
    setThemeState((t) => {
      const n = t === "dark" ? "light" : "dark";
      store("theme", n);
      return n;
    });
  /** Moves focus to the nearest pane on screen in direction (dx, dy). */
  const moveFocus = (dx: number, dy: number) => {
    const cur = ref.current && activeTab(activeProject(ref.current)).focus;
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

  const commands: Item[] = [
    { label: "Split right", keys: K.right, run: () => spawnPane("right") },
    { label: "Split down", keys: K.down, run: () => spawnPane("down") },
    { label: "New tab", keys: K.tab, run: () => spawnPane("tab") },
    { label: "Close pane", keys: K.close, run: () => closePane(layout ? activeTab(activeProject(layout)).focus : undefined) },
    { label: "Close tab", run: () => layout && closeTab(activeTab(activeProject(layout)).id) },
    { label: "Open project…", keys: K.project, run: openProject },
    { label: "Close project", run: () => layout && closeProject(activeProject(layout).id) },
    { label: "Next tab", keys: K.nextTab, run: () => cycleTab(1) },
    { label: "Previous tab", keys: K.prevTab, run: () => cycleTab(-1) },
    { label: `Switch to ${theme === "dark" ? "light" : "dark"} theme`, keys: K.theme, run: toggleTheme },
  ];

  // ---- wiring ----

  useEffect(() => {
    client.onStatus = setStatus;
    client.onOpen = async () => {
      const [lm, pm] = await Promise.all([client.request({ t: "layout" }), client.request({ t: "list" })]);
      const panes: { id: number; title: string }[] = pm.panes;
      setTitles(Object.fromEntries(panes.map((p) => [p.id, p.title])));
      ref.current = restore(lm.layout, panes.map((p) => p.id));
      update((l) => l);
    };
    client.onEvent = (m) => {
      if (m.t === "layout" && m.layout) {
        ref.current = m.layout;
        setLayoutState(m.layout);
      } else if (m.t === "exit") {
        client.drop(m.id);
        update((l) => prune(l, new Set(allPanes(l).filter((p) => p !== m.id))));
      } else if (m.t === "error") setStatus(m.error);
    };
    client.connect();

    const chords: Record<string, () => void> = {
      KeyP: () => setModal({ kind: "palette" }),
      KeyD: () => spawnPane("right"),
      KeyE: () => spawnPane("down"),
      KeyT: () => spawnPane("tab"),
      KeyW: () => closePane(ref.current ? activeTab(activeProject(ref.current)).focus : undefined),
      KeyO: openProject,
      KeyL: toggleTheme,
      ArrowLeft: () => moveFocus(-1, 0),
      ArrowRight: () => moveFocus(1, 0),
      ArrowUp: () => moveFocus(0, -1),
      ArrowDown: () => moveFocus(0, 1),
    };
    const onKey = (e: KeyboardEvent) => {
      let act: (() => void) | undefined;
      if (e.ctrlKey && e.shiftKey && !e.altKey) {
        act = chords[e.code];
        const digit = /^Digit([1-9])$/.exec(e.code); // e.code: works on every keyboard layout
        if (digit) act = () => gotoProject(+digit[1] - 1);
      } else if (e.ctrlKey && !e.shiftKey && (e.code === "PageUp" || e.code === "PageDown")) {
        act = () => cycleTab(e.code === "PageUp" ? -1 : 1);
      } else if (e.key === "Enter" && !modalRef.current && ref.current && !activeTab(activeProject(ref.current)).root) {
        act = () => spawnPane("here");
      }
      if (!act || (modalRef.current && e.code !== "Escape")) return;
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

  const project = layout && activeProject(layout);
  const tab = project && activeTab(project);
  useEffect(() => {
    if (!modal && tab?.focus !== undefined) setTimeout(() => client.focus(tab.focus!), 0);
  }, [tab?.id, tab?.focus, modal]);

  if (!layout || !project || !tab) return <div className="boot">{status ?? "connecting to kaptn daemon…"}</div>;

  const lastAgent = Math.max(0, AGENTS.findIndex((a) => a.label === stored("agent", "Shell")));
  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">KAPTN</div>
        <div className="section">// projects</div>
        {layout.projects.map((p, i) => (
          <div key={p.id} className={"project" + (p.id === project.id ? " active" : "")} onClick={() => gotoProject(i)}>
            <span className="num">#{i + 1}</span>
            <div className="project-text">
              <div className="project-name">{p.name}</div>
              <div className="project-path">{p.path || "~"}</div>
            </div>
            {i < 9 && <Keys k={`Ctrl+Shift+${i + 1}`} />}
          </div>
        ))}
        <button className="action" onClick={openProject}>
          + open project <Keys k={K.project} />
        </button>
        <div className="grow" />
        <button className="action" onClick={() => setModal({ kind: "palette" })}>
          commands <Keys k={K.palette} />
        </button>
        <button className="action" onClick={toggleTheme}>
          {theme === "dark" ? "light" : "dark"} theme <Keys k={K.theme} />
        </button>
      </aside>

      <main>
        <div className="tabs">
          {project.tabs.map((t, i) => (
            <div key={t.id} className={"tab" + (t.id === tab.id ? " active" : "")} onClick={() => update((l) => mapProject(l, (p) => ({ ...p, tab: t.id })))}>
              <span className="num">#{i + 1}</span>
              <span className="tab-label">{leaves(t.root).map((id) => titles[id] ?? "pane").join(" · ") || "empty"}</span>
              <span className="x" onClick={(e) => (e.stopPropagation(), closeTab(t.id))}>×</span>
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
              titles={titles}
              onFocus={focusPane}
              onClose={closePane}
              onRatio={(path, r, done) => update((l) => mapTab(l, (t) => ({ ...t, root: t.root && setRatio(t.root, path, r) })), done)}
            />
          ) : (
            <div className="empty" onClick={() => spawnPane("here")}>
              <div className="empty-title">{project.name}</div>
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

      {modal?.kind === "palette" && <Palette title="commands" filter items={commands} onClose={() => setModal(null)} />}
      {modal?.kind === "picker" && (
        <Palette
          title={`new pane in ${project.name} · enter repeats last`}
          start={lastAgent}
          items={AGENTS.map((a) => ({ label: a.label, hint: a.hint, run: () => runAgent(a, modal.then) }))}
          onClose={() => setModal(null)}
        />
      )}
    </div>
  );
}

type SplitProps = {
  node: Node;
  path: string;
  focus?: number;
  titles: Record<number, string>;
  onFocus: (id: number) => void;
  onClose: (id: number) => void;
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
      document.body.classList.remove("dragging");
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

function Leaf({ id, focus, titles, onFocus, onClose }: SplitProps & { id: number }) {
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
    <div className={"leaf" + (focus === id ? " focused" : "")} data-pane={id} onMouseDown={() => focus !== id && onFocus(id)}>
      <div className="leaf-head">
        <span className="num">#{id}</span>
        <span className="leaf-title">{titles[id] ?? "pane"}</span>
        <span className="x" onMouseDown={(e) => e.stopPropagation()} onClick={() => onClose(id)}>
          ×
        </span>
      </div>
      <div className="leaf-body" ref={body} />
    </div>
  );
}
