// The workspace list on the left, and the app-wide buttons under it.
import { K } from "./commands";
import { useReorder } from "./drag";
import { activeWs, leaves, worst, type Layout, type Workspace } from "./layout";
import { wsName, type Panes } from "./names";
import { Dot, Keys, Rename, rowKeys } from "./Palette";

type Props = {
  layout: Layout;
  panes: Panes;
  /** Id of the workspace being renamed. */
  renaming?: string;
  onRename: (v: string | null) => void;
  onReorder: (from: number, to: number) => void;
  onGoto: (i: number) => void;
  onMenu: (e: React.MouseEvent | React.KeyboardEvent, w: Workspace) => void;
  onNew: () => void;
  onUsage: () => void;
  onSettings: () => void;
};

export function Sidebar({ layout, panes, renaming, onRename, onReorder, onGoto, onMenu, onNew, onUsage, onSettings }: Props) {
  const drag = useReorder("y", onReorder);
  return (
    <aside className="sidebar">
      <div className="brand">KAPTN</div>
      <div className="section">// workspaces</div>
      {layout.workspaces.map((w, i) => (
        <div
          key={w.id}
          data-reorder
          style={drag.style(i)}
          onPointerDown={(e) => drag.start(e, i)}
          className={"workspace reorder" + (w.id === activeWs(layout).id ? " active" : "")}
          title="drag to reorder · right-click for options"
          onClick={() => onGoto(i)}
          onContextMenu={(e) => onMenu(e, w)}
          {...rowKeys(() => onGoto(i), (e) => onMenu(e, w))}
        >
          <span className="grip" title="drag to reorder">⠿</span>
          <span className="dot-slot">
            <Dot state={worst(w.tabs.flatMap((t) => leaves(t.root).map((p) => panes[p]?.state)))} />
          </span>
          <div className="workspace-text">
            {renaming === w.id ? <Rename value={w.name ?? wsName(w)} onDone={onRename} /> : <div className="workspace-name">{wsName(w)}</div>}
            <div className="workspace-path" title={w.path}>
              {w.path || "~"}
            </div>
          </div>
          {i < 9 && <Keys k={`Ctrl+Shift+${i + 1}`} />}
        </div>
      ))}
      <button className="action new-ws" onClick={onNew}>
        + new workspace <Keys k={K.workspace} />
      </button>
      <div className="grow" />
      <button className="action" onClick={onUsage}>
        usage <Keys k={K.usage} />
      </button>
      <button className="action" onClick={onSettings}>
        settings <Keys k={K.settings} />
      </button>
    </aside>
  );
}
