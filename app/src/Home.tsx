// Home: the Captain to talk to (an agent that runs kaptn for you, captain.rs), what needs you, and
// your recent folders. It fills the window's right side, as the flow factory does. Before a
// conversation, the message box sits in the middle with the rest under it; in one, the chat fills
// the view (messages rising from the box at the bottom) and scrolling on past it brings up the rest.
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Anchor, ArrowDown, ArrowUp, ChevronDown, CircleAlert, FolderOpen, Plus, Square } from "lucide-react";
import { client, MAC } from "./client";
import { basename, type Workspace } from "./layout";
import { Markdown } from "./md";
import { agentName, wsName, type Panes } from "./names";
import type { Account, Agent, CaptainEvent, Groups, KaptnSettings, Leftover, ModelInfo, Project, RunInfo, Thread } from "./protocol";
import type { MenuItem } from "./widgets";
import { Dot, PageHead, useEscape } from "./widgets";
import { useLatest } from "./util";
import { plural, shortPath } from "./format";

type Props = {
  panes: Panes;
  name: (id: number) => string;
  runs: Record<string, RunInfo>;
  agents: Agent[];
  /** None at all (a first run): the message box leads to setting one up (`onSetUp`). */
  accounts: Account[];
  onSetUp: () => void;
  /** The workspace a recent folder's card opens, if it has one (else a new one). */
  opens: (path: string) => Workspace | undefined;
  settings: KaptnSettings | null;
  /** Each Captain thread's events this window has (`setLog`: a thread's, read back in full). */
  log: Record<number, CaptainEvent[]>;
  setLog: (thread: number, events: CaptainEvent[]) => void;
  /** The conversation open on Home (kept by the window, so it's there when you come back). */
  thread: number | null;
  setThread: (id: number | null) => void;
  onProject: (path: string) => void;
  onPane: (id: number) => void;
  onRuns: () => void;
  /** A worktree left behind (by its folder): its changes; merged back or deleted (`then`: once done). */
  onReview: (path: string) => void;
  onEndWorktree: (path: string, branch: string, merge: boolean, then: () => void) => void;
  openUrl: (url: string) => void;
  menu: (e: React.MouseEvent, items: MenuItem[]) => void;
  report: (e: Error) => void;
  /** A note in the window's toast, with an Undo. */
  note: (text: string, undo: () => void) => void;
};

export function Home(p: Props) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const loadThreads = () => client.request({ t: "captainthreads" }).then((m) => setThreads(m.threads), p.report);
  useEffect(() => void loadThreads(), []);
  // Read once for all of Home: what's left behind, and the projects (for Recent and for @ mentions).
  const [trees, reloadTrees] = useLeftovers(p.panes, p.report);
  const [known, setKnown] = useState<Known | null>(null);
  useEffect(() => void client.request({ t: "projects" }).then(setKnown, p.report), []);
  const shared: Shared = { threads, loadThreads, trees, reloadTrees, known, setKnown };
  // The open thread's events, read back once (they then come as they happen).
  useEffect(() => {
    const id = p.thread;
    if (id !== null) client.request({ t: "captainthread", id }).then((m) => p.setLog(id, m.events), p.report);
  }, [p.thread]);
  const below = useRef<HTMLDivElement>(null);
  const chatting = p.thread !== null;
  return (
    <div className={"home" + (chatting ? " chatting" : "")}>
      {chatting ? (
        <Chat {...p} {...shared} onBelow={() => below.current?.scrollIntoView({ behavior: "smooth" })} />
      ) : (
        <>
          <PageHead title="Home" />
          <Start {...p} {...shared} />
        </>
      )}
      <div className="home-below" ref={below}>
        {chatting && <Conversations threads={threads} open={p.setThread} />}
        <Recent {...p} {...shared} />
      </div>
    </div>
  );
}

type Known = { projects: Project[]; groups: Groups };
/** What Home reads once for the parts under it: the Captain's threads, the worktrees left behind,
 *  the projects and groups (`setKnown`: as a change saved them). */
type Shared = { threads: Thread[]; loadThreads: () => void; trees: Leftover[]; reloadTrees: () => void; known: Known | null; setKnown: (k: Known) => void };

// ---- what a thread shows ----

