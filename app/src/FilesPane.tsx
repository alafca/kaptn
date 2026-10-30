// An agent's (or a flow run's) folder, beside it: its files as a tree, its changes marked, a file
// opened in its diff or the editor (files_pane.rs).
import type { SideProps } from "./sideViews";

export function FilesPane({ of, name }: SideProps) {
  return <p className="side-none">{of ? `The files of ${name}.` : "No run yet: start one in the flow pane."}</p>;
}
