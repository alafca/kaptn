// Flow runs: each run's graph as it goes, read-only (the flow is a file: docs/FLOWS.md). A node shows
// its state, round and verdict; clicking one brings its pane into view. Checkpoints are answered here.
import { useState } from "react";
import { X } from "lucide-react";
import { client } from "./client";
import { Dot, Modal, useEscape } from "./Palette";
import type { NodeInfo, RunInfo } from "./protocol";
import { DECIDED, parseTokens, tokens } from "./util";

/** Columns by step: a node goes one column after the last of the nodes it comes after. */
export function columns(nodes: NodeInfo[]): NodeInfo[][] {
  const depth = new Map<string, number>();
  const of = (n: NodeInfo, seen: string[] = []): number => {
    if (depth.has(n.id)) return depth.get(n.id)!;
    const before = n.after.filter((a) => !seen.includes(a)).map((a) => nodes.find((x) => x.id === a)).filter((x) => x !== undefined);
    const d = before.length ? 1 + Math.max(...before.map((b) => of(b, [...seen, n.id]))) : 0;
    depth.set(n.id, d);
    return d;
  };
  const cols: NodeInfo[][] = [];
  nodes.forEach((n) => (cols[of(n)] ??= []).push(n));
  return cols;
}

/** What a node's state dot shows: the panes' own marks where they mean the same. */
export const DOT: Record<string, string> = { running: "working", needs: "needs", done: "done" };


/** A run paused on a budget: raise it (the run goes on) or stop the run. */
export function Paused({ run }: { run: RunInfo }) {
  const [to, setTo] = useState(tokens(Math.max(run.spent * 2, (run.budget ?? 0) * 2)));
  const value = parseTokens(to);
  const raise = () => client.request({ t: "flowbudget", run: run.id, tokens: value }).catch(client.report);
  return (
    <div className="run-paused" role="status">
      <span>Paused: {run.paused}.</span>
      <label>
        New budget <input value={to} onChange={(e) => setTo(e.target.value)} aria-label="New budget, in tokens" />
      </label>
      <button className="btn" disabled={!(value > run.spent)} onClick={raise}>
        Raise and go on
      </button>
      <button onClick={() => client.request({ t: "flowstop", run: run.id }).catch(client.report)}>Stop the run</button>
    </div>
  );
}

/** A node's work conflicts with the folder: resolve it in the merge folder, or leave it on its branch. */
export function Conflicted({ run }: { run: RunInfo }) {
  const c = run.conflict!;
  const [error, setError] = useState("");
  const answer = (merged: boolean) =>
    client
      .request({ t: "flowmerge", run: run.id, merged })
      .then(() => setError(""))
      .catch((e: Error) => setError(e.message));
  return (
    <div className="run-paused" role="status">
      <span>
        {c.node}'s work and the folder changed the same lines in {c.files.join(", ")}. Resolve them in <code>{c.folder}</code>, then:
      </span>
      <button className="btn" onClick={() => answer(true)}>
        Bring it in
      </button>
      <button onClick={() => answer(false)}>Leave it on {c.branch}</button>
      {error && <span className="run-node-why failed">{error}</span>}
    </div>
  );
}

/** A node in words: for its button's title, and its second line (who does it, what it is now). */
function describe(n: NodeInfo, checkpoint: boolean) {
  const decided = n.state === "done" && n.verdict ? DECIDED[n.verdict] : n.state;
  const title = `${n.id}: ${decided}${n.round > 1 ? `, round ${n.round}` : ""}`;
  const who = n.agent ? `${n.agent} · ${n.role}` : checkpoint ? "you" : "kaptn";
  return { title: n.pane === null ? title : `${title}. Show its pane`, line: `${who} · ${decided}` };
}

/** A checkpoint's answer, given here, with a note of yours the steps after it get as yours. */
function Decide({ run, node }: { run: string; node: string }) {
  const [note, setNote] = useState("");
  const decide = (approve: boolean) => client.request({ t: "flowdecide", run, node, approve, note }).catch(client.report);
  return (
    <span className="run-node-decide">
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="A note for the next steps (optional)" aria-label={`Note for the steps after ${node}`} />
      <span className="run-node-decide-buttons">
        <button className="btn" onClick={() => decide(true)}>
          Approve
        </button>
        <button onClick={() => decide(false)}>Reject</button>
      </span>
    </span>
  );
}

