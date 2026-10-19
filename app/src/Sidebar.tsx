// The workspace list on the left, and the app-wide buttons under it.
import { K } from "./commands";
import { useReorder } from "./drag";
import { activeWs, leaves, worst, type Layout, type Workspace } from "./layout";
import { wsName, type Panes } from "./names";
import { BarChart3, Brain, GripVertical, History, Plus, Settings as SettingsIcon, Workflow } from "lucide-react";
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
  factory: boolean;
  onFactory: () => void;
  onSessions: () => void;
  onMemory: () => void;
  onUsage: () => void;
  onSettings: () => void;
};

export function Sidebar({ layout, panes, renaming, onRename, onStartRename, onReorder, onGoto, onMenu, onNew, factory, onFactory, onSessions, onMemory, onUsage, onSettings }: Props) {
  const drag = useReorder("y", onReorder);
  const active = factory ? undefined : activeWs(layout).id;
  return (
    <aside className="sidebar">
      <div className="brand">KAPTN</div>
      <h2 className="section">Workspaces</h2>
      {layout.workspaces.map((w, i) => (
        <div
          key={w.id}
          data-reorder
          style={drag.style(i)}
          onPointerDown={(e) => drag.start(e, i)}
          className={"workspace reorder" + (w.id === active ? " active" : "")}
          title={(i < 9 ? `Ctrl+Shift+${i + 1} · ` : "") + "Double-click to rename · Drag to reorder · Right-click for options"}
          onClick={() => onGoto(i)}
          onContextMenu={(e) => onMenu(e, w)}
          // On the row, not the name: the drag gesture captures the pointer on the row.
          onDoubleClick={(e) => !(e.target as HTMLElement).closest(".rename") && onStartRename(w.id)}
          {...rowKeys(() => onGoto(i), (e) => onMenu(e, w))}
          aria-current={w.id === active}
        >
          <span className="grip" aria-hidden>
            <GripVertical size={14} />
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
            <div className="workspace-path" title={w.path}>
              {w.path || "~"}
            </div>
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
