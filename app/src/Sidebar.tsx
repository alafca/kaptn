// The sidebar, in boxes like Home's: Home and the Captain, the workspaces (each can open to list its
// panes), and the app-wide views at the foot. Collapsed, a rail of square tiles.
import { useState } from "react";
import { K, type Main } from "./commands";
import { useReorder } from "./drag";
import { lasted } from "./format";
import { activeWs, leaves, worst, type Layout, type Workspace } from "./layout";
import { paneName, wsName, type Panes } from "./names";
import { Anchor, BarChart3, ChevronRight, CircleDot, History, House, PanelLeftClose, PanelLeftOpen, Plus, Settings as SettingsIcon, Workflow } from "lucide-react";
import { Box, Dot, Rename, rowKeys } from "./widgets";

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
  /** A pane in a workspace's list (or the Captain's): show it. */
  onPane: (id: number) => void;
  /** The agents Captain chats started: they're in no workspace, listed under the Captain. */
  helpers: number[];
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

/** How a workspace stands, beside its name: "needs you", "2 working", "done", or nothing. */
function summary(states: (string | undefined)[]) {
  const top = worst(states);
  const working = states.filter((s) => s === "working").length;
  if (top === "needs") return "needs you";
  return working ? `${working} working` : top === "done" ? "done" : "";
}

/** A pane's line under its workspace: its agent, and how long it's been working. */
const paneMeta = (x: Panes[number] | undefined) => [x?.agent ?? "shell", x?.state === "working" && x.since && lasted(x.since)].filter(Boolean).join(" · ");

/** The views under the workspaces: each row's icon, name and what it's for. Memory is hidden for
 *  now (not convincing yet, not a priority): only its shortcut opens it. */
const VIEWS = [
  ["conversations", History, "Conversations", `Past conversations from every account. Open one to continue it (${K.conversations})`],
  ["issues", CircleDot, "Issues", "Your repositories' open issues (GitHub, GitLab): start an agent on one"],
  ["flows", Workflow, "Flows", "Make flows (teams of agents), run them, and follow their runs"],
  ["usage", BarChart3, "Usage", `Tokens and limits per account (${K.usage})`],
] as const;

/** Shows or hides `what` (a workspace's panes, the Captain's agents) below its row. */
function Chevron({ open, what, onToggle }: { open: boolean; what: string; onToggle: () => void }) {
  const says = `${open ? "Hide" : "Show"} ${what}`;
  return (
    <button className="ws-chev" aria-expanded={open} aria-label={says} title={says} onClick={onToggle}>
      <ChevronRight size={14} aria-hidden />
    </button>
  );
}

/** A pane's row in a list under the Captain or a workspace. */
function PaneRow({ id, layout, panes, onPane }: { id: number; layout: Layout; panes: Panes; onPane: (id: number) => void }) {
  return (
    <button className="ws-pane" title="Show this pane" onClick={() => onPane(id)}>
      <span className="dot-slot">
        <Dot state={panes[id]?.state} />
      </span>
      <span className="box-row-text">{paneName(layout, panes, id)}</span>
      <span className="box-row-meta">{paneMeta(panes[id])}</span>
    </button>
  );
}

export function Sidebar({ layout, panes, renaming, onRename, onStartRename, onReorder, onGoto, onMenu, onNew, onPane, helpers, main, captain, needs, onMain, onSettings, narrow, onToggle }: Props) {
  const drag = useReorder("y", onReorder);
  /** The workspaces whose panes are listed. */
  const [open, setOpen] = useState<Record<string, boolean>>({});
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
      <div className="side-body">
        <div className="box">
          {row(
            "home",
            `What needs you, what's running, and your recent folders (${K.home})`,
            <>
              <House size={14} aria-hidden /> <span className="side-label">Home</span>
              <span className="grow" />
              <Dot state={needs ? "needs" : undefined} />
            </>,
          )}
          <div className="ws-line">
            {row(
              "captain",
              `Your chats with the Captain, the agent that runs kaptn for you (${K.captain})`,
              <>
                <Anchor size={14} aria-hidden /> <span className="side-label">Captain</span>
                <span className="grow" />
                <Dot state={captain} />
              </>,
            )}
            {helpers.length > 0 && <Chevron open={!!open.captain} what="the agents the Captain started" onToggle={() => setOpen((o) => ({ ...o, captain: !o.captain }))} />}
          </div>
          {open.captain && helpers.length > 0 && (
            <div className="ws-panes">
              {helpers.map((id) => (
                <PaneRow key={id} id={id} layout={layout} panes={panes} onPane={onPane} />
              ))}
            </div>
          )}
        </div>
        <Box
          title="Workspaces"
          count={layout.workspaces.length}
          action={
            <button className="new-ws" title={`New workspace (${K.workspace})`} aria-label="New workspace" onClick={onNew}>
              <Plus size={14} aria-hidden />
            </button>
          }
        >
          {layout.workspaces.map((w, i) => {
            const ids = w.tabs.flatMap((t) => leaves(t.root));
            const states = ids.map((p) => panes[p]?.state);
            const shown = !!open[w.id] && ids.length > 0;
            return (
              <div key={w.id} className="ws-item" data-reorder style={drag.style(i)}>
                <div className="ws-line">
                  <div
                    data-path={w.path}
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
                      <Dot state={worst(states)} />
                    </span>
                    <div className="workspace-text">{renaming === w.id ? <Rename value={wsName(w)} onDone={onRename} /> : <div className="workspace-name">{wsName(w)}</div>}</div>
                    <span className="box-row-meta">{summary(states)}</span>
                  </div>
                  {ids.length > 0 && <Chevron open={shown} what={`the panes of ${wsName(w)}`} onToggle={() => setOpen((o) => ({ ...o, [w.id]: !o[w.id] }))} />}
                </div>
                {shown && (
                  <div className="ws-panes">
                    {ids.map((id) => (
                      <PaneRow key={id} id={id} layout={layout} panes={panes} onPane={onPane} />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </Box>
        <div className="grow" />
        <div className="box">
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
        </div>
      </div>
    </aside>
  );
}
