// The Changes and Files panes: views of the window's own (as the flow pane is), each tied to a
// program's pane (an agent's, a shell's) or a flow pane (`pane`); what they're about is followed from there (a flow pane's
// run as it changes). Closing that pane closes them (the daemon, layout.rs).
import type { Layout } from "./layout";
import type { Of, Ship } from "./protocol";
import type { Confirmation } from "./widgets";

export type SideKind = "changes" | "files";
export type SideView = { kind: SideKind; pane: number };

/** A workspace's notepad in a pane (`ws`: the workspace's id; Notepad.tsx). */
export type NotesView = { kind: "notes"; ws: string };

/** A view with nothing of its own to lose on closing (no unsaved flow): a Changes, Files or notepad pane. */
export const isPlain = (v: { kind: string } | undefined): v is SideView | NotesView => isSide(v) || v?.kind === "notes";

/** Workspace `ws`'s notepad pane, if there's one. */
export function notesOf(l: Layout, ws: string): number | undefined {
  const found = Object.entries(l.views ?? {}).find(([, v]) => v.kind === "notes" && v.ws === ws);
  return found && +found[0];
}

export const isSide = (v: { kind: string } | undefined): v is SideView => v?.kind === "changes" || v?.kind === "files";

/** What side view `v` is about now: its agent's pane, or its flow pane's run (none yet: undefined). */
export function ofSide(l: Layout, v: SideView): Of | undefined {
  const flow = l.views?.[v.pane];
  if (!flow) return { pane: v.pane };
  return flow.kind === "flow" && flow.run ? { run: flow.run, cwd: flow.cwd } : undefined;
}

/** The view of `kind` tied to pane `id`, if there's one (one of each per pane). */
export function sideOf(l: Layout, kind: SideKind, id: number): number | undefined {
  const found = Object.entries(l.views ?? {}).find(([, v]) => isSide(v) && v.kind === kind && v.pane === id);
  return found && +found[0];
}

/** What a Changes or Files pane is given. `name`: its pane's (an agent's, a shell's, a flow pane's); `onDirty`: whether
 *  it holds edits not saved (closing it, or its agent, asks first); `confirm`: the window's ask
 *  before something that can't be taken back; `flow`: a flow pane's flow, to
 *  run again with the user's comments (`onRun`: the new run, for the flow pane to show).
 *  `agent`: an agent runs in the pane (comments go only to one: a shell would run them); `ship`: a
 *  worktree pane's way out to GitHub. */
export type SideProps = { of?: Of; name: string; report: (e: Error) => void; onDirty: (dirty: boolean) => void; confirm: (c: Confirmation) => void; flow?: { file?: string; from?: string; onRun: (run: string) => void }; agent?: boolean; ship?: ShipProps };

/** A worktree pane's branch out to GitHub: how it is there (`refresh`: read it again), Push (it says
 *  it pushed); `form`: the one open (the window's, so the pane's menu can open it), `onForm` sets it. */
export type ShipProps = { pane: number; branch: string; form?: "commit" | "pr"; onForm: (form?: "commit" | "pr") => void; ship?: Ship; refresh: () => void; push: () => Promise<unknown>; openUrl: (url: string) => void; note: (text: string) => void };