/** A thread's events read as messages, tool steps, approval cards and notes. */
type Item =
  | { kind: "user"; text: string }
  | { kind: "say"; text: string }
  | { kind: "note"; text: string; error?: boolean }
  | { kind: "tool"; id: string; what: string; result?: string; error?: boolean }
  /** `of`: the kind of request (what "Allow for this conversation" allows). */
  | { kind: "ask"; id: number; what: string; of: string; allow?: boolean; always?: boolean; gone?: boolean }
  /** One that passed without asking, its kind allowed for the conversation. */
  | { kind: "allowed"; what: string; of: string }
  /** kaptn's news of a pane or flow run the Captain started: it starts a turn, as a message does. */
  | { kind: "news"; text: string };

/** A tool step in a line: a command as it was run, anything else as its name. */
const toolLine = (name: string, input: Record<string, unknown>) => (typeof input?.command === "string" ? input.command : `${name} ${Object.values(input ?? {}).filter((v) => typeof v === "string").join(" ")}`.trim());

type Block = { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; is_error?: boolean };

const resultText = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x as Block).text ?? "").join("\n") : "");
const blocksOf = (e: CaptainEvent) => ((e.message as { content?: Block[] } | undefined)?.content ?? []) as Block[];

/** How each kind of event changes the items. */
const READ: Record<string, (items: Item[], e: CaptainEvent) => void> = {
  kaptn_user: (items, e) => items.push({ kind: "user", text: String(e.text) }),
  assistant: (items, e) => {
    for (const b of blocksOf(e)) {
      if (b.type === "text" && b.text?.trim()) items.push({ kind: "say", text: b.text });
      if (b.type === "tool_use") items.push({ kind: "tool", id: b.id!, what: toolLine(b.name!, b.input!) });
    }
  },
  // Tool results come back as the "user"'s.
  user: (items, e) => {
    for (const b of blocksOf(e).filter((b) => b.type === "tool_result")) {
      // The newest step of that id (ids are the agent's own, unique in practice).
      const t = [...items].reverse().find((i): i is Extract<Item, { kind: "tool" }> => i.kind === "tool" && i.id === b.tool_use_id);
      if (t) Object.assign(t, { result: resultText(b.content), error: !!b.is_error });
    }
  },
  result: (items, e) => void (e.subtype !== "success" && items.push({ kind: "note", error: true, text: `The Captain stopped. ${String(e.result ?? e.subtype)}` })),
  kaptn_approval: (items, e) => items.push({ kind: "ask", id: Number(e.id), what: String(e.what), of: String(e.kind ?? "") }),
  kaptn_decided: (items, e) => {
    const a = items.find((i): i is Extract<Item, { kind: "ask" }> => i.kind === "ask" && i.id === e.id);
    if (a && a.allow === undefined && !a.gone) Object.assign(a, e.gone ? { gone: true } : { allow: !!e.allow, always: !!e.always });
  },
  kaptn_allowed: (items, e) => items.push({ kind: "allowed", what: String(e.what), of: String(e.kind) }),
  kaptn_news: (items, e) => items.push({ kind: "news", text: String(e.text) }),
  kaptn_exit: (items, e) => void (!e.ok && items.push({ kind: "note", error: true, text: `The Captain ended with an error.${e.error ? ` ${String(e.error)}` : ""}` })),
  kaptn_stopped: (items) => items.push({ kind: "note", text: "Stopped." }),
};

function read(events: CaptainEvent[]) {
  const items: Item[] = [];
  events.forEach((e) => READ[e.type]?.(items, e));
  return items;
}

/** Whether the Captain is working on the thread's last message (yours, or kaptn's news it was sent). */
const working = (events: CaptainEvent[]) => {
  const turns = events.map((e) => e.type === "kaptn_user" || (e.type === "kaptn_news" && e.sent !== false));
  const last = turns.lastIndexOf(true);
  return last >= 0 && !events.slice(last).some((e) => ["result", "kaptn_exit", "kaptn_stopped"].includes(e.type));
};

/** The kinds of request the thread's Captain may make without asking now. */
function allowedKinds(events: CaptainEvent[]) {
  const kinds = new Set<string>();
  for (const e of events) {
    if (e.type === "kaptn_decided" && e.always) kinds.add(String(e.kind));
    if (e.type === "kaptn_revoked") kinds.delete(String(e.kind));
  }
  return kinds;
}

/** Every thread's requests waiting for the user, and whether any thread is working (the sidebar's
 *  Home row, and Needs you). */
