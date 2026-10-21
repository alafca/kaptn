// The workspace list on the left, and the app-wide buttons under it.
import { K } from "./commands";
import { useReorder } from "./drag";
import { activeWs, leaves, worst, type Layout, type Workspace } from "./layout";
import { wsName, type Panes } from "./names";
import { BarChart3, Brain, History, House, Plus, Settings as SettingsIcon, Workflow } from "lucide-react";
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
  /** The flow factory is shown (no workspace is, then). */
  /** What fills the right side instead of a workspace, if anything. */
  main: "home" | "factory" | null;
  /** The Captain: working, or waiting for the user (the Home row's dot). */
  captain: { busy: boolean; asks: unknown[] };
  onFactory: () => void;
  onHome: () => void;
  onSessions: () => void;
  onMemory: () => void;
  onUsage: () => void;
  onSettings: () => void;
};

export function Sidebar({ layout, panes, renaming, onRename, onStartRename, onReorder, onGoto, onMenu, onNew, main, captain, onFactory, onHome, onSessions, onMemory, onUsage, onSettings }: Props) {
  const drag = useReorder("y", onReorder);
  const [home, factory] = [main === "home", main === "factory"];
  const active = main ? undefined : activeWs(layout).id;
  return (
    <aside className="sidebar">
      <div className="brand">KAPTN</div>
      <button className={"action" + (home ? " on" : "")} aria-current={home} title="The Captain, what needs you, and your recent projects" onClick={onHome}>
        <House size={14} aria-hidden /> Home
        <span className="grow" />
        <Dot state={captain.asks.length ? "needs" : captain.busy ? "working" : undefined} />
      </button>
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
          title={`${w.path || "~"}\n` + (i < 9 ? `Ctrl+Shift+${i + 1} · ` : "") + "Double-click to rename · Drag to reorder · Right-click for options"}
          onClick={() => onGoto(i)}
          onContextMenu={(e) => onMenu(e, w)}
          // On the row, not the name: the drag gesture captures the pointer on the row.
          onDoubleClick={(e) => !(e.target as HTMLElement).closest(".rename") && onStartRename(w.id)}
          {...rowKeys(() => onGoto(i), (e) => onMenu(e, w))}
          aria-current={w.id === active}
        >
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
        <Plus size={14} aria-hidden /> New workspace
      </button>
      <div className="grow" />
      <button className="action" title="Past conversations of every account, to continue one" onClick={onSessions}>
        <History size={14} aria-hidden /> Sessions
      </button>
      <button className="action" title="What agents read before they start: their instructions and notes" onClick={onMemory}>
        <Brain size={14} aria-hidden /> Memory
      </button>
      <button className={"action" + (factory ? " on" : "")} aria-current={factory} title="Make and save flows: teams of agents to run" onClick={onFactory}>
        <Workflow size={14} aria-hidden /> Flow factory
      </button>
      <button className="action" title={`Usage (${K.usage})`} onClick={onUsage}>
        <BarChart3 size={14} aria-hidden /> Usage
      </button>
      <button className="action" title={`Settings (${K.settings})`} onClick={onSettings}>
        <SettingsIcon size={14} aria-hidden /> Settings
      </button>
    </aside>
  );
}
