// The Captain view: the chats with the Captain (an agent that runs kaptn for you, captain.rs), listed
// on the left (pinned, then recent), the open one on the right with the message box under it. Home
// has a card of the current chat; sending there opens this view.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ChevronRight, CircleAlert, Pencil, Pin, PinOff, Plus, RotateCcw, Search, Trash2 } from "lucide-react";
import { client } from "./client";
import { Copy, Markdown } from "./md";
import type { Account, CaptainEvent, Event, Listed } from "./protocol";
import { approve, Ask, Composer, firstLine, fold, lastReply, read, saidIn, stateOf, STATE_NAME, StopAllowing, turns, useKnown, working, type Acts, type AskItem, type ComposerProps, type Item, type Known, type Seen, type Shown, type ThreadState, type Tool, type Turn } from "./chat";
import { Dot, Page, Rename, rowKeys, type MenuItem } from "./widgets";
import { ago, plural } from "./format";
import { basename } from "./layout";
import { store, stored } from "./util";

type Confirm = { title: string; body: string; action: string; run: () => void };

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
  confirm: (c: Confirm) => void;
};

type Filter = "all" | Exclude<ThreadState, undefined>;
const FILTERS: [Filter, string][] = [
  ["all", "All chats"],
  ["needs", "Needs you"],
  ["working", "Working"],
  ["done", "Done"],
];

/** How much of the Captain's tool steps a chat shows (the window remembers it). */
type Detail = "all" | "normal" | "results";
const DETAILS: [Detail, string, string][] = [
  ["all", "All steps", "Every step open, with what it printed"],
  ["normal", "Folded", "Each turn's steps folded into one line"],
  ["results", "Results only", "Only the Captain's replies (a failed step still shows)"],
];

/** What a chat in the list can have done to it: renamed (in place), pinned or unpinned, deleted
 *  (asked first). */
type ThreadTools = { rename: (t: Listed) => void; pin: (t: Listed) => void; remove: (t: Listed) => void; menu: (e: React.MouseEvent | React.KeyboardEvent, t: Listed) => void };

