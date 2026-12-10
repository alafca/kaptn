// The active workspace's tabs, plus the palette's hint (every main view has it).
import { useEffect, useState } from "react";
import { K } from "./commands";
import { useReorder, type Away } from "./drag";
import { leaves, worst, type Layout, type Side, type Tab, type Workspace } from "./layout";
import { landing, type PaneDrag } from "./Panes";
import { tabName, type Panes } from "./names";
import { GripVertical, NotebookPen, Plus, X } from "lucide-react";
import { Dot, Rename, rowKeys } from "./widgets";

type Props = {
  layout: Layout;
  ws: Workspace;
  active: Tab;
  panes: Panes;
  /** Id of the tab being renamed. */
  renaming?: string;
  onRename: (v: string | null) => void;
  /** Double-click on a name: edit it in place. */
  onStartRename: (id: string) => void;
  onReorder: (from: number, to: number) => void;
  onSelect: (id: string) => void;
  /** A tab dragged over the panes: the preview of where it would go (null: none). */
  onShow: (d: PaneDrag) => void;
  /** It dropped there: its panes go beside `target`, into that pane's tab. */
  onMerge: (tab: string, target: number, side: Side) => void;
  onMenu: (e: React.MouseEvent | React.KeyboardEvent, t: Tab) => void;
  onClose: (id: string) => void;
  onNew: () => void;
  /** The workspace's notepad, in a pop-up; `hasNotes`: it says something. */
  onNotes: () => void;
  hasNotes: boolean;
};

/** How long a dragged tab rests on another before that one shows. */
const DWELL = 400;

/** A tab dragged onto another shows that one, after a moment; dragged on down into its panes, a
 *  preview shows where the dragged tab's panes would go, and dropping there moves them in. Dropped
 *  anywhere else, the tab that was showing shows again. */
function useTabDrop(ws: Workspace, active: Tab, { onSelect, onShow, onMerge }: Pick<Props, "onSelect" | "onShow" | "onMerge">, label: (t: Tab) => string) {
  const [over, setOver] = useState<string>();
  const away = (src: Tab): Away => {
    const was = active.id;
    const mine = new Set(leaves(src.root));
    const name = label(src);
    let hovered: string | undefined;
    let switched = false;
    let timer = 0;
    let land: ReturnType<typeof landing> = {};
    const hover = (id?: string) => {
      if (id === hovered) return;
      clearTimeout(timer);
      hovered = id;
      setOver(id);
      if (id) timer = window.setTimeout(() => ((switched = true), onSelect(id)), DWELL);
    };
    const stop = () => (hover(undefined), onShow(null), switched && onSelect(was));
    return {
      move: (ev, i) => {
        const at = document.elementFromPoint(ev.clientX, ev.clientY);
        const inPanes = !!at?.closest(".stage");
        // Over the bar itself (not just in line with a tab), else a tab can't show by being passed.
        hover(at?.closest(".tabs") && i !== undefined ? ws.tabs[i].id : undefined);
        land = inPanes && mine.size ? landing(ev.clientX, ev.clientY, (id) => mine.has(id), false) : {};
        onShow(inPanes ? { label: name, x: ev.clientX, y: ev.clientY, ...land } : null);
        return inPanes;
      },
      // The tab that was showing first: a merge shows its own (and one that can't happen, as its
      // pane ended meanwhile, leaves things as they were).
      drop: () => (stop(), land.zone && land.zone !== "center" && onMerge(src.id, land.target!, land.zone)),
      cancel: stop,
    };
  };
  return { over, away };
}

export function TabBar(props: Props) {
  const { layout, ws, active, panes, renaming, onRename, onStartRename, onReorder, onSelect, onMenu, onClose, onNew, onNotes, hasNotes } = props;
  const drag = useReorder("x", onReorder);
  const drop = useTabDrop(ws, active, props, (t) => tabName(layout, panes, t));
  // The active tab in sight, also once tabs scroll; not while a tab is dragged onto another (the
  // drag measured where the tabs are).
  useEffect(() => {
    if (document.body.classList.contains("dragging")) return;
    void document.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" }); // a promise in newer Chromium: not a cleanup
  }, [active.id]);
  return (
    <div className="tabs">
      {/* Tabs narrow as they add up, then scroll; + and the hints stay. */}
      <div className="tab-list">
        {ws.tabs.map((t, i) => (
          <div
            key={t.id}
            data-reorder
            style={drag.style(i)}
            onPointerDown={(e) => drag.start(e, i, drop.away(t))}
            className={"tab reorder" + (t.id === active.id ? " active" : "") + (t.id === drop.over ? " drag-over" : "")}
            onClick={() => onSelect(t.id)}
            onContextMenu={(e) => onMenu(e, t)}
            // Middle click closes, as in a browser (no autoscroll on the press).
            onMouseDown={(e) => e.button === 1 && e.preventDefault()}
            onAuxClick={(e) => e.button === 1 && onClose(t.id)}
            // On the tab, not the name: the drag gesture captures the pointer on the tab.
            onDoubleClick={(e) => !(e.target as HTMLElement).closest(".rename, button") && onStartRename(t.id)}
          >
            <span className="grip" aria-hidden>
              <GripVertical size={14} />
            </span>
            <Dot state={worst(leaves(t.root).map((p) => panes[p]?.state))} />
            {renaming === t.id ? (
              <Rename value={tabName(layout, panes, t)} onDone={onRename} />
            ) : (
              // The name is the tab's keyboard stop (the close button can't sit inside a button).
              <span
                className="tab-label"
                title={`${tabName(layout, panes, t)} · Double-click to rename`}
                {...rowKeys(() => onSelect(t.id), (e) => onMenu(e, t))}
                aria-current={t.id === active.id}
              >
                {tabName(layout, panes, t)}
              </span>
            )}
            {/* Out of the tab order: the tab's menu (menu key) and Ctrl+Shift+W close it from the keyboard. */}
            <button className="x" tabIndex={-1} aria-label="Close tab" title="Close tab" onClick={(e) => (e.stopPropagation(), onClose(t.id))}>
              <X size={13} aria-hidden />
            </button>
          </div>
        ))}
      </div>
      <button className="tab-new" aria-label="New tab" title={`New tab (${K.tab})`} onClick={onNew}>
        <Plus size={15} aria-hidden />
      </button>
      <div className="grow" />
      <button className={"tab-new" + (hasNotes ? " has-notes" : "")} aria-label={hasNotes ? "Workspace notepad (has notes)" : "Workspace notepad"} title={`This workspace's notepad${hasNotes ? ", with notes in it" : ""} (its agents can read and edit it too)`} onClick={onNotes}>
        <NotebookPen size={15} aria-hidden />
      </button>
    </div>
  );
}