function NodeCard({ run, n, onPane }: { run: RunInfo; n: NodeInfo; onPane: (pane: number) => void }) {
  const checkpoint = n.state === "needs" && n.pane === null;
  const { title, line } = describe(n, checkpoint);
  return (
    <div className={"run-node " + n.state}>
      <button className="run-node-main" disabled={n.pane === null} onClick={() => n.pane !== null && onPane(n.pane)} title={title}>
        <span className="run-node-head">
          <Dot state={DOT[n.state]} />
          <b>{n.id}</b>
          {n.round > 1 && <span className="muted">round {n.round}</span>}
        </span>
        <span className="muted">
          {line}
          {n.spent > 0 && ` · ${tokens(n.spent)}${n.budget !== null ? ` of ${tokens(n.budget)}` : ""} tokens`}
        </span>
        {n.why && <span className={n.state === "failed" ? "run-node-why failed" : "run-node-why"}>{n.why}</span>}
        {n.limited !== null && (
          <span className="run-node-why">
            Its account is out of usage: it carries on after {new Date(n.limited * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} (this time doesn't count).
          </span>
        )}
      </button>
      {checkpoint && <Decide run={run.id} node={n.id} />}
    </div>
  );
}

/** A run's head: how it's going, its tokens, Stop; then its pause or conflict, if it waits on one.
 *  `title`: what it's called there; `more`: after its tokens; `end`: after Stop. */
export function RunHead({ run, className, title, more, end }: { run: RunInfo; className: string; title: React.ReactNode; more?: string; end?: React.ReactNode }) {
  const status = run.ended ? (run.ended[0] ? `Done: ${run.ended[1]}` : `Failed: ${run.ended[1]}`) : "Going";
  return (
    <>
      <div className={className}>
        {title}
        <span className={"run-status" + (run.ended && !run.ended[0] ? " failed" : "")}>{status}</span>
        <span className="muted">
          {tokens(run.spent)}
          {run.budget !== null && ` of ${tokens(run.budget)}`} tokens{more}
        </span>
        {!run.ended && (
          <button className="link" onClick={() => client.request({ t: "flowstop", run: run.id }).catch(client.report)}>
            Stop
          </button>
        )}
        {end}
      </div>
      {run.paused && !run.ended && <Paused run={run} />}
      {run.conflict && !run.ended && <Conflicted run={run} />}
    </>
  );
}

function RunView({ run, onPane }: { run: RunInfo; onPane: (pane: number) => void }) {
  const title = (
    <>
      <b>{run.flow}</b>
      <span className="muted" title={run.cwd}>
        {run.id}
      </span>
    </>
  );
  return (
    <section className="run" aria-label={`Run ${run.id} of ${run.flow}`}>
      <RunHead run={run} className="run-head" title={title} />
      <div className="run-graph">
        {columns(run.nodes).map((col, i) => (
          <div className="run-col" key={i}>
            {col.map((n) => (
              <NodeCard key={n.id} run={run} n={n} onPane={onPane} />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

export function Runs({ runs, onPane, onClose }: { runs: Record<string, RunInfo>; onPane: (pane: number) => void; onClose: () => void }) {
  useEscape(onClose);
  const all = Object.values(runs).sort((a, b) => b.id.localeCompare(a.id));
  const [showEnded, setShowEnded] = useState(true);
  const shown = all.filter((r) => showEnded || !r.ended);
  return (
    <Modal onClose={onClose}>
      <div className="settings runs" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-title">
          Flow runs
          <button className="close-x" title="Close (Esc)" aria-label="Close flow runs" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="runs-body">
          {all.some((r) => r.ended) && (
            <label className="check">
              <input type="checkbox" checked={showEnded} onChange={(e) => setShowEnded(e.target.checked)} />
              <span>Show runs that ended</span>
            </label>
          )}
          {!shown.length && (
            <div className="empty-state">
              <p className="empty-state-title">No flow runs</p>
              <p className="settings-help">
                Start one from a terminal or an agent: <code>kaptn flow run review &lt;task&gt;</code>. Its graph shows here as it goes.
              </p>
            </div>
          )}
          {shown.map((r) => (
            <RunView key={r.id} run={r} onPane={onPane} />
          ))}
        </div>
        <div className="settings-foot">
          <span>Runs started while this window was open, and the ones going.</span>
          <button onClick={onClose}>
            <kbd>ESC</kbd> Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
