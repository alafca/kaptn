// The workspace list on the left, and the app-wide buttons under it.
import { K, type Main } from "./commands";
import { useReorder } from "./drag";
import { activeWs, leaves, worst, type Layout, type Workspace } from "./layout";
import { wsName, type Panes } from "./names";
import { Anchor, BarChart3, Brain, History, House, PanelLeftClose, PanelLeftOpen, Plus, Settings as SettingsIcon, Workflow } from "lucide-react";
import { Dot, Rename, rowKeys } from "./widgets";

type Props = {
  layout: Layout;
  panes: Panes;
  /** Id of the workspace being renamed. */
  renaming?: string;
  onRename: (v: string | null) => void;
  /** Double-click on a name: edit it in place. */
  onStartRename: (id: string) => void;
  onReorder: (from: number, to: number) => void;
  onGoto: (i: number) => void;
  onMenu: (e: React.MouseEvent | React.KeyboardEvent, w: Workspace) => void;
  onNew: () => void;
  /** What fills the right side instead of a workspace, if anything. */
  main: Main;
  /** The Captain's chats: one waiting for the user, working, or done since seen (its row's dot). */
  captain?: "needs" | "working" | "done";
  /** Something needs the user (Home's dot). */
  needs: boolean;
  onMain: (m: Exclude<Main, null>) => void;
  onSettings: () => void;
  /** Collapsed: icons, workspace initials and dots; the names in tooltips. */
  narrow: boolean;
  onToggle: () => void;
};

/** A workspace's first letters, for the collapsed sidebar: "ASM2-client" → "AS", "in2ai" → "IN". */
const initials = (name: string) => name.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toUpperCase();

/** The views under the workspaces: each row's icon, name and what it's for. */
const VIEWS = [
  ["conversations", History, "Conversations", `Past conversations from every account. Open one to continue it (${K.conversations})`],
  ["memory", Brain, "Memory", `The instructions and notes agents read before they start (${K.memory})`],
  ["flows", Workflow, "Flows", "Make flows (teams of agents), run them, and follow their runs"],
  ["usage", BarChart3, "Usage", `Tokens and limits per account (${K.usage})`],
] as const;

export function Sidebar({ layout, panes, renaming, onRename, onStartRename, onReorder, onGoto, onMenu, onNew, main, captain, needs, onMain, onSettings, narrow, onToggle }: Props) {
  const drag = useReorder("y", onReorder);
  const active = main ? undefined : activeWs(layout).id;
  /** A row that shows a main view, marked while it's the one shown. */
  const row = (m: Exclude<Main, null>, title: string, children: React.ReactNode) => (
    <button key={m} className={"action" + (main === m ? " on" : "")} aria-current={main === m} title={title} onClick={() => onMain(m)}>
      {children}
    </button>
  );
  return (
    <aside className={"sidebar" + (narrow ? " narrow" : "")}>
      <div className="brand">
        <span className="side-label">KAPTN</span>
        <button className="icon-btn" title={`${narrow ? "Expand" : "Collapse"} the sidebar (${K.sidebar})`} aria-label={narrow ? "Expand the sidebar" : "Collapse the sidebar"} aria-expanded={!narrow} onClick={onToggle}>
          {narrow ? <PanelLeftOpen size={16} aria-hidden /> : <PanelLeftClose size={16} aria-hidden />}
        </button>
      </div>
      {row(
        "home",
        `What needs you, what's running, and your recent folders (${K.home})`,
        <>
          <House size={14} aria-hidden /> <span className="side-label">Home</span>
          <span className="grow" />
          <Dot state={needs ? "needs" : undefined} />
        </>,
      )}
      {row(
        "captain",
        `Your chats with the Captain, the agent that runs kaptn for you (${K.captain})`,
        <>
          <Anchor size={14} aria-hidden /> <span className="side-label">Captain</span>
          <span className="grow" />
          <Dot state={captain} />
        </>,
      )}
      <hr className="side-rule" />
      <h2 className="section">Workspaces</h2>
      {layout.workspaces.map((w, i) => (
        <div
          key={w.id}
          data-reorder
          data-path={w.path}
          style={drag.style(i)}
          onPointerDown={(e) => drag.start(e, i)}
          className={"workspace reorder" + (w.id === active ? " active" : "")}
          title={`${wsName(w)} · ${w.path || "~"}\n` + (i < 9 ? `Ctrl+Shift+${i + 1} · ` : "") + "Double-click to rename · Drag to reorder · Right-click for options"}
          onClick={() => onGoto(i)}
          onContextMenu={(e) => onMenu(e, w)}
          // On the row, not the name: the drag gesture captures the pointer on the row.
          onDoubleClick={(e) => !(e.target as HTMLElement).closest(".rename") && onStartRename(w.id)}
          {...rowKeys(() => onGoto(i), (e) => onMenu(e, w))}
          aria-current={w.id === active}
        >
          <span className="ws-initial" aria-hidden>
            {initials(wsName(w))}
          </span>
          <span className="dot-slot">
            <Dot state={worst(w.tabs.flatMap((t) => leaves(t.root).map((p) => panes[p]?.state)))} />
          </span>
          <div className="workspace-text">
            {renaming === w.id ? (
              <Rename value={wsName(w)} onDone={onRename} />
            ) : (
              <div className="workspace-name">
                {wsName(w)}
              </div>
            )}
          </div>
        </div>
      ))}
      <button className="action new-ws" title={`New workspace (${K.workspace})`} onClick={onNew}>
        <Plus size={14} aria-hidden /> <span className="side-label">New workspace</span>
      </button>
      <div className="grow" />
      {VIEWS.map(([m, Icon, name, title]) =>
        row(
          m,
          title,
          <>
            <Icon size={14} aria-hidden /> <span className="side-label">{name}</span>
          </>,
        ),
      )}
      <button className="action" title={`Settings (${K.settings})`} onClick={onSettings}>
        <SettingsIcon size={14} aria-hidden /> <span className="side-label">Settings</span>
      </button>
    </aside>
  );
}
