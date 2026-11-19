// The Captain view: the open chat with the Captain (an agent that runs kaptn for you, captain.rs),
// its message box under it; the chats (pinned, then recent) in a menu from its title; beside it, when
// opened, its crew: what waits for you, the agents it started and every step it took. Home has a card
// of the current chat; sending there opens this view. A second tab holds the Captain's notepad.
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Anchor, ArrowDown, ChevronDown, ChevronRight, CircleAlert, Plus, RotateCcw, Search, Users, X } from "lucide-react";
import { client } from "./client";
import { K } from "./commands";
import { Copy, Markdown } from "./md";
import type { Account, CaptainEvent, Event, Listed } from "./protocol";
import { approve, Ask, chatActions, Composer, firstLine, fold, helping, lastReply, pendingAsks, read, saidIn, StateChip, stateOf, StopAllowing, turns, useKnown, type Acts, type ComposerProps, type Item, type HelperItem, type Known, type Seen, type Shown, type ThreadState, type Tool, type Turn } from "./chat";
import { arrowRows, Box, Dot, NeedsAccount, Page, Rename, rowKeys, STATE_LABEL, type Confirmation, type MenuItem } from "./widgets";
import { ago, dateTime, plural, time } from "./format";
import { basename } from "./layout";
import { useLatest, useStoredFlag } from "./util";
import { Notepad } from "./Notepad";

type Props = Pick<ComposerProps, "panes" | "agents" | "settings" | "report"> & {
  /** None at all (a first run): the view leads to setting one up (`onSetUp`). */
  accounts: Account[];
  onSetUp: () => void;
  /** Each thread's events this window has (`setLog`: a thread's, read back in full), and the kinds of
   *  request each may make without asking now. */
  log: Record<number, CaptainEvent[]>;
  allowed: Record<number, string[]>;
  setLog: (m: Event<"captainlog">) => void;
  threads: Listed[];
  loadThreads: () => void;
  /** The chat open (kept by the window, so it's there when you come back); none: a new one. */
  thread: number | null;
  setThread: (id: number | null) => void;
  seen: Seen;
  markSeen: (id: number, at: number) => void;
  openUrl: (url: string) => void;
  menu: (e: React.MouseEvent | React.KeyboardEvent, items: MenuItem[]) => void;
  confirm: (c: Confirmation) => void;
  /** The menu of chats open (from the chat's title, or its shortcut). */
  listOpen: boolean;
  toggleList: () => void;
  closeList: () => void;
  /** Goes to a pane (an agent the Captain started). */
  onPane: (id: number) => void;
  /** An agent a chat started, shown beside the chat (the window's; they're in no workspace), in the
   *  crew's place; `hideHelper` puts the crew back. */
  helper?: React.ReactNode;
  hideHelper?: () => void;
  /** The notepads (null: not read yet): the Captain's is "captain". */
  notes: Record<string, string> | null;
};

const TABS = [
  ["chats", "Chats"],
  ["notes", "Notepad"],
] as const;

/** What a chat in the list can have done to it, all from its menu (right-click, the menu key):
 *  renamed (in place), pinned or unpinned, deleted (asked first). */
type ThreadTools = { rename: (t: Listed) => void; remove: (t: Listed) => void; menu: (e: React.MouseEvent | React.KeyboardEvent, t: Listed) => void };

