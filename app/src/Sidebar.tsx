// The sidebar, in boxes like Home's: Home and the Captain (the dev edition's), the workspaces (each can open to list its
// panes), and the app-wide views at the foot. Collapsed, a rail of square tiles.
import { useEffect, useState } from "react";
import { client } from "./client";
import { K, type Main } from "./commands";
import { useReorder } from "./drag";
import { lasted } from "./format";
import { activeWs, leaves, worst, type Layout, type Workspace } from "./layout";
import { paneName, wsName, type Panes } from "./names";
import type { Repo } from "./protocol";
import { Anchor, BarChart3, Brain, ChevronRight, CircleDot, History, House, PanelLeftClose, PanelLeftOpen, Plus, Settings as SettingsIcon, Workflow } from "lucide-react";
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

/** A workspace's first letters, for the collapsed sidebar: "web-client" → "WE", "acme" → "AC". */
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

/** The views under the workspaces: each row's icon, name and what it's for. Issues, flows and
 *  memory are the dev edition's. */
const VIEWS = [
  ["conversations", History, "Conversations", `Past conversations from every account. Open one to continue it (${K.conversations})`],
  ...(__KAPTN_DEV__
    ? ([
        ["issues", CircleDot, "Issues", "Your repositories' open issues (GitHub, GitLab): start an agent on one"],
        ["flows", Workflow, "Flows", "Make flows (teams of agents), run them, and follow their runs"],
        ["memory", Brain, "Memory", `What agents read as standing instructions and notes (${K.memory})`],
      ] as const)
    : []),
  ["usage", BarChart3, "Usage", `Tokens and limits per account (${K.usage})`],
] as const;

/** GitHub's and GitLab's marks (Simple Icons; lucide has no brands). */
const MARK = {
  github:
    "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",
  gitlab:
    "m23.6004 9.5927-.0337-.0862L20.3.9814a.851.851 0 0 0-.3362-.405.8748.8748 0 0 0-.9997.0539.8748.8748 0 0 0-.29.4399l-2.2055 6.748H7.5375l-2.2057-6.748a.8573.8573 0 0 0-.29-.4412.8748.8748 0 0 0-.9997-.0537.8585.8585 0 0 0-.3362.4049L.4332 9.5015l-.0325.0862a6.0657 6.0657 0 0 0 2.0119 7.0105l.0113.0087.03.0213 4.976 3.7264 2.462 1.8633 1.4995 1.1321a1.0085 1.0085 0 0 0 1.2197 0l1.4995-1.1321 2.4619-1.8633 5.006-3.7489.0125-.01a6.0682 6.0682 0 0 0 2.0094-7.003z",
};

/** A workspace's repository, under its name: the forge's mark and "owner/repo". */
function RepoLine({ r }: { r: Repo }) {
  return (
    <div className="ws-repo">
      <svg viewBox="0 0 24 24" width={11} height={11} fill="currentColor" role="img" aria-label={r.kind === "github" ? "GitHub" : "GitLab"}>
        <path d={MARK[r.kind]} />
      </svg>
      <span>{r.repo}</span>
    </div>
  );
}

/** Each workspace folder's repository, asked again when the folders change. */
function useRepos(paths: string[]) {
  const key = paths.join("\n");
  const [repos, setRepos] = useState<Record<string, Repo>>({});
  useEffect(() => {
    if (!key) return;
    client
      .request({ t: "repos", paths: key.split("\n") })
      .then((m) => setRepos(m.repos))
      .catch(() => {}); // a sidebar without repositories is still a sidebar
  }, [key]);
  return repos;
}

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
  const repos = useRepos(layout.workspaces.map((w) => w.path).filter(Boolean));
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
        {__KAPTN_DEV__ && (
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
        )}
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
                    <div className="workspace-text">
                      {renaming === w.id ? <Rename value={wsName(w)} onDone={onRename} /> : <div className="workspace-name">{wsName(w)}</div>}
                      {repos[w.path] && <RepoLine r={repos[w.path]} />}
                    </div>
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
