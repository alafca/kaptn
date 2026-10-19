// The connection to the daemon: what's running (panes, agents, accounts) and the events that change it.
import { useEffect, useRef, useState } from "react";
import { client } from "./client";
import type { Layout } from "./layout";
import { BLANK, type PaneInfo, type Panes } from "./names";
import type { Account, Agent, Event, KaptnSettings, Msg, RunInfo } from "./protocol";

export type AgentInfo = { agents: Agent[]; accounts: Account[] };


/** Its arguments must be stable (they're registered once). `onState`: a pane's state changed (working, needs, done…). */
export function useDaemon(replace: (l: Layout, rev: number) => void, onState: (id: number, state: string) => void) {
  const [panes, setPanes] = useState<Panes>({});
  const [agentInfo, setAgentInfo] = useState<AgentInfo>({ agents: [], accounts: [] });
  const [status, setStatus] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [settings, setSettings] = useState<KaptnSettings | null>(null);
  /** Flow runs: the ones going, and the ones that ended while this window was open. */
  const [runs, setRuns] = useState<Record<string, RunInfo>>({});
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
        client.drop(m.id);
      },
      cwd: (m) => patch(m.id, { cwd: m.cwd }),
      pane: (m) => !m.login && patch(m.id, { title: m.title, cwd: m.cwd, state: m.state, agent: m.agent }),
      state: (m) => (patch(m.id, { state: m.state }), onState(m.id, m.state)),
      resume: (m) => patch(m.id, { resume_at: m.at }),
      agents: (m) => setAgentInfo({ agents: m.agents, accounts: m.accounts }),
      settings: (m) => setSettings(m.settings),
      run: ({ t: _, ...r }) => setRuns((rs) => ({ ...rs, [r.id]: r })),
      error: (m) => setStatus(m.error),
    };
    client.onStatus = setStatus;
    client.onStale = setStale;
    client.onEvent = (m) => (on[m.t] as ((m: Msg) => void) | undefined)?.(m);
    client.onOpen = async () => {
      try {
        const [lm, pm, am, sm, rm] = await Promise.all([client.request({ t: "layout" }), client.request({ t: "list" }), client.request({ t: "agents" }), client.request({ t: "settings" }), client.request({ t: "flowruns" })]);
        setRuns((rs) => ({ ...rs, ...Object.fromEntries(rm.runs.map((r) => [r.id, r])) }));
        setAgentInfo({ agents: am.agents, accounts: am.accounts });
        setSettings(sm.settings);
        // Sign-in panes belong to the settings pop-up, not the layout.
        const list: ({ id: number; login: boolean } & PaneInfo)[] = pm.panes.filter((p: { login: boolean }) => !p.login);
        setPanes(Object.fromEntries(list.map((p) => [p.id, { title: p.title, cwd: p.cwd, state: p.state, resume_at: p.resume_at, agent: p.agent }])));
        replace(lm.layout, lm.rev);
      } catch (e) {
        setStatus((e as Error).message);
      }
    };
    client.connect();
  }, [replace, onState]);

  return { panes, setPanes, agentInfo, setAgentInfo, settings, status, setStatus, stale, exitWaiters, runs };
}
