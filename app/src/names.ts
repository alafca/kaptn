// What the UI calls panes, tabs and workspaces: the user's name if they gave one, else derived
// from what's running.
import { basename, leaves, type Layout, type Tab, type Workspace } from "./layout";

/** `resume_at`: when kaptn will type "continue" (unix seconds), after a usage limit resets.
 *  `agent`: the agent running there (none: a shell). */
export type PaneInfo = { title: string; cwd: string; state: string; resume_at?: number | null; agent?: string | null };
export type Panes = Record<number, PaneInfo>;
export const BLANK: PaneInfo = { title: "pane", cwd: "", state: "idle" };

export const paneName = (l: Layout | null, panes: Panes, id: number) => {
  const view = l?.views?.[id];
  return l?.names?.[id] || (view ? `Orchestrator${view.file ? ` · ${view.file}` : ""}` : panes[id]?.title || "pane");
};

export const tabName = (l: Layout, panes: Panes, t: Tab) => t.name || leaves(t.root).map((id) => paneName(l, panes, id)).join(" · ") || "empty";

export const wsName = (w: Workspace) => w.name || (w.path ? basename(w.path) : "home");