export function Captain(p: Props) {
  const [known] = useKnown(p.report);
  const [renaming, setRenaming] = useState<number | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("chats");
  const t = p.threads.find((x) => x.id === p.thread);
  // The open chat's events, read back once (they then come as they happen).
  useEffect(() => {
    if (p.thread !== null) client.request({ t: "captainthread", id: p.thread }).then(p.setLog, p.report);
  }, [p.thread]);
  // Looking at a chat is seeing what it did.
  useEffect(() => void (t && p.markSeen(t.id, t.active)), [t?.id, t?.active]);
  const edit = (id: number, change: { title?: string; pinned?: boolean }) => void client.request({ t: "captainedit", id, ...change }).then(p.loadThreads, p.report);
  const remove = (x: Listed) =>
    p.confirm({
      title: "Delete this chat?",
      body: `“${x.title}” and its messages are deleted. If the Captain is working on it, it stops.`,
      action: "Delete chat",
      run: () =>
        void client.request({ t: "captaindelete", id: x.id }).then(() => {
          // The keyboard goes to the next chat (the one before, at the end; else the search).
          const rows = [...document.querySelectorAll<HTMLElement>(".cap-thread")];
          const at = rows.findIndex((r) => r.dataset.thread === String(x.id));
          const next = (rows[at + 1] ?? rows[at - 1])?.dataset.thread;
          if (p.thread === x.id) p.setThread(null);
          requestAnimationFrame(() => document.querySelector<HTMLElement>(next ? `.cap-thread[data-thread="${next}"]` : ".cap-search input, .captain .composer textarea")?.focus());
          p.loadThreads();
        }, p.report),
    });
  const tools: ThreadTools = {
    rename: (x) => setRenaming(x.id),
    remove,
    menu: (e, x) =>
      p.menu(e, [
        { label: "Rename", keys: "F2", run: () => setRenaming(x.id) },
        { label: x.pinned ? "Unpin" : "Pin to the top", run: () => edit(x.id, { pinned: !x.pinned }) },
        { label: "Delete chat…", keys: "Delete", danger: true, run: () => remove(x) },
      ]),
  };
  // Renamed or not, the keyboard goes back to its row.
  const renamed = (id: number, v: string | null) => {
    setRenaming(null);
    if (v?.trim()) edit(id, { title: v });
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.cap-thread[data-thread="${id}"]`)?.focus());
  };
  // A chat picked from the menu, or a new one: the menu closes, the keyboard goes to its box.
  const pick = (id: number | null) => (p.closeList(), p.setThread(id), requestAnimationFrame(() => document.querySelector<HTMLElement>(".captain .composer textarea")?.focus()));
  const [crewOpen, toggleCrew] = useStoredFlag("captain-crew", "open");
  // The menu is the chats tab's (opened on the notepad, it shows them); it's gone with the view.
  useEffect(() => void (p.listOpen && setTab("chats")), [p.listOpen]);
  const close = useLatest(p.closeList);
  useEffect(() => () => close(), []);
  return (
    <Page
      title="Captain"
      className="captain"
      actions={
        <div className="page-tabs" role="tablist" aria-label="Captain">
          {TABS.map(([k, name]) => (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>
              {name}
            </button>
          ))}
        </div>
      }
    >
      {/* Both kept: a message half typed in the chat stays while the notepad is shown. */}
      <div className="cap-notes" hidden={tab !== "notes"}>
        {tab === "notes" && <Notepad note="captain" notes={p.notes} label="The Captain's notepad" hint="The Captain reads and edits it too (kaptn note), in every chat." report={p.report} autoFocus />}
      </div>
      <div className="cap-body" hidden={tab !== "chats"}>
        <Chat
          key={p.thread ?? "new"}
          {...p}
          t={t}
          known={known}
          onNew={() => pick(null)}
          crew={{ open: crewOpen, toggle: toggleCrew }}
          list={p.listOpen && <ChatList panes={p.panes} threads={p.threads} current={p.thread} open={pick} seen={p.seen} renaming={renaming} onRenamed={renamed} tools={tools} onHide={p.closeList} />}
        />
      </div>
    </Page>
  );
}

// ---- the list ----

type ListProps = { panes: Props["panes"]; threads: Listed[]; current: number | null; open: (id: number) => void; seen: Seen; renaming: number | null; onRenamed: (id: number, v: string | null) => void; tools: ThreadTools; onHide: () => void };

/** What a click or the keyboard may move to without closing the menu of chats: the menu, its
 *  button, and what it opens (a row's menu, the question before a delete; those keep their own
 *  mousedown, but not their backdrops). */
const KEEPS_LIST = ".cap-list, .cap-fold, .menu, .menu-backdrop, dialog";

/** The menu of chats, under the open one's title: a search over them, the pinned ones, then the
 *  rest, the newest first. Arrows move through them, Enter opens one, F2 renames it, Delete deletes
 *  it (asked first); a right-click or the menu key has all of that. Escape, a click elsewhere or
 *  the keyboard leaving it closes it. */
function ChatList({ panes, threads, current, open, seen, renaming, onRenamed, tools, onHide }: ListProps) {
  const [q, setQ] = useState("");
  const shown = threads.filter((t) => t.title.toLowerCase().includes(q.toLowerCase())).sort((a, b) => b.active - a.active);
  const hide = useLatest(onHide);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // After the message box's own autoFocus, which would take it otherwise; not on a touch screen
    // (the phone's chats screen), where it would bring up the keyboard.
    if (!matchMedia("(pointer: coarse)").matches) requestAnimationFrame(() => search.current?.focus());
    const away = (e: MouseEvent) => !(e.target as Element).closest?.(KEEPS_LIST) && hide();
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, []);
  const onEscape = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape" || (e.target as HTMLElement).closest(".rename")) return;
    e.preventDefault();
    onHide();
    document.querySelector<HTMLElement>(".cap-fold")?.focus();
  };
  // Tabbed out of: closed (a click out is the mousedown's).
  const onBlur = (e: React.FocusEvent) => (e.relatedTarget as Element | null)?.closest(KEEPS_LIST) === null && onHide();
  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const t = threads.find((x) => String(x.id) === (e.target as HTMLElement).dataset.thread);
    if (!t || arrowRows(".cap-thread")(e)) return;
    if (e.key === "F2") tools.rename(t);
    else if (e.key === "Delete") tools.remove(t);
    else return;
    e.preventDefault();
  };
  // One stop for Tab in the list (the open chat, else the first); arrows move between them.
  const stop = shown.some((t) => t.id === current) ? current : shown[0]?.id;
  const row = (t: Listed) => <ThreadRow key={t.id} t={t} on={t.id === current} tab={t.id === stop} state={t.id === current ? undefined : stateOf(t, seen, helping(panes, t.id))} open={open} renaming={renaming === t.id} onRenamed={onRenamed} tools={tools} />;
  const pinned = shown.filter((t) => t.pinned);
  const recent = shown.filter((t) => !t.pinned);
  return (
    <nav id="cap-list" className="cap-list" aria-label="Captain chats" onKeyDown={onEscape} onBlur={onBlur}>
      <label className="cap-search">
        <Search size={13} aria-hidden />
        <input ref={search} type="search" placeholder="Search chats" aria-label="Search chats" value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      <div className="cap-threads" onKeyDown={onKey}>
        {pinned.length > 0 && <h2 className="cap-group">Pinned</h2>}
        {pinned.map(row)}
        {pinned.length > 0 && recent.length > 0 && <h2 className="cap-group">Recent</h2>}
        {recent.map(row)}
        {!shown.length && <p className="cap-none">{threads.length ? `No chat matches “${q}”.` : "No chats yet."}</p>}
      </div>
    </nav>
  );
}

function ThreadRow({ t, on, tab, state, open, renaming, onRenamed, tools }: { t: Listed; on: boolean; tab: boolean; state: ThreadState; open: (id: number) => void; renaming: boolean; onRenamed: ListProps["onRenamed"]; tools: ThreadTools }) {
  return (
    <div
      className={"cap-thread" + (on ? " on" : "")}
      data-thread={t.id}
      aria-current={on}
      title={`${t.title}\nDouble-click to rename · Right-click for more`}
      onClick={() => open(t.id)}
      onDoubleClick={(e) => !(e.target as HTMLElement).closest(".rename") && tools.rename(t)}
      onContextMenu={(e) => tools.menu(e, t)}
      // while renaming, the keys are the field's
      {...(renaming ? {} : rowKeys(() => open(t.id), (e) => tools.menu(e, t)))}
      tabIndex={tab ? 0 : -1}
    >
      <span className="dot-slot">
        <Dot state={state} />
      </span>
      <span className="cap-thread-title">{renaming ? <Rename value={t.title} onDone={(v) => onRenamed(t.id, v)} /> : t.title}</span>
      <span className="cap-thread-when">{ago(t.active)}</span>
    </div>
  );
}

// ---- the open chat ----

/** The crew panel: open (remembered by the window), and how to open or close it. */
type CrewToggle = { open: boolean; toggle: () => void };
type ChatProps = Props & { t?: Listed; known: Known | null; onNew: () => void; crew: CrewToggle; list: React.ReactNode };

/** What waits for you in a chat, the agents it started, and its steps: the crew panel's, counted on
 *  its button. */
function crewOf(items: Item[]) {
  const started = items.filter((it): it is HelperItem => it.kind === "helper");
  const steps = items.filter((it): it is Tool => it.kind === "tool");
  return { asks: pendingAsks(items), started, steps };
}
type CrewData = ReturnType<typeof crewOf>;

/** What the Captain asks, that it's working, or its last finished reply. */
const announce = (t: Listed | undefined, busy: boolean, ts: Turn[]) => {
  const asking = t?.asks[t.asks.length - 1];
  return asking ? `The Captain asks: ${asking.what}?` : busy ? "The Captain is working" : lastReply(ts, busy);
};

function Chat(p: ChatProps) {
  const events = useMemo(() => (p.thread === null ? [] : (p.log[p.thread] ?? [])), [p.log, p.thread]);
  const items = useMemo(() => read(events), [events]);
  const ts = useMemo(() => turns(fold(items)), [items]);
  const [seed, setSeed] = useState<{ text: string }>();
  const { busy, state, send, stop } = chatActions(p.thread, p.t, p.panes, p.report, (id) => (p.setThread(id), p.loadThreads()));
  const allowed = p.allowed[p.thread ?? -1];
  // The same while what they read stays: the turns shown don't draw again for every event.
  const [open, report, retry, goPane] = [useLatest(p.openUrl), useLatest(p.report), useLatest(send), useLatest(p.onPane)];
  const acts: Acts = useMemo(
    () => ({
      open,
      approve: approve(report),
      revoke: (kind) => (allowed?.includes(kind) ? () => void client.request({ t: "captainrevoke", thread: p.thread!, kind }).catch(report) : undefined),
      goPane,
    }),
    [allowed, p.thread],
  );
  const crew = useMemo(() => crewOf(items), [items]);
  const agents = p.thread === null ? undefined : { panes: p.panes, thread: p.thread };
  const { shown, onCrew } = crewShown(p);
  return (
    <>
      <section className="cap-chat chat" aria-label={p.t?.title ?? "New chat"}>
        <ChatHead t={p.t} state={state} list={p.list} listOpen={p.listOpen} onList={p.toggleList} onNew={p.onNew} crew={agents && <CrewButton crew={crew} agents={agents} shown={shown} onClick={onCrew} />} />
        {/* Read out as it changes (not every re-render of the log); a chat opened isn't announced. */}
        <p className="sr-only" aria-live="polite">
          {announce(p.t, busy, ts)}
        </p>
        {p.thread === null ? <Start known={p.known} accounts={p.accounts} agents={p.agents} onSetUp={p.onSetUp} onExample={(text) => setSeed({ text })} /> : <Log ts={ts} busy={busy} acts={acts} onRetry={retry} agents={agents!} />}
        <div className="cap-dock">
          <Composer key={p.thread ?? "new"} {...p} known={p.known} locked={p.t?.agent} busy={busy} onSend={send} onStop={stop} seed={seed} draft={p.thread} autoFocus />
        </div>
      </section>
      {p.helper || (shown && agents && <Crew crew={crew} acts={acts} agents={agents} onClose={p.crew.toggle} />)}
    </>
  );
}

/** The crew shown (an agent's terminal may be in its place), and its button: with the terminal
 *  shown, the button puts the crew back. */
const crewShown = (p: ChatProps) => ({
  shown: p.crew.open && !p.helper,
  onCrew: () => (p.helper ? (p.hideHelper?.(), !p.crew.open && p.crew.toggle()) : p.crew.toggle()),
});

/** A pane of this chat's still open (pane ids start again after a restart: another may have it now). */
const paneOf = (agents: AgentsOf, pane: number) => (agents.panes[pane]?.thread === agents.thread ? agents.panes[pane] : undefined);
const running = (agents: AgentsOf, pane: number) => ["working", "needs"].includes(paneOf(agents, pane)?.state ?? "");

/** The chat's title, a menu of the chats (its button), its state; the crew's button and New chat. */
function ChatHead({ t, state, list, listOpen, onList, onNew, crew }: { t?: Listed; state: ThreadState; list: React.ReactNode; listOpen: boolean; onList: () => void; onNew: () => void; crew: React.ReactNode }) {
  const title = t?.title ?? "New chat";
  return (
    <header className="cap-chat-head">
      <div className="cap-pick">
        <h2 className="cap-chat-title">
          <button className="cap-fold" aria-expanded={listOpen} aria-controls="cap-list" title={`${title}\nThe chats (${K.captainList})`} onClick={onList}>
            <span className="cap-chat-name">{title}</span>
            <ChevronDown size={14} aria-hidden />
          </button>
        </h2>
        {list}
      </div>
      <StateChip state={state} />
      <span className="cap-head-acts">
        {crew}
        <button className="btn cap-new" onClick={onNew} title="Start a new chat with the Captain">
          <Plus size={13} aria-hidden /> New chat
        </button>
      </span>
    </header>
  );
}

/** The crew's button: how many of its agents work, how many questions wait (amber then). */
function CrewButton({ crew, agents, shown, onClick }: { crew: CrewData; agents: AgentsOf; shown: boolean; onClick: () => void }) {
  const working = crew.started.filter((h) => running(agents, h.pane)).length;
  const waiting = crew.asks.length;
  return (
    <button className={"cap-crew-btn" + (waiting ? " needs" : "")} aria-expanded={shown} aria-controls={shown ? "cap-crew" : undefined} title={shown ? "Hide the crew" : "What waits for you, the agents it started and every step it took"} onClick={onClick}>
      <Users size={13} aria-hidden /> Crew
      {working > 0 && <span className="cap-crew-n">{working} working</span>}
      {waiting > 0 && <span className="cap-crew-n needs">{waiting} waiting</span>}
    </button>
  );
}

const toCrewButton = () => requestAnimationFrame(() => document.querySelector<HTMLElement>(".cap-crew-btn")?.focus());

/** Beside the chat: what waits for you (answered here or in the chat, both go), the agents it
 *  started, and every step it took, each opened for its output. */
function Crew({ crew, acts, agents, onClose }: { crew: CrewData; acts: Acts; agents: AgentsOf; onClose: () => void }) {
  const { asks, started, steps } = crew;
  // A question answered here goes, and the keyboard with it: to the next one, else to the button.
  useEffect(() => {
    if (document.activeElement !== document.body) return;
    const next = document.querySelector<HTMLElement>(".cap-crew .cap-ask button");
    if (next) next.focus();
    else toCrewButton();
  }, [asks.length]);
  return (
    <aside id="cap-crew" className="cap-crew" aria-label="Crew">
      <header className="cap-crew-head">
        <h2>Crew</h2>
        <button className="icon-btn" aria-label="Hide the crew" onClick={() => (onClose(), toCrewButton())}>
          <X size={14} aria-hidden />
        </button>
      </header>
      <div className="cap-crew-body">
        {asks.length > 0 && (
          <section>
            <h3 className="needs">Waiting for you · {asks.length}</h3>
            {asks.map((a) => (
              <Ask key={a.id} item={a} acts={acts} />
            ))}
          </section>
        )}
        <section>
          <h3>Agents · {started.length}</h3>
          {started.length ? <Agents started={started} agents={agents} open={acts.goPane} /> : <p className="cap-none">None started in this chat.</p>}
        </section>
        <section>
          <h3>What it did · {plural(steps.length, "step")}</h3>
          {steps.length ? (
            <ol className="cap-crew-steps">
              {steps.map((s) => (
                <li key={s.id} className={stepState(s)}>
                  <details>
                    <summary>
                      <code>{s.what}</code>
                      <span className="cap-crew-out">{STEP_STATE[stepState(s)] ?? firstLine(s.result)}</span>
                    </summary>
                    <StepOut s={s} />
                  </details>
                </li>
              ))}
            </ol>
          ) : (
            <p className="cap-none">None yet.</p>
          )}
        </section>
      </div>
    </aside>
  );
}

/** A step that failed, or that the user said no to (an answer, not a failure); else "". */
const stepState = (s: Tool) => (s.error ? "failed" : s.denied ? "denied" : "");
const STEP_STATE: Record<string, string | undefined> = { failed: "failed", denied: "denied by you" };
/** What a step printed, once it's done. */
const StepOut = ({ s }: { s: Tool }) => (s.result === undefined ? null : <pre tabIndex={0}>{s.result || "(nothing)"}</pre>);

/** A chat with nothing in it yet: what the Captain does, and a few things to ask it about the user's
 *  own recent projects (a click puts one in the box). */
function Start({ known, accounts, agents, onSetUp, onExample }: { known: Known | null; accounts: Account[]; agents: { id: string }[]; onSetUp: () => void; onExample: (text: string) => void }) {
  const names = [...(known?.projects ?? [])].sort((a, b) => b.updated - a.updated).slice(0, 3).map((pr) => basename(pr.path));
  const asks = [(n: string) => `What changed in ${n} this week?`, (n: string) => `Which branches in ${n} are waiting to be merged?`, (n: string) => `Look over the changes not committed yet in ${n}`];
  const examples = names.map((n, i) => asks[i](n));
  return (
    <div className="cap-start">
      <div className="cap-col">
        <span className="cap-mark">
          <Anchor size={13} aria-hidden />
        </span>
        <h2 className="cap-start-title">What should the crew work on?</h2>
        <p className="cap-start-line">The Captain runs kaptn for you: it looks into your projects, gets agents working in panes, and asks before anything risky.</p>
        {agents.length > 0 && !accounts.length && <NeedsAccount who="It" className="cap-start-line" onSetUp={onSetUp} />}
        {examples.length > 0 && (
          <Box title="Try asking" className="cap-examples">
            {examples.map((x) => (
              <button key={x} className="cap-example" onClick={() => onExample(x)}>
                {x}
              </button>
            ))}
          </Box>
        )}
      </div>
    </div>
  );
}

/** The messages, kept at the newest while it's scrolled there (smoothly as they come); scrolled up,
 *  they stay put and a button goes back. */
/** The panes and the chat, for the agents a turn started (only those turns get them: the others don't
 *  draw again as panes change). */
type AgentsOf = { panes: Props["panes"]; thread: number };

function Log({ ts, busy, acts, onRetry, agents }: { ts: Turn[]; busy: boolean; acts: Acts; onRetry: (text: string) => void; agents: AgentsOf }) {
  const box = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const top = useRef(-1);
  const [away, setAway] = useState(false);
  const smooth = () => (matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
  useLayoutEffect(() => {
    // The first time straight there; then gliding to what came.
    if (stuck.current) box.current?.scrollTo({ top: box.current.scrollHeight, behavior: top.current < 0 ? "auto" : smooth() });
  });
  const onScroll = () => {
    const el = box.current!;
    const end = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    // Only the user scrolls up: a glide down to the newest keeps it at the newest.
    stuck.current = end || (stuck.current && el.scrollTop >= top.current);
    top.current = el.scrollTop;
    setAway(!stuck.current);
  };
  const latest = () => ((stuck.current = true), setAway(false), box.current?.scrollTo({ top: box.current.scrollHeight, behavior: smooth() }));
  return (
    <div className="cap-log-wrap">
      <div className="cap-log" ref={box} onScroll={onScroll}>
        <div className="cap-col">
          {ts.map((turn, i) => (
            <TurnView key={i} turn={turn} acts={acts} going={busy && i === ts.length - 1} latest={i === ts.length - (busy ? 2 : 1)} onRetry={onRetry} agents={turn.captain.some((it) => it.kind === "helper") ? agents : undefined} />
          ))}
        </div>
      </div>
      {away && (
        <button className="cap-latest" onClick={latest}>
          <ArrowDown size={13} aria-hidden /> Jump to latest
        </button>
      )}
    </div>
  );
}

/** The Captain's part of a turn, shown in order: what it said (a box, its replies run together),
 *  or a line or card between them. Its steps are the turn's one line instead. */
type Part = { box: true; items: Shown[] } | { box: false; item: Shown };
const BOXED = (it: Shown) => it.kind === "say" || (it.kind === "note" && !!it.error);

function parts(items: Shown[]): Part[] {
  const out: Part[] = [];
  for (const it of items) {
    if (it.kind === "steps" || it.kind === "helper") continue;
    const last = out[out.length - 1];
    if (!BOXED(it)) out.push({ box: false, item: it });
    else if (last?.box) last.items.push(it);
    else out.push({ box: true, items: [it] });
  }
  return out;
}

/** When something was said, as the chat shows it (the full date on hover). */
const When = ({ at }: { at?: number }) => (at ? <time className="msg-time" dateTime={new Date(at).toISOString()} title={dateTime(at)}>{time(at)}</time> : null);

/** A turn: your message (on the right), then the Captain's (on the left, under its name): its steps in
 *  one line beside its name, its replies, cards and notes; when it's over, when, Copy and Retry under them. */
const TurnView = memo(function TurnView({ turn, acts, going, latest, onRetry, agents }: { turn: Turn; acts: Acts; going: boolean; latest: boolean; onRetry: (text: string) => void; agents?: AgentsOf }) {
  const steps = turn.captain.flatMap((it) => (it.kind === "steps" ? it.steps : []));
  const started = turn.captain.flatMap((it) => (it.kind === "helper" ? [it] : []));
  const ps = parts(turn.captain);
  const user = turn.user;
  const said = saidIn(turn);
  const at = turn.captain.reduce<number | undefined>((t, it) => (it.kind === "say" ? (it.at ?? t) : t), undefined);
  const done = !going && (!!said || user !== undefined);
  return (
    <div className="turn">
      {user !== undefined && (
        <div className="msg-you">
          <span className="sr-only">You:</span>
          <span className="msg-acts">
            <When at={turn.at} />
            <Copy text={user} what="message" />
          </span>
          <div className="msg-user">{user}</div>
        </div>
      )}
      {(steps.length > 0 || ps.length > 0 || going) && (
        <div className="cap-turn">
          <div className="cap-who">
            <span className="cap-name">Captain</span>
            {steps.length > 0 && <Steps steps={steps} />}
          </div>
          <div className="cap-lane">
            {ps.map((part, i) => (
              <Fragment key={i}>{part.box ? <Reply items={part.items} acts={acts} /> : <Line item={part.item} acts={acts} />}</Fragment>
            ))}
            <Agents started={started} agents={agents} open={acts.goPane} />
            {going && (
              <div className="typing" aria-hidden>
                <span />
                <span />
                <span />
              </div>
            )}
            {done && <ReplyActs latest={latest} at={at} text={said} retry={user !== undefined ? () => onRetry(user) : undefined} />}
          </div>
        </div>
      )}
    </div>
  );
});

/** The agents the Captain started in a turn, as they are now: working, needing you, done (their
 *  pane closes once the Captain has read the answer). A click goes to one still open. */
function Agents({ started, agents, open }: { started: Extract<Item, { kind: "helper" }>[]; agents?: AgentsOf; open?: (id: number) => void }) {
  if (!started.length || !agents || !open) return null;
  return (
    <ul className="msg-agents" aria-label="Agents the Captain started">
      {started.map(({ pane, name }) => {
        const info = paneOf(agents, pane);
        const state = !info || info.state === "idle" ? "done" : info.state;
        return (
          <li key={pane}>
            <button className={"msg-agent " + state} disabled={!info} title={info ? `${info.title}. Click to go to its pane.` : "Done. Its pane closed once the Captain had its answer."} onClick={() => open(pane)}>
              <Dot state={state} />
              <span className="msg-agent-name">{name || `Pane ${pane}`}</span>
              <span className="msg-agent-state">{STATE_LABEL[state]}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function ReplyActs({ latest, at, text, retry }: { latest: boolean; at?: number; text: string; retry?: () => void }) {
  return (
    <div className={"msg-acts" + (latest ? " latest" : "")}>
      <When at={at} />
      {text && <Copy text={text} what="reply" />}
      {retry && (
        <button className="msg-act" title="Send your message again" onClick={retry}>
          <RotateCcw size={13} aria-hidden /> Retry
        </button>
      )}
    </div>
  );
}

function Reply({ items, acts }: { items: Shown[]; acts: Acts }) {
  return (
    <>
      {items.map((it, i) =>
        it.kind === "say" ? (
          <div key={i} className="msg-captain">
            <Markdown text={it.text} open={acts.open} />
          </div>
        ) : (
          <div key={i} className="msg-error">
            <CircleAlert size={13} aria-hidden /> {(it as Extract<Item, { kind: "note" }>).text}
          </div>
        ),
      )}
    </>
  );
}

/** A quiet line (kaptn's news, a request that passed unasked, a note), or an approval card. */
function Line({ item, acts }: { item: Shown; acts: Acts }) {
  if (item.kind === "ask") return <Ask item={item} acts={acts} />;
  if (item.kind === "allowed")
    return (
      <div className="msg-note">
        Allowed: {item.what}
        <StopAllowing of={item.of} acts={acts} />
      </div>
    );
  return <div className="msg-note">{"text" in item ? item.text : null}</div>;
}

/** A turn's tool steps as one line: how many and the latest (or the one the user said no to);
 *  opened (a click, Enter), each command and what it printed. One that failed says so instead, and
 *  opens them by itself. */
function Steps({ steps }: { steps: Tool[] }) {
  const failed = steps.find((s) => s.error);
  const denied = [...steps].reverse().find((s) => s.denied);
  const last = denied ?? steps[steps.length - 1];
  return (
    <details className={"msg-steps" + (failed ? " failed" : "")} open={!!failed}>
      <summary>
        <ChevronRight size={13} className="msg-steps-chev" aria-hidden />
        {failed ? (
          <>
            <CircleAlert size={13} aria-hidden /> <span className="msg-steps-what">Failed: {firstLine(failed.result) || failed.what}</span>
          </>
        ) : (
          <>
            <span className="msg-steps-count">{plural(steps.length, "step")}</span>
            <span aria-hidden>·</span>
            <code>{last.what}</code>
            {denied && <span className="msg-steps-count">denied by you</span>}
          </>
        )}
      </summary>
      <div className="cap-tools">
        {steps.map((s) => (
          <div key={s.id} className={("cap-tool " + stepState(s)).trim()}>
            <code>{s.what}</code>
            <StepOut s={s} />
          </div>
        ))}
      </div>
    </details>
  );
}
