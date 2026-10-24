// What the UI calls panes, tabs and workspaces: the user's name if they gave one, else derived
// from what's running.
import { basename, leaves, type Layout, type Tab, type Workspace } from "./layout";
import type { PaneInfo as Listed } from "./protocol";

/** What the window keeps of a pane the daemon lists (protocol.ts). */
export type PaneInfo = Pick<Listed, "title" | "cwd" | "state"> & Partial<Pick<Listed, "resume_at" | "switch_to" | "agent" | "worktree" | "asking" | "since" | "thread" | "issue">>;
export const paneInfo = ({ title, cwd, state, resume_at, switch_to, agent, worktree, asking, since, thread, issue }: Listed): PaneInfo => ({ title, cwd, state, resume_at, switch_to, agent, worktree, asking, since, thread, issue });
export type Panes = Record<number, PaneInfo>;
export const BLANK: PaneInfo = { title: "pane", cwd: "", state: "idle" };

export const paneName = (l: Layout | null, panes: Panes, id: number) => {
  const view = l?.views?.[id];
  return l?.names?.[id] || (view ? `Flow pane${view.file ? ` · ${view.file}` : ""}` : panes[id]?.title || "pane");
};

export const tabName = (l: Layout, panes: Panes, t: Tab) => t.name || leaves(t.root).map((id) => paneName(l, panes, id)).join(" · ") || "empty";

/** An agent's name, by its id (the id when it isn't known). */
export const agentName = (agents: { id: string; name: string }[], id: string) => agents.find((a) => a.id === id)?.name ?? id;

/** A workspace on the home folder (the first one, a shell one) is the scratch one. */
export const wsName = (w: Workspace) => w.name || (w.path ? basename(w.path) : "Scratch");