export function captainState(log: Record<number, CaptainEvent[]>) {
  const asks: { thread: number; id: number; what: string }[] = [];
  let busy = false;
  for (const [thread, events] of Object.entries(log)) {
    busy ||= working(events);
    for (const it of read(events)) if (it.kind === "ask" && it.allow === undefined && !it.gone) asks.push({ thread: +thread, id: it.id, what: it.what });
  }
  return { busy, asks };
}

/** Items as shown: a turn's tool steps folded into one group. */
type Shown = Item | { kind: "steps"; steps: Extract<Item, { kind: "tool" }>[] };
function fold(items: Item[]): Shown[] {
  const out: Shown[] = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (it.kind !== "tool") out.push(it);
    else if (last?.kind === "steps") last.steps.push(it);
    else out.push({ kind: "steps", steps: [it] });
  }
  return out;
}

/** A turn: your message and what the Captain did after it (the first turn may have no message). */
type Turn = { user?: string; captain: Shown[] };
function turns(shown: Shown[]): Turn[] {
  const out: Turn[] = [];
  for (const it of shown) {
    if (it.kind === "user" || it.kind === "news" || !out.length) out.push({ user: it.kind === "user" ? it.text : undefined, captain: [] });
    if (it.kind !== "user") out[out.length - 1].captain.push(it);
  }
  return out;
}

const firstLine = (s = "") => s.trim().split("\n")[0];

/** The first line of the Captain's last finished reply: what the chat announces. */
function lastReply(ts: Turn[], busy: boolean) {
  const done = busy ? ts.slice(0, -1) : ts;
  const say = done
    .flatMap((t) => t.captain)
    .reverse()
    .find((it): it is Extract<Item, { kind: "say" }> => it.kind === "say");
  return firstLine(say?.text);
}

// ---- the message box ----

/** What `@` mentions: a group, a project (by its folder's name) or a pane. `token` is what's typed
 *  in, which the daemon reads back as what it stands for (captain.rs `mentions`). */
type Mention = { token: string; label: string; hint: string };

/** The `@` mention being typed before the caret: where its `@` is, and what follows it so far. */
function typing(text: string, caret: number) {
  const m = /(?:^|\s)@([^@\n]{0,40})$/.exec(text.slice(0, caret));
  return m ? { at: caret - m[1].length - 1, q: m[1].toLowerCase() } : null;
}

/** The list `@` opens in the message box, filtered as you type: arrows move, Enter or Tab picks,
 *  Escape closes it. */
function useMentions({ panes, agents, known }: Pick<Props, "panes" | "agents"> & Pick<Shared, "known">, text: string, setText: (t: string) => void, box: React.RefObject<HTMLTextAreaElement | null>) {
  const [caret, setCaret] = useState(0);
  const [sel, setSel] = useState(0);
  /** Where the `@` was whose list Escape closed. */
  const [closed, setClosed] = useState(-1);
  const t = typing(text, caret);
  const all: Mention[] = [
    ...(known?.groups.groups ?? []).map((g) => ({ token: g.name, label: g.name, hint: "group" })),
    ...(known?.projects ?? []).map((pr) => ({ token: basename(pr.path), label: basename(pr.path), hint: shortPath(pr.path) })),
    ...Object.entries(panes).map(([id, x]) => ({ token: `pane ${id}`, label: `pane ${id} · ${x.agent ? agentName(agents, x.agent) : "shell"} · ${x.title}`, hint: "" })),
  ];
  const list = t && t.at !== closed ? all.filter((m) => m.label.toLowerCase().includes(t.q)).slice(0, 8) : [];
  const at = Math.min(sel, list.length - 1);
  const pick = (m: Mention) => {
    const before = `${text.slice(0, t!.at)}@${m.token} `;
    setText(before + text.slice(caret));
    setCaret(before.length);
    requestAnimationFrame(() => box.current?.setSelectionRange(before.length, before.length));
  };
  /** A key for the list, if it's open: whether it took it. */
  const onKey = (e: React.KeyboardEvent) => {
    if (!list.length) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") setSel((at + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length);
    else if (e.key === "Enter" || e.key === "Tab") pick(list[at]);
    else if (e.key === "Escape") setClosed(t!.at);
    else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };
  const moved = (e: React.SyntheticEvent<HTMLTextAreaElement>) => (setCaret(e.currentTarget.selectionStart), setSel(0));
  return { list, at, pick, onKey, moved };
}