export function Captain(p: Props) {
  const [known] = useKnown(p.report);
  const [filter, setFilter] = useState<Filter>("all");
  const [renaming, setRenaming] = useState<number | null>(null);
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
          requestAnimationFrame(() => document.querySelector<HTMLElement>(next ? `.cap-thread[data-thread="${next}"]` : ".cap-search input")?.focus());
          // Nothing of it waits on the user any more (Needs you).
          p.setLog({ t: "captainlog", thread: x.id, events: [], allowed: [] });
          p.loadThreads();
        }, p.report),
    });
  const tools: ThreadTools = {
    rename: (x) => setRenaming(x.id),
    pin: (x) => edit(x.id, { pinned: !x.pinned }),
    remove,
    menu: (e, x) =>
      p.menu(e, [
        { label: "Rename", run: () => setRenaming(x.id) },
        { label: x.pinned ? "Unpin" : "Pin to the top", run: () => edit(x.id, { pinned: !x.pinned }) },
        { label: "Delete chat…", danger: true, run: () => remove(x) },
      ]),
  };
  // Renamed or not, the keyboard goes back to its row.
  const renamed = (id: number, v: string | null) => {
    setRenaming(null);
    if (v?.trim()) edit(id, { title: v });
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.cap-thread[data-thread="${id}"]`)?.focus());
  };
  const newChat = () => (p.setThread(null), requestAnimationFrame(() => document.querySelector<HTMLElement>(".captain .composer textarea")?.focus()));
  const head = (
    <>
      <label className="cap-filter">
        Show
        <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
          {FILTERS.map(([f, name]) => (
            <option key={f} value={f}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <button className="btn cap-new" onClick={newChat} title="Start a new chat with the Captain">
        <Plus size={14} aria-hidden /> New chat
      </button>
    </>
  );
  return (
    <Page title="Captain" className="captain" actions={head}>
      <div className="cap-body">
        <ChatList threads={p.threads} current={p.thread} open={p.setThread} seen={p.seen} filter={filter} renaming={renaming} onRenamed={renamed} tools={tools} />
        <Chat key={p.thread ?? "new"} {...p} t={t} known={known} tools={tools} />
      </div>
    </Page>
  );
}

// ---- the list ----

type ListProps = { threads: Listed[]; current: number | null; open: (id: number) => void; seen: Seen; filter: Filter; renaming: number | null; onRenamed: (id: number, v: string | null) => void; tools: ThreadTools };

/** What the list says when it shows no chat. */
function noneText(any: boolean, q: string, filter: Filter) {
  if (!any) return "No chats yet. Your first message starts one.";
  if (q) return `No chat matches “${q}”.`;
  return { needs: "No chats need you now.", working: "No chats are working now.", done: "No chats are done now.", all: "" }[filter];
}

/** The chats: a search over them, the pinned ones, then the rest, the newest first. Arrows move
 *  through them, Enter opens one, F2 renames it, Delete deletes it (asked first), the menu key or a
 *  right-click has all of that. */
function ChatList({ threads, current, open, seen, filter, renaming, onRenamed, tools }: ListProps) {
  const [q, setQ] = useState("");
  const shown = threads.filter((t) => t.title.toLowerCase().includes(q.toLowerCase()) && (filter === "all" || stateOf(t, seen) === filter)).sort((a, b) => b.active - a.active);
  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const row = e.target as HTMLElement;
    const t = threads.find((x) => String(x.id) === row.dataset.thread);
    if (!t) return;
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>(".cap-thread")];
    if (e.key === "ArrowDown" || e.key === "ArrowUp") all[all.indexOf(row) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
    else if (e.key === "F2") tools.rename(t);
    else if (e.key === "Delete") tools.remove(t);
    else return;
    e.preventDefault();
  };
  // One stop for Tab in the list (the open chat, else the first); arrows move between them.
  const stop = shown.some((t) => t.id === current) ? current : shown[0]?.id;
  const row = (t: Listed) => <ThreadRow key={t.id} t={t} on={t.id === current} tab={t.id === stop} state={t.id === current ? undefined : stateOf(t, seen)} open={open} renaming={renaming === t.id} onRenamed={onRenamed} tools={tools} />;
  const pinned = shown.filter((t) => t.pinned);
  const recent = shown.filter((t) => !t.pinned);
  return (
    <nav className="cap-list" aria-label="Captain chats">
      <label className="cap-search">
        <Search size={13} aria-hidden />
        <input type="search" placeholder="Search chats" aria-label="Search chats" value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      <div className="cap-threads" onKeyDown={onKey}>
        {pinned.length > 0 && <h2 className="cap-group">Pinned</h2>}
        {pinned.map(row)}
        {pinned.length > 0 && recent.length > 0 && <h2 className="cap-group">Recent</h2>}
        {recent.map(row)}
        {!shown.length && <p className="cap-none">{noneText(threads.length > 0, q, filter)}</p>}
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
      {...rowKeys(() => open(t.id), (e) => tools.menu(e, t))}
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

type ChatProps = Props & { t?: Listed; known: Known | null; tools: ThreadTools };

function Chat(p: ChatProps) {
  const events = useMemo(() => (p.thread === null ? [] : (p.log[p.thread] ?? [])), [p.log, p.thread]);
  const items = useMemo(() => read(events), [events]);
  const ts = useMemo(() => turns(fold(items)), [items]);
  const busy = working(events);
  const [detail, setDetailState] = useState(() => stored("captain-detail", "normal") as Detail);
  const setDetail = (d: Detail) => (setDetailState(d), store("captain-detail", d));
  const [seed, setSeed] = useState<{ text: string }>();
  const send = (text: string) =>
    client.request({ t: "captainsend", thread: p.thread ?? undefined, text }).then((m) => {
      p.setThread(m.thread.id);
      p.loadThreads();
    }, p.report);
  const allowed = p.allowed[p.thread ?? -1] ?? [];
  const acts: Acts = {
    open: p.openUrl,
    approve: approve(p.report),
    revoke: (kind) => (allowed.includes(kind) ? () => void client.request({ t: "captainrevoke", thread: p.thread!, kind }).catch(p.report) : undefined),
  };
  const asking = items.filter((it): it is AskItem => it.kind === "ask" && it.allow === undefined && !it.gone).pop();
  const stop = () => void client.request({ t: "captainstop", thread: p.thread! }).catch(p.report);
  return (
    <section className="cap-chat chat" aria-label={p.t?.title ?? "New chat"}>
      {p.thread !== null && <ChatHead t={p.t} state={asking ? "needs" : busy ? "working" : undefined} detail={detail} setDetail={setDetail} tools={p.tools} />}
      {/* What the Captain asks, that it's working, or its last finished reply, read out as it changes
          (not every re-render of the log); a chat opened isn't announced. */}
      <p className="sr-only" aria-live="polite">
        {asking ? `The Captain asks: ${asking.what}?` : busy ? "The Captain is working" : lastReply(ts, busy)}
      </p>
      {p.thread === null ? <Start known={p.known} accounts={p.accounts} agents={p.agents} onSetUp={p.onSetUp} onExample={(text) => setSeed({ text })} /> : <Log ts={ts} busy={busy} acts={acts} detail={detail} onRetry={(text) => void send(text)} />}
      <div className="cap-dock">
        <Composer {...p} known={p.known} locked={p.t?.agent} busy={busy} onSend={(text) => void send(text)} onStop={stop} seed={seed} autoFocus />
      </div>
    </section>
  );
}

function ChatHead({ t, state, detail, setDetail, tools }: { t?: Listed; state: ThreadState; detail: Detail; setDetail: (d: Detail) => void; tools: ThreadTools }) {
  return (
    <header className="cap-chat-head">
      <h2 className="cap-chat-title" title={t?.title}>
        {t?.title ?? "Captain chat"}
      </h2>
      {state && (
        <span className={"cap-state " + state}>
          <span aria-hidden>
            <Dot state={state} />
          </span>
          {STATE_NAME[state]}
        </span>
      )}
      <span className="grow" />
      <div className="seg" role="group" aria-label="Tool steps">
        {DETAILS.map(([d, name, title]) => (
          <button key={d} className="seg-btn" aria-pressed={detail === d} title={title} onClick={() => setDetail(d)}>
            {name}
          </button>
        ))}
      </div>
      {t && (
        <span className="cap-chat-tools">
          <button className="icon-btn" aria-label={t.pinned ? "Unpin this chat" : "Pin this chat to the top"} title={t.pinned ? "Unpin" : "Pin to the top"} onClick={() => tools.pin(t)}>
            {t.pinned ? <PinOff size={14} aria-hidden /> : <Pin size={14} aria-hidden />}
          </button>
          <button className="icon-btn" aria-label="Rename this chat" title="Rename (F2 in the list)" onClick={() => tools.rename(t)}>
            <Pencil size={14} aria-hidden />
          </button>
          <button className="icon-btn danger" aria-label="Delete this chat" title="Delete…" onClick={() => tools.remove(t)}>
            <Trash2 size={14} aria-hidden />
          </button>
        </span>
      )}
    </header>
  );
}

/** A chat with nothing in it yet: what the Captain does, and a few things to ask it about the user's
 *  own recent projects (a click puts one in the box). */
function Start({ known, accounts, agents, onSetUp, onExample }: { known: Known | null; accounts: Account[]; agents: { id: string }[]; onSetUp: () => void; onExample: (text: string) => void }) {
  const names = [...(known?.projects ?? [])].sort((a, b) => b.updated - a.updated).slice(0, 3).map((pr) => basename(pr.path));
  const asks = [(n: string) => `What changed in ${n} this week?`, (n: string) => `Which branches in ${n} are waiting to be merged?`, (n: string) => `Look over the changes not committed yet in ${n}`];
  const examples = names.map((n, i) => asks[i](n));
  return (
    <div className="cap-start">
      <h2 className="cap-start-title">What should the crew work on?</h2>
      <p className="cap-start-line">The Captain runs kaptn for you: it looks into your projects, gets agents working in panes, and asks before anything risky.</p>
      {agents.length > 0 && !accounts.length && (
        <p className="cap-start-line">
          It needs an agent account first.{" "}
          <button className="btn" onClick={onSetUp}>
            Set up an account
          </button>
        </p>
      )}
      {examples.length > 0 && (
        <div className="cap-examples" role="group" aria-label="Try asking">
          {examples.map((x) => (
            <button key={x} className="cap-example" onClick={() => onExample(x)}>
              {x}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The messages, kept at the newest while it's scrolled there; scrolled up, a button goes back. */
function Log({ ts, busy, acts, detail, onRetry }: { ts: Turn[]; busy: boolean; acts: Acts; detail: Detail; onRetry: (text: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const [away, setAway] = useState(false);
  useLayoutEffect(() => {
    if (stuck.current) box.current?.scrollTo({ top: box.current.scrollHeight });
  });
  const onScroll = () => {
    const el = box.current!;
    stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    setAway(!stuck.current);
  };
  const latest = () => box.current?.scrollTo({ top: box.current.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  return (
    <div className="cap-log-wrap">
      <div className="cap-log" ref={box} onScroll={onScroll}>
        <div className="cap-col">
          {ts.map((turn, i) => (
            <TurnView key={i} turn={turn} acts={acts} detail={detail} done={!(busy && i === ts.length - 1)} latest={i === ts.length - (busy ? 2 : 1)} onRetry={onRetry} />
          ))}
          {busy && (
            <div className="typing" aria-hidden>
              <span />
              <span />
              <span />
            </div>
          )}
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

/** A box of the Captain's (what it said, its steps, its errors), or a line or card between them. */
type Part = { box: true; items: Shown[] } | { box: false; item: Shown };
const BOXED = (it: Shown) => it.kind === "say" || it.kind === "steps" || (it.kind === "note" && !!it.error);

function parts(items: Shown[]): Part[] {
  const out: Part[] = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (!BOXED(it)) out.push({ box: false, item: it });
    else if (last?.box) last.items.push(it);
    else out.push({ box: true, items: [it] });
  }
  return out;
}

/** A turn: your message (a square box on the right), then the Captain's part; its last box has Copy
 *  and Retry once the turn is over. */
function TurnView({ turn, acts, detail, done, latest, onRetry }: { turn: Turn; acts: Acts; detail: Detail; done: boolean; latest: boolean; onRetry: (text: string) => void }) {
  const ps = parts(turn.captain);
  const lastBox = ps.map((x) => x.box).lastIndexOf(true);
  const user = turn.user;
  const said = saidIn(turn);
  const tail = done && (said || user !== undefined) ? <ReplyActs latest={latest} text={said} retry={user !== undefined ? () => onRetry(user) : undefined} /> : null;
  return (
    <>
      {user !== undefined && <div className="msg-user">{user}</div>}
      {ps.map((part, i) => (
        <Fragment key={i}>{part.box ? <Reply items={part.items} acts={acts} detail={detail} tail={i === lastBox ? tail : null} /> : <Line item={part.item} acts={acts} />}</Fragment>
      ))}
    </>
  );
}

function ReplyActs({ latest, text, retry }: { latest: boolean; text: string; retry?: () => void }) {
  return (
    <div className={"msg-acts" + (latest ? " latest" : "")}>
      {text && <Copy text={text} what="reply" />}
      {retry && (
        <button className="msg-act" title="Send your message again" onClick={retry}>
          <RotateCcw size={13} aria-hidden /> Retry
        </button>
      )}
    </div>
  );
}

/** Steps the detail switch hides: all but failed ones, when it shows results only. */
const hidden = (it: Shown, detail: Detail) => detail === "results" && it.kind === "steps" && !it.steps.some((s) => s.error);

function Reply({ items, acts, detail, tail }: { items: Shown[]; acts: Acts; detail: Detail; tail: React.ReactNode }) {
  const shown = items.filter((it) => !hidden(it, detail));
  if (!shown.length && !tail) return null;
  return (
    <div className="msg-captain">
      {shown.map((it, i) => {
        if (it.kind === "say") return <Markdown key={i} text={it.text} open={acts.open} />;
        if (it.kind === "steps") return <Steps key={`${i}${detail}`} steps={it.steps} detail={detail} />;
        return (
          <div key={i} className="msg-error">
            <CircleAlert size={14} aria-hidden /> {(it as Extract<Item, { kind: "note" }>).text}
          </div>
        );
      })}
      {tail}
    </div>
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

/** A turn's tool steps: one line, each command and what it printed when opened (all of them open,
 *  as the detail switch says). One that failed opens them by itself and says why. */
function Steps({ steps, detail }: { steps: Tool[]; detail: Detail }) {
  const failed = steps.find((s) => s.error);
  return (
    <details className={"msg-steps" + (failed ? " failed" : "")} open={detail === "all" || !!failed}>
      <summary>
        <ChevronRight size={13} className="msg-steps-chev" aria-hidden />
        {failed ? (
          <>
            <CircleAlert size={13} aria-hidden /> Failed: {firstLine(failed.result) || failed.what}
          </>
        ) : steps.length === 1 ? (
          <>
            1 step: <code>{steps[0].what}</code>
          </>
        ) : (
          plural(steps.length, "step")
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
