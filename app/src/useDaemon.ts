// The connection to the daemon: what's running (panes, agents, accounts) and the events that change it.
import { useCallback, useEffect, useRef, useState } from "react";
import { client } from "./client";
import type { Layout } from "./layout";
import { BLANK, paneInfo, type PaneInfo, type Panes } from "./names";
import { archivedNote } from "./format";
import type { Account, Agent, Alert, CaptainEvent, Event, Finished, KaptnSettings, Listed, Msg, PaneState, RunInfo, Watch } from "./protocol";

/** The toast. "error": stays until dismissed; "note": goes by itself; "wait" (reconnecting…): stays
 *  until something replaces it. `undo`: a button on it. */
export type StatusKind = "error" | "note" | "wait";
export type Status = { text: string; kind: StatusKind; undo?: () => void } | null;
type AgentInfo = { agents: Agent[]; accounts: Account[] };


/** Its arguments must be stable (they're registered once). `onState`: a pane's state changed (working, needs, done…). */
export function useDaemon(replace: (l: Layout, rev: number) => void, onState: (id: number, state: PaneState) => void, onCaptain: (thread: number, event: CaptainEvent) => void) {
  const [panes, setPanes] = useState<Panes>({});
  /** The panes as of the last render, for the events registered once (an exit names its pane). */
  const panesNow = useRef(panes);
  panesNow.current = panes;
  const [agentInfo, setAgentInfo] = useState<AgentInfo>({ agents: [], accounts: [] });
  const [status, setShown] = useState<Status>(null);
  const setStatus = useCallback((text: string | null, kind: StatusKind = "error", undo?: () => void) => setShown(text === null ? null : { text, kind, undo }), []);
  // A note goes after a few seconds; one with an Undo stays longer, to reach for it.
  useEffect(() => {
    if (status?.kind !== "note") return;
    const t = setTimeout(() => setShown(null), status.undo ? 8000 : 4000);
    return () => clearTimeout(t);
  }, [status]);
  const [stale, setStale] = useState(false);
  const [settings, setSettings] = useState<KaptnSettings | null>(null);
  /** Flow runs: the ones going, and the ones that ended while this window was open. */
  const [runs, setRuns] = useState<Record<string, RunInfo>>({});
  /** Each Captain thread's events this window has: as they come, or read back (`setCaptainLog`). */
  const [captainLog, setCaptainLogs] = useState<Record<number, CaptainEvent[]>>({});
  /** And the kinds of request each may make without asking now. */
  const [captainAllowed, setCaptainAllowed] = useState<Record<number, string[]>>({});
  // A thread read back: what came while it was being read (newer than all it has) stays after it.
  const setCaptainLog = useCallback(({ thread, events, allowed }: Event<"captainlog">) => {
    const last = Math.max(-Infinity, ...events.map((e) => Number(e.at ?? -Infinity)));
    setCaptainLogs((c) => ({ ...c, [thread]: [...events, ...(c[thread] ?? []).filter((e) => Number(e.at) > last)] }));
    setCaptainAllowed((a) => ({ ...a, [thread]: allowed }));
  }, []);
  /** The Captain's threads as listed, as the daemon says they change (`setThreads`: read again). */
  const [threads, setThreads] = useState<Listed[]>([]);
  /** Worktrees whose pull request is done, as the daemon's sweep says each minute (`setFinished`: read again). */
  const [finished, setFinished] = useState<Finished[]>([]);
  /** Home's alerts and the Captain's watches, as the daemon says they change. */
  const [alerts, setAlerts] = useState<Alert[] | null>(null);
  const [watches, setWatches] = useState<Watch[]>([]);
  /** The notepads (Home's, the Captain's, each workspace's by id), as the daemon says they change. */
  const [notes, setNotes] = useState<Record<string, string> | null>(null);
  /** Waiters for pane exits (sign-in panes in settings). */
  const exitWaiters = useRef(new Map<number, (ok: boolean) => void>());

  useEffect(() => {
    const patch = (id: number, p: Partial<PaneInfo>) => setPanes((ps) => ({ ...ps, [id]: { ...BLANK, ...ps[id], ...p } }));
    const on: { [T in Msg["t"]]?: (m: Event<T>) => void } = {
      layout: (m) => replace(m.layout, m.rev),
      exit: (m) => {
        const waiter = exitWaiters.current.get(m.id);
        exitWaiters.current.delete(m.id);
        waiter?.(m.ok);
        client.onExited(m.id);
        // An agent that ended by itself (not closed): said, rather than its pane just being gone.
        const p = panesNow.current[m.id];
        if (!m.closed && p?.agent) setStatus(`${p.title || p.agent} (pane ${m.id}) ended on its own${m.ok ? "" : " with an error"}. Its conversation is in Conversations, to continue.`);
        // Gone from what's running (Home's sections list every pane).
        setPanes(({ [m.id]: _, ...rest }) => rest);
      },
      cwd: (m) => patch(m.id, { cwd: m.cwd }),
      pane: (m) => !m.login && patch(m.id, paneInfo(m)),
      state: (m) => (patch(m.id, { state: m.state, asking: m.asking, since: m.since }), onState(m.id, m.state)),
      resume: (m) => patch(m.id, { resume_at: m.at }),
      agents: (m) => setAgentInfo({ agents: m.agents, accounts: m.accounts }),
      settings: (m) => setSettings(m.settings),
      run: ({ t: _, ...r }) => setRuns((rs) => ({ ...rs, [r.id]: r })),
      captain: (m) => (setCaptainLogs((c) => ({ ...c, [m.thread]: [...(c[m.thread] ?? []), m.event] })), onCaptain(m.thread, m.event)),
      captainallowed: (m) => setCaptainAllowed((a) => ({ ...a, [m.thread]: m.allowed })),
      captainthreads: (m) => setThreads(m.threads),
      finished: (m) => setFinished(m.worktrees),
      alerts: (m) => setAlerts(m.alerts),
      watches: (m) => setWatches(m.watches),
      notes: (m) => setNotes(m.notes),
      // kaptn archived a worktree whose pull request was merged (or another window did): said quietly.
      archived: (m) => setStatus(archivedNote(m), "note"),
      // What the window sends a pane without waiting (keys, a resize) can find it already ended: its
      // exit event says so, and the error is only noise.
      error: (m) => !/^no pane \d+$/.test(m.error) && setStatus(m.error),
    };
    client.onStatus = setStatus;
    client.onStale = setStale;
    client.onEvent = (m) => (on[m.t] as ((m: Msg) => void) | undefined)?.(m);
    // The window needs the layout and the panes; the rest fills in as it comes (an older daemon may
    // not know a request: that mustn't keep the window, and its "Restart now", from showing).
    const fail = (e: Error) => setStatus(e.message);
    // The user's clock, for the watches set to a time of day: on connecting, and each hour after
    // (summer time starts and ends with the window open).
    const sayClock = () => void client.request({ t: "offset", offset: -new Date().getTimezoneOffset() }).catch(() => {});
    const clock = setInterval(sayClock, 3_600_000);
    client.onOpen = async () => {
      client.request({ t: "agents" }).then((am) => setAgentInfo({ agents: am.agents, accounts: am.accounts }), fail);
      client.request({ t: "settings" }).then((sm) => setSettings(sm.settings), fail);
      if (__KAPTN_DEV__) client.request({ t: "flowruns" }).then((rm) => setRuns((rs) => ({ ...rs, ...Object.fromEntries(rm.runs.map((r) => [r.id, r])) })), fail);
      client.request({ t: "captainthreads" }).then((m) => setThreads(m.threads), fail);
      client.request({ t: "alerts" }).then((m) => setAlerts(m.alerts), fail);
      client.request({ t: "watches" }).then((m) => setWatches(m.watches), fail);
      client.request({ t: "notes" }).then((m) => setNotes(m.notes), fail);
      sayClock();
      try {
        const [lm, pm] = await Promise.all([client.request({ t: "layout" }), client.request({ t: "list" })]);
        // Panes that ended while this window was away: their terminals, and whoever waits on them, go.
        const live = new Set(pm.panes.map((p) => p.id));
        client.onLive(live);
        exitWaiters.current.forEach((done, id) => !live.has(id) && (exitWaiters.current.delete(id), done(false)));
        // Sign-in panes belong to the settings pop-up, not the layout.
        setPanes(Object.fromEntries(pm.panes.filter((p) => !p.login).map((p) => [p.id, paneInfo(p)])));
        replace(lm.layout, lm.rev);
      } catch (e) {
        fail(e as Error);
      }
    };
    client.connect();
    return () => clearInterval(clock);
  }, [replace, onState, onCaptain, setStatus]);

  return { panes, setPanes, agentInfo, setAgentInfo, settings, status, setStatus, stale, exitWaiters, runs, captainLog, captainAllowed, setCaptainLog, threads, setThreads, finished, setFinished, alerts, watches, notes };
}
