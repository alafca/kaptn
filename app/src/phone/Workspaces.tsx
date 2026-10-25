// The phone's workspaces: each one as the window's sidebar has it, its panes (tab by tab) as rows
// that open the pane. The agents Captain chats started (in no workspace) come last.
import { leaves, unplaced, type Layout } from "../layout";
import { paneName, wsName, type Panes } from "../names";
import { arrowRows, Rows, type Row } from "../widgets";

export function Workspaces({ layout, panes, onPane }: { layout: Layout | null; panes: Panes; onPane: (id: number) => void }) {
  if (!layout) return <p className="settings-help">Loading…</p>;
  const row = (id: number, tab?: string): Row => {
    const p = panes[id];
    return { key: String(id), state: p.state === "idle" ? undefined : p.state, text: paneName(layout, panes, id), meta: [tab, p.asking ?? p.agent ?? "shell"].filter(Boolean).join(" · "), go: () => onPane(id) };
  };
  const { captains, rest } = unplaced(layout, panes);
  return (
    <div className="phone-now" onKeyDown={arrowRows("[data-row]")}>
      {layout.workspaces.map((w) => {
        const tabs = w.tabs.map((t) => [t, leaves(t.root).filter((id) => panes[id])] as const).filter(([, ids]) => ids.length);
        // The tab, when more than one has panes to tell apart.
        const rows = tabs.flatMap(([t, ids], i) => ids.map((id) => row(id, tabs.length > 1 ? (t.name ?? `tab ${i + 1}`) : undefined)));
        return <Rows key={w.id} title={wsName(w)} rows={rows} empty="No panes." />;
      })}
      {captains.length > 0 && <Rows title="The Captain's agents" rows={captains.map((id) => row(id))} empty="" />}
      {rest.length > 0 && <Rows title="Elsewhere" rows={rest.map((id) => row(id))} empty="" />}
    </div>
  );
}
