// What the UI calls panes, tabs and workspaces: the user's name if they gave one, else derived
// from what's running.
import { activeTab, basename, leaves, type Layout, type Tab, type Workspace } from "./layout";

/** `resume_at`: when kaptn will type "continue" (unix seconds), after a usage limit resets. */
export type PaneInfo = { title: string; cwd: string; state: string; resume_at?: number | null };
export type Panes = Record<number, PaneInfo>;
export const BLANK: PaneInfo = { title: "pane", cwd: "", state: "idle" };

export const paneName = (l: Layout | null, panes: Panes, id: number) => l?.names?.[id] || panes[id]?.title || "pane";

export const tabName = (l: Layout, panes: Panes, t: Tab) => t.name || leaves(t.root).map((id) => paneName(l, panes, id)).join(" · ") || "empty";

/** The folder the workspace is "in": its focused pane's cwd (follows `cd`), else where it was opened. */
export const wsDir = (panes: Panes, w: Workspace) => panes[activeTab(w).focus ?? -1]?.cwd || w.path;

export const wsName = (panes: Panes, w: Workspace) => w.name || (wsDir(panes, w) ? basename(wsDir(panes, w)) : "home");