/** The message box: what's typed, the agent and its model, send or stop. */
function Composer({ agents, settings, report, panes, known, locked, busy, onSend, onStop, autoFocus }: Pick<Props, "agents" | "settings" | "report" | "panes"> & Pick<Shared, "known"> & { locked?: string; busy: boolean; onSend: (text: string) => void; onStop: () => void; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const mention = useMentions({ panes, agents, known }, text, setText, box);
  const listed = mention.list.length > 0;
  const send = () => {
    if (!text.trim()) return;
    onSend(text.trim());
    setText("");
  };
  return (
    <div className="composer">
      {listed && (
        <div className="mentions" id="mentions" role="listbox" aria-label="Mention">
          {mention.list.map((m, i) => (
            <div key={`${m.hint}${m.token}`} id={`mention-${i}`} role="option" aria-selected={i === mention.at} className={"mention" + (i === mention.at ? " sel" : "")} onMouseDown={(e) => (e.preventDefault(), mention.pick(m))}>
              <span className="mention-label">{m.label}</span>
              <span className="mention-hint">{m.hint}</span>
            </div>
          ))}
        </div>
      )}
      <textarea
        ref={box}
        aria-label="Message the Captain"
        placeholder="Ask the Captain to look into something, or to get work going. @ mentions a project or a pane."
        value={text}
        rows={2}
        autoFocus={autoFocus}
        aria-autocomplete="list"
        aria-controls={listed ? "mentions" : undefined}
        aria-activedescendant={listed ? `mention-${mention.at}` : undefined}
        onChange={(e) => (setText(e.target.value), mention.moved(e))}
        onSelect={mention.moved}
        onKeyDown={(e) => {
          if (mention.onKey(e) || e.key !== "Enter" || e.shiftKey) return;
          e.preventDefault();
          send();
        }}
      />
      <div className="composer-bar">
        <Picks agents={agents} settings={settings} report={report} locked={locked} />
        <span className="grow" />
        {busy ? (
          <button className="composer-go" aria-label="Stop" title="Stop" onClick={onStop}>
            <Square size={12} aria-hidden />
          </button>
        ) : (
          <button className="composer-go" aria-label="Send" title="Send (Enter)" disabled={!text.trim()} onClick={send}>
            <ArrowUp size={15} aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

/** The Captain's agent (for a new conversation: one keeps its agent, `locked`) and its model. */
function Picks({ agents, settings, report, locked }: Pick<Props, "agents" | "settings" | "report"> & { locked?: string }) {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const agent = locked ?? settings?.captain_agent ?? "";
  useEffect(() => {
    setModels([]);
    if (agent) client.request({ t: "models", agent }).then((m) => setModels(m.models), () => {});
  }, [agent]);
  const set = (key: string, value: string) => client.request({ t: "setsetting", key, value }).catch(report);
  const model = settings?.captain_model ?? "";
  return (
    <>
      <label className="composer-pick">
        Agent
        <select value={agent} disabled={!!locked} title={locked ? "A Captain chat keeps the agent it started with. Start a new chat for another agent." : "Which agent is the Captain"} onChange={(e) => void set("captain_agent", e.target.value)}>
          {agents
            .filter((a) => a.captain)
            .map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
        </select>
      </label>
      <label className="composer-pick">
        Model
        <select value={model} onChange={(e) => void set("captain_model", e.target.value)} title="The Captain's model. A change applies from the next message.">
          <option value="">Default</option>
          {[...new Set([...models.map((m) => m.id), ...(model ? [model] : [])])].map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

/** Sends to the open thread (none: a new one, which opens). */
function useSend(p: Props & Shared) {
  return (text: string) =>
    client.request({ t: "captainsend", thread: p.thread ?? undefined, text }).then((m) => {
      p.setThread(m.thread.id);
      p.loadThreads();
    }, p.report);
}

// ---- before a conversation ----

function Start(p: Props & Shared) {
  const send = useSend(p);
  return (
    <section className="home-start" aria-label="Captain">
      <h2 className="home-hello">What should the crew work on?</h2>
      <NeedsYou {...p} />
      <Composer {...p} busy={false} onSend={send} onStop={() => {}} autoFocus />
      {p.agents.length > 0 && !p.accounts.length ? (
        <p className="home-hint">
          Set up an agent account to start.{" "}
          <button className="btn" onClick={p.onSetUp}>
            Set up an account
          </button>
        </p>
      ) : (
        <p className="home-hint">The Captain runs kaptn for you. It looks into your projects, then gets the crew (agents in panes) working.</p>
      )}
      <Conversations threads={p.threads} open={p.setThread} />
    </section>
  );
}

/** The newest Captain chats, to pick one up again. */
function Conversations({ threads, open }: { threads: Thread[]; open: (id: number) => void }) {
  if (!threads.length) return null;
  return (
    <section className="convos" aria-label="Captain chats">
      <h2 className="home-title">Captain chats</h2>
      {threads.slice(0, 5).map((t) => (
        <button key={t.id} className="convo" onClick={() => open(t.id)}>
          <span className="convo-title">{t.title}</span>
          <span className="convo-when">{ago(t.updated)}</span>
        </button>
      ))}
    </section>
  );
}

// ---- in a conversation ----

function Chat(p: Props & Shared & { onBelow: () => void }) {
  const events = p.log[p.thread!] ?? [];
  const items = useMemo(() => fold(read(events)), [events]);
  const ts = useMemo(() => turns(items), [items]);
  const busy = working(events);
  const list = useRef<HTMLDivElement>(null);
  // In braces: scrollTo returns a promise in newer Chromium, and an effect may return only a cleanup.
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [items.length, busy]);
  const send = useSend(p);
  const t = p.threads.find((x) => x.id === p.thread);
  const allowed = useMemo(() => allowedKinds(events), [events]);
  const acts: Acts = {
    open: p.openUrl,
    approve: (id, allow, always) => void client.request({ t: "approve", id, allow, always }).catch(p.report),
    revoke: (kind) => (allowed.has(kind) ? () => void client.request({ t: "captainrevoke", thread: p.thread!, kind }).catch(p.report) : undefined),
  };
  return (
    <section className="chat" aria-label="Captain">
      <PageHead title={<ThreadSwitch threads={p.threads} current={t} open={p.setThread} />}>
        <button className="chat-new" onClick={() => p.setThread(null)} title="A new Captain chat">
          <Plus size={14} aria-hidden /> New
        </button>
      </PageHead>
      <NeedsYou {...p} compact />
      {/* Only a finished reply is read out, not every re-render of the log. Keyed by the thread:
          one opened isn't announced, only replies that come while it's open. */}
      <p key={p.thread} className="sr-only" aria-live="polite">
        {lastReply(ts, busy)}
      </p>
      <div className="chat-log" ref={list}>
        <div className="chat-col">
          {ts.map((turn, i) => (
            <Fragment key={i}>
              {turn.user !== undefined && <div className="msg-user">{turn.user}</div>}
              {turn.captain.length > 0 && (
                <div className="turn">
                  <Anchor size={14} className="turn-mark" aria-label="Captain" />
                  {turn.captain.map((it, j) => (
                    <ChatItem key={j} item={it} acts={acts} />
                  ))}
                </div>
              )}
            </Fragment>
          ))}
          {busy && (
            <div className="typing" role="status" aria-label="The Captain is working">
              <span />
              <span />
              <span />
            </div>
          )}
        </div>
      </div>
      <div className="chat-dock">
        <Composer {...p} locked={t?.agent} busy={busy} onSend={send} onStop={() => void client.request({ t: "captainstop", thread: p.thread! }).catch(p.report)} autoFocus />
        <button className="to-below" onClick={p.onBelow}>
          <ArrowDown size={12} aria-hidden /> Recent
        </button>
      </div>
    </section>
  );
}

/** The conversation's title: a click lists the others, to switch (a filter on top). Escape, a pick
 *  or a click elsewhere closes the list; the first two give the keyboard back to the title. */
function ThreadSwitch({ threads, current, open }: { threads: Thread[]; current?: Thread; open: (id: number) => void }) {
  const [shown, setShown] = useState(false);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const hide = () => (setShown(false), box.current?.querySelector("button")?.focus());
  useEscape(hide, shown);
  useEffect(() => {
    if (!shown) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setShown(false);
    window.addEventListener("mousedown", away);
    return () => window.removeEventListener("mousedown", away);
  }, [shown]);
  const found = threads.filter((t) => t.title.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="switch" ref={box}>
      <button className="switch-btn" aria-expanded={shown} onClick={() => setShown(!shown)}>
        {current?.title ?? "Captain chat"} <ChevronDown size={13} aria-hidden />
      </button>
      {shown && (
        <div className="switch-pop" role="dialog" aria-label="Captain chats">
          <input autoFocus aria-label="Find a Captain chat" placeholder="Find a Captain chat…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="switch-items">
            {found.map((t) => (
              <button key={t.id} className={"convo" + (t.id === current?.id ? " on" : "")} onClick={() => (open(t.id), hide())}>
                <span className="convo-title">{t.title}</span>
                <span className="convo-when">{ago(t.updated)}</span>
              </button>
            ))}
            {!found.length && <p className="muted">No Captain chat matches.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

/** What the chat's items do: open a link, answer an approval, and stop allowing a kind of request
 *  (undefined: it isn't allowed now). */
type Acts = { open: (url: string) => void; approve: (id: number, allow: boolean, always?: boolean) => void; revoke: (kind: string) => (() => void) | undefined };

/** "Stop allowing", while the kind is allowed for the conversation. */
function StopAllowing({ of, acts }: { of: string; acts: Acts }) {
  const stop = acts.revoke(of);
  return stop ? (
    <button className="link stop-allowing" onClick={stop} title={`Ask again before the Captain does this (${of})`}>
      Stop allowing
    </button>
  ) : null;
}

/** One thing in the Captain's part of a turn: a reply as plain text in the column; boxes only for
 *  what asks for you (approvals) and errors. */
function ChatItem({ item, acts }: { item: Shown; acts: Acts }) {
  switch (item.kind) {
    case "say":
      return (
        <div className="msg-captain">
          <Markdown text={item.text} open={acts.open} />
        </div>
      );
    case "news":
      return <div className="msg-note">{item.text}</div>;
    case "allowed":
      return (
        <div className="msg-note">
          Allowed: {item.what}
          <StopAllowing of={item.of} acts={acts} />
        </div>
      );
    case "note":
      return item.error ? (
        <div className="msg-error">
          <CircleAlert size={14} aria-hidden /> {item.text}
        </div>
      ) : (
        <div className="msg-note">{item.text}</div>
      );
    case "steps":
      return <Steps steps={item.steps} />;
    case "ask":
      return <Ask item={item} acts={acts} />;
    default:
      return null; // a message of yours (the turn shows it) or a tool step (in steps)
  }
}

/** A turn's tool steps: one quiet line, each command and what it printed when opened. One that
 *  failed opens them by itself and says why. */
function Steps({ steps }: { steps: Extract<Item, { kind: "tool" }>[] }) {
  const failed = steps.find((s) => s.error);
  return (
    <details className={"msg-steps" + (failed ? " failed" : "")} open={!!failed}>
      <summary>
        {failed ? (
          <>
            <CircleAlert size={13} aria-hidden /> Failed: {firstLine(failed.result) || failed.what}
          </>
        ) : (
          <>Ran {steps.length === 1 ? <code>{steps[0].what}</code> : `${steps.length} commands`}</>
        )}
      </summary>
      {steps.map((s) => (
        <div key={s.id} className={"cap-tool" + (s.error ? " failed" : "")}>
          <code>{s.what}</code>
          {s.result !== undefined && <pre>{s.result || "(nothing)"}</pre>}
        </div>
      ))}
    </details>
  );
}

/** What the Captain waits for the user to allow, and the answer once given. */
function Ask({ item, acts }: { item: Extract<Item, { kind: "ask" }>; acts: Acts }) {
  const answer = item.gone ? "No longer waiting" : item.allow === undefined ? null : item.always ? "Allowed for this conversation" : item.allow ? "Allowed" : "Denied";
  return (
    <div className={"cap-ask" + (answer ? " answered" : "")} role="group" aria-label="The Captain asks">
      <span>{item.what}?</span>
      {answer ? (
        <span className="muted">
          {answer}
          {item.always && <StopAllowing of={item.of} acts={acts} />}
        </span>
      ) : (
        <span className="cap-ask-btns">
          <button className="btn" onClick={() => acts.approve(item.id, false)}>
            Deny
          </button>
          {item.of && (
            <button className="btn" onClick={() => acts.approve(item.id, true, true)} title={`Let the Captain ${item.of} without asking, for the rest of this chat`}>
              Allow for this conversation
            </button>
          )}
          <button className="btn primary" onClick={() => acts.approve(item.id, true)}>
            Allow
          </button>
        </span>
      )}
    </div>
  );
}

// ---- needs you ----

type Row = { key: string; text: string; meta?: string; title?: string; go: () => void; actions?: { label: string; run: () => void }[] };

/** The panes' worktrees left behind, read again as worktree panes come and go (one closing may
 *  leave one). */
function useLeftovers(panes: Panes, report: (e: Error) => void) {
  const [list, setList] = useState<Leftover[]>([]);
  const load = () => void client.request({ t: "worktrees" }).then((m) => setList(m.worktrees), report);
  useEffect(load, [Object.keys(panes).filter((id) => panes[+id].worktree).join()]);
  return [list, load] as const;
}

/** A worktree left behind: a click reviews it; Merge, or Delete (asked first). */
function treeRow(w: Leftover, p: Pick<Props, "onReview" | "onEndWorktree">, reload: () => void): Row {
  const ahead = [w.commits && plural(w.commits, "commit"), w.changed && `${plural(w.changed, "file")} not committed`].filter(Boolean).join(", ");
  const end = (merge: boolean) => p.onEndWorktree(w.path, w.branch, merge, reload);
  return {
    key: `w${w.path}`,
    text: `${w.branch} in ${basename(w.repo)} was left behind`,
    meta: ahead || "nothing new",
    title: `${w.path}. Click to review its changes.`,
    go: () => p.onReview(w.path),
    actions: [
      { label: "Merge", run: () => end(true) },
      { label: "Delete…", run: () => end(false) },
    ],
  };
}

/** What waits for the user: what the Captain asks, panes that need them or are out of usage, flows
 *  waiting, worktrees left behind. */
function needsRows({ panes, name, runs, log, onPane, onRuns, setThread, trees, reloadTrees, ...p }: Props & Shared): Row[] {
  const rows: Row[] = captainState(log).asks.map((a) => ({ key: `a${a.id}`, text: `The Captain asks “${a.what}?”`, go: () => setThread(a.thread) }));
  for (const [id, x] of Object.entries(panes)) {
    const go = () => onPane(+id);
    if (x.state === "needs") rows.push({ key: `n${id}`, text: `${name(+id)} needs you`, go });
    if (x.switch_to || x.resume_at) rows.push({ key: `l${id}`, text: `${name(+id)} is out of usage`, go });
  }
  for (const r of Object.values(runs)) {
    if (!r.ended && r.nodes.some((n) => n.state === "needs")) rows.push({ key: `r${r.id}`, text: `Flow ${r.flow} waits for you`, go: onRuns });
  }
  return [...rows, ...trees.map((w) => treeRow(w, p, reloadTrees))];
}

/** What waits for the user, above the message box. `compact` (in a chat): one that folds, folded
 *  when it's long, so the chat keeps the room. */
function NeedsYou({ compact, ...p }: Props & Shared & { compact?: boolean }) {
  const rows = needsRows(p);
  if (!rows.length) return null;
  const list = (
    <div className="needs">
      {rows.map((r) => (
        <div key={r.key} className="needs-line">
          <button className="needs-row" onClick={r.go} title={r.title}>
            <Dot state="needs" /> {r.text}
            {r.meta && <span className="needs-meta">{r.meta}</span>}
          </button>
          {r.actions?.map((a) => (
            <button key={a.label} className="btn" onClick={a.run}>
              {a.label}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
  if (compact)
    return (
      <details className="needs-top" open={rows.length <= 3} aria-label="Needs you">
        <summary className="home-title">Needs you ({rows.length})</summary>
        {list}
      </details>
    );
  return (
    <section aria-label="Needs you">
      <h2 className="home-title">Needs you</h2>
      {list}
    </section>
  );
}

// ---- recent ----

function ago(ms: number) {
  if (!ms) return "";
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}
const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();

/** Recent before the projects are read. */
const UNREAD: { projects: Project[] | null; groups: Groups } = { projects: null, groups: { groups: [], hidden: [] } };

function Recent({ agents, onProject, opens, menu, report, note, known, setKnown }: Props & Shared) {
  const { projects, groups } = known ?? UNREAD;
  const [group, setGroup] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const save = (g: Groups) => client.request({ t: "projectssave", groups: g }).then(setKnown, report);
  const inGroup = (name: string, path: string, add: boolean) =>
    save({ ...groups, groups: groups.groups.map((g) => (g.name !== name ? g : { ...g, folders: add ? [...g.folders, path] : g.folders.filter((f) => !samePath(f, path)) })) });
  // A project in a group by one of its root folders can't leave it on its own: only those picked by hand.
  const groupItems = (pr: Project): MenuItem[] =>
    groups.groups.flatMap((g) => {
      if (!pr.groups.includes(g.name)) return [{ label: `Add to ${g.name}`, run: () => void inGroup(g.name, pr.path, true) }];
      return g.folders.some((f) => samePath(f, pr.path)) ? [{ label: `Remove from ${g.name}`, run: () => void inGroup(g.name, pr.path, false) }] : [];
    });
  const cardMenu = (e: React.MouseEvent, pr: Project) =>
    menu(e, [
      { label: "Open", run: () => onProject(pr.path) },
      { label: MAC ? "Open in Finder" : "Open in File Explorer", run: () => void client.request({ t: "openfolder", path: pr.path }).catch(report) },
      ...groupItems(pr),
      { label: "Hide", danger: true, run: () => hide(pr.path) },
    ]);
  // The groups as they are by then (another change may have come in between).
  const unhide = useLatest((path: string) => void save({ ...groups, hidden: groups.hidden.filter((h) => !samePath(h, path)) }));
  const hide = (path: string) => {
    void save({ ...groups, hidden: [...groups.hidden, path] });
    note(`Hid ${basename(path)}`, () => unhide(path));
  };
  const hiddenMenu = (e: React.MouseEvent) => menu(e, groups.hidden.map((path) => ({ label: `Show ${basename(path)}`, run: () => unhide(path) })));
  const shown = (projects ?? []).filter((pr) => !group || pr.groups.includes(group));

  return (
    <section aria-label="Recent folders">
      <div className="recent-head">
        <h2 className="home-title">Recent folders</h2>
        <div className="chips" role="group" aria-label="Groups">
          {[null, ...groups.groups.map((g) => g.name)].map((g) => (
            <button key={g ?? ""} className="chip" aria-pressed={group === g} onClick={() => setGroup(g)}>
              {g ?? "All"}
            </button>
          ))}
          {naming ? (
            <input
              className="chip-input"
              aria-label="New group's name"
              autoFocus
              onBlur={() => setNaming(false)}
              onKeyDown={(e) => {
                const name = e.currentTarget.value.trim();
                if (e.key === "Escape") setNaming(false);
                if (e.key !== "Enter" || !name) return;
                setNaming(false);
                void save({ ...groups, groups: [...groups.groups, { name, roots: [], folders: [] }] });
              }}
            />
          ) : (
            <button className="chip" onClick={() => setNaming(true)} title="Make a group of projects. Add a project to the group from the card's right-click menu.">
              + Group
            </button>
          )}
          {groups.hidden.length > 0 && (
            <button className="chip" aria-haspopup="menu" title="Projects you hid. Pick one to show it again." onClick={hiddenMenu}>
              Hidden ({groups.hidden.length})
            </button>
          )}
        </div>
      </div>
      {projects && !shown.length && <p className="muted">{group ? `No projects in ${group} yet. Add one from a card's right-click menu.` : "No folders yet. Open a workspace on a folder, and the folder shows here."}</p>}
      <div className="recent">
        {shown.map((pr) => (
          <button key={pr.path} className="project" data-path={pr.path} onClick={() => onProject(pr.path)} onContextMenu={(e) => (e.preventDefault(), cardMenu(e, pr))} title={pr.path}>
            <span className="project-name">
              <FolderOpen size={14} aria-hidden /> {basename(pr.path)}
              {pr.needs > 0 && <Dot state="needs" />}
            </span>
            <span className="project-path">{shortPath(pr.path)}</span>
            <span className="project-meta">
              {[ago(pr.updated), pr.branch, pr.panes ? `${pr.panes} open` : "", pr.agents.map((a) => agentName(agents, a)).join(", ")].filter(Boolean).join(" · ")}
            </span>
            <Opens w={opens(pr.path)} />
          </button>
        ))}
      </div>
    </section>
  );
}

/** What a recent folder's card opens: its workspace, or a new one. */
function Opens({ w }: { w?: Workspace }) {
  return <span className="project-opens">{w ? `Opens workspace ${wsName(w)}` : "Opens a new workspace"}</span>;
}
