// The connection to the daemon: what's running (panes, agents, accounts) and the events that change it.
import { useEffect, useRef, useState } from "react";
import { client, type Msg } from "./client";
import { allPanes, followCd, placeNew, prune, restore, type Layout } from "./layout";
import { BLANK, type PaneInfo, type Panes } from "./names";
import type { Account, Agent } from "./Settings";

export type AgentInfo = { agents: Agent[]; accounts: Account[] };
/** kaptn's own settings (the daemon's `Settings`). */
export type KaptnSettings = { auto_continue: boolean; notifications: boolean; resume_last: boolean; kaptn_skill: boolean };

type LayoutApi = { update: (f: (l: Layout) => Layout, send?: boolean) => void; replace: (l: Layout) => void };

/** Its arguments must be stable (they're registered once). `onState`: a pane's state changed (working, needs, done…). */
export function useDaemon({ update, replace }: LayoutApi, onState: (id: number, state: string) => void) {
  const [panes, setPanes] = useState<Panes>({});
  const [agentInfo, setAgentInfo] = useState<AgentInfo>({ agents: [], accounts: [] });
  const [status, setStatus] = useState<string | null>(null);
  const [settings, setSettings] = useState<KaptnSettings | null>(null);
  /** Waiters for pane exits (sign-in panes in settings). */
  const exitWaiters = useRef(new Map<number, (ok: boolean) => void>());

  useEffect(() => {
    const patch = (id: number, p: Partial<PaneInfo>) => setPanes((ps) => ({ ...ps, [id]: { ...BLANK, ...ps[id], ...p } }));
    const on: Record<string, (m: Msg) => void> = {
      layout: (m) => m.layout && replace(m.layout),
      exit: (m) => {
        const waiter = exitWaiters.current.get(m.id);
        exitWaiters.current.delete(m.id);
        waiter?.(m.ok);
        client.drop(m.id);
        update((l) => prune(l, new Set(allPanes(l).filter((p) => p !== m.id))));
      },
      cwd: (m) => (patch(m.id, { cwd: m.cwd }), update((l) => followCd(l, m.id, m.cwd))),
      // A pane started elsewhere: another window (it places it), or `kaptn pane spawn` (we do).
      pane: (m) => {
        if (m.login) return;
        patch(m.id, { title: m.title, cwd: m.cwd, state: m.state, agent: m.agent });
        if (m.place) update((l) => placeNew(l, m.id, m.near));
      },
      state: (m) => (patch(m.id, { state: m.state }), onState(m.id, m.state)),
      resume: (m) => patch(m.id, { resume_at: m.at }),
      agents: (m) => setAgentInfo({ agents: m.agents, accounts: m.accounts }),
      settings: (m) => setSettings(m.settings),
      error: (m) => setStatus(m.error),
    };
    client.onStatus = setStatus;
    client.onEvent = (m) => on[m.t]?.(m);
    client.onOpen = async () => {
      try {
        const [lm, pm, am, sm] = await Promise.all(["layout", "list", "agents", "settings"].map((t) => client.request({ t })));
        setAgentInfo({ agents: am.agents, accounts: am.accounts });
        setSettings(sm.settings);
        // Sign-in panes belong to the settings pop-up, not the layout.
        const list: ({ id: number; login: boolean } & PaneInfo)[] = pm.panes.filter((p: { login: boolean }) => !p.login);
        setPanes(Object.fromEntries(list.map((p) => [p.id, { title: p.title, cwd: p.cwd, state: p.state, resume_at: p.resume_at, agent: p.agent }])));
        const restored = restore(lm.layout, list.map((p) => p.id));
        replace(list.reduce((l, p) => followCd(l, p.id, p.cwd), restored));
        update((l) => l); // save what restore fixed up
      } catch (e) {
        setStatus((e as Error).message);
      }
    };
    client.connect();
  }, [update, replace, onState]);

  return { panes, setPanes, agentInfo, setAgentInfo, settings, status, setStatus, exitWaiters };
}
