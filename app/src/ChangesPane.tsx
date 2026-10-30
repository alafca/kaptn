// What an agent or a flow run changed, beside it: its diff, comments for it, undo, and editing once
// it's done (changes.rs, files_pane.rs).
import type { SideProps } from "./sideViews";

export function ChangesPane({ of, name }: SideProps) {
  return <p className="side-none">{of ? `What ${name} changed.` : "No run yet: start one in the flow pane."}</p>;
}
