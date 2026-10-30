// The Changes and Files panes: views of the window's own (as the flow pane is), each tied to an
// agent's pane or a flow pane (`pane`); what they're about is followed from there (a flow pane's
// run as it changes). Closing that pane closes them (the daemon, layout.rs).
import type { Layout } from "./layout";
import type { Of } from "./protocol";
import type { Confirmation } from "./widgets";

export type SideKind = "changes" | "files";
export type SideView = { kind: SideKind; pane: number };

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

/** What a Changes or Files pane is given. `name`: its agent's (or flow pane's); `onDirty`: whether
 *  it holds edits not saved (closing it, or its agent, asks first); `confirm`: the window's ask
 *  before something that can't be taken back; `flow`: a flow pane's flow, to
 *  run again with the user's comments (`onRun`: the new run, for the flow pane to show). */
export type SideProps = { of?: Of; name: string; report: (e: Error) => void; onDirty: (dirty: boolean) => void; confirm: (c: Confirmation) => void; flow?: { file?: string; from?: string; onRun: (run: string) => void } };
