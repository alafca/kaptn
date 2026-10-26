// The phone's first screen: what needs you (an agent asking, a Captain chat waiting on you), what's
// running, alerts, and your issues (Start, if this phone may start agents). A row opens its pane or
// its chat.
import { client } from "../client";
import { ago, lasted } from "../format";
import { YourIssues } from "../Issues";
import type { Layout } from "../layout";
import { paneName } from "../names";
import type { Device, Issue } from "../protocol";
import type { useDaemon } from "../useDaemon";
import { arrowRows, Rows, type Row } from "../widgets";

type Props = {
  d: ReturnType<typeof useDaemon>;
  layout: Layout | null;
  me: Device | null;
  onPane: (id: number) => void;
  onThread: (id: number) => void;
  onStartIssue: (cwd: string, issue: Issue) => void;
  report: (e: Error) => void;
};

/** The Captain's chats waiting on you: asking something (Now's first rows; the tabs' counts). */
export const waiting = (d: Props["d"]) => d.threads.filter((t) => t.asks.length);

export function Now({ d, layout, me, onPane, onThread, onStartIssue, report }: Props) {
  const panes = Object.entries(d.panes).map(([id, p]) => [+id, p] as const);
  const name = (id: number) => paneName(layout, d.panes, id);
  const needs: Row[] = [
    ...waiting(d).map((t) => ({ key: `t${t.id}`, state: "needs", text: `Captain: ${t.title}`, meta: t.asks[0]?.what ?? "", go: () => onThread(t.id) })),
    ...panes.filter(([, p]) => p.state === "needs").map(([id, p]) => ({ key: `p${id}`, state: "needs", text: name(id), meta: p.asking ?? "asks you", go: () => onPane(id) })),
  ];
  const running: Row[] = panes
    .filter(([, p]) => p.state === "working")
    .map(([id, p]) => ({ key: `p${id}`, state: "working", text: name(id), meta: [p.agent, p.since && lasted(p.since)].filter(Boolean).join(" · "), go: () => onPane(id) }));
  const done: Row[] = panes.filter(([, p]) => p.state === "done").map(([id, p]) => ({ key: `p${id}`, state: "done", text: name(id), meta: p.agent ?? "", go: () => onPane(id) }));
  const idle: Row[] = panes.filter(([, p]) => p.state === "idle").map(([id, p]) => ({ key: `p${id}`, text: name(id), meta: p.agent ?? "shell", go: () => onPane(id) }));
  const clear = (id: number) => void client.request({ t: "alertclear", id }).catch(report);
  const alerts: Row[] = [...(d.alerts ?? [])].reverse().map((a) => ({ key: `a${a.id}`, text: a.text, meta: ago(a.at), go: () => (a.thread !== undefined ? onThread(a.thread) : a.pane !== undefined ? onPane(a.pane) : undefined), actions: me?.perms.answer ? [{ label: "Clear", run: () => clear(a.id) }] : [] }));
  return (
    <div className="phone-now" onKeyDown={arrowRows("[data-row]")}>
      <Rows title="Needs you" tone="needs" rows={needs} empty="Nothing needs you." />
      <Rows title="Running" rows={running} empty="Nothing running." />
      {done.length > 0 && <Rows title="Done" rows={done} empty="" />}
      {alerts.length > 0 && <Rows title="Alerts" rows={alerts} empty="" />}
      {idle.length > 0 && <Rows title="Panes" rows={idle} empty="" />}
      {/* Asked once connected (the daemon's settings have come). */}
      <YourIssues covered={!d.settings} openUrl={(url) => window.open(url, "_blank")} onStart={me?.perms.drive || me?.perms.typing ? onStartIssue : undefined} />
    </div>
  );
}
