// What Home and the Captain view share of the Captain's chats (captain.rs): a thread's events read
// as messages, tool steps and approval cards; the threads as listed, and which the user has seen; the
// message box, with its `@` mentions and the agent and model pickers.
import { useEffect, useRef, useState } from "react";
import { ArrowUp, Square } from "lucide-react";
import { client } from "./client";
import { basename } from "./layout";
import { agentName, type Panes } from "./names";
import { captainPick, type Agent, type CaptainEvent, type Groups, type KaptnSettings, type Listed, type ModelInfo, type MyIssue, type Project } from "./protocol";
import { shortPath } from "./format";
import { store, stored } from "./util";
import { Dot, STATE_LABEL } from "./widgets";

// ---- what a thread shows ----

/** A thread's events read as messages, tool steps, approval cards and notes. */
export type Item =
  /** `at`: when (unix ms; none in a log kept before kaptn stamped them). */
  | { kind: "user"; text: string; at?: number }
  | { kind: "say"; text: string; at?: number }
  | { kind: "note"; text: string; error?: boolean }
  /** `denied`: the user didn't allow it (an answer, not a failure). */
  | { kind: "tool"; id: string; what: string; result?: string; error?: boolean; denied?: boolean }
  /** `of`: the kind of request (what "Allow for this chat" allows). `note`: not allowed, what the user
   *  wanted instead (a plan's Edit). */
  | { kind: "ask"; id: number; what: string; of: string; allow?: boolean; always?: boolean; gone?: boolean; note?: string }
  /** One that passed without asking, its kind allowed for the chat. */
  | { kind: "allowed"; what: string; of: string }
  /** kaptn's news of a pane or flow run the Captain started: it starts a turn, as a message does. */
  | { kind: "news"; text: string }
  /** an agent the Captain started (its pane, by name) */
  | { kind: "helper"; pane: number; name: string };
export type Tool = Extract<Item, { kind: "tool" }>;
export type AskItem = Extract<Item, { kind: "ask" }>;
export type HelperItem = Extract<Item, { kind: "helper" }>;

/** A tool step in a line: a command as it was run, anything else as its name. */
const toolLine = (name: string, input: Record<string, unknown>) => (typeof input?.command === "string" ? input.command : `${name} ${Object.values(input ?? {}).filter((v) => typeof v === "string").join(" ")}`.trim());

type Block = { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; is_error?: boolean; denied?: boolean };

const resultText = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x as Block).text ?? "").join("\n") : "");
const blocksOf = (e: CaptainEvent) => ((e.message as { content?: Block[] } | undefined)?.content ?? []) as Block[];

/** Why a turn ended early, in plain words: the agent's own reason when it gave one. */
const STOPPED: Record<string, string> = {
  error_max_turns: "The Captain reached its turn limit. Send a message to continue.",
  error_max_budget_usd: "The Captain reached its spending limit for this turn.",
  error_during_execution: "The Captain hit an error and stopped. Send a message to try again.",
};
const stopped = (e: CaptainEvent) => STOPPED[String(e.subtype)] ?? (typeof e.result === "string" && e.result.trim() ? `The Captain stopped: ${e.result.trim()}` : "The Captain stopped. Send a message to try again.");

/** How each kind of event changes the items. */
const READ: Record<string, (items: Item[], e: CaptainEvent) => void> = {
  kaptn_user: (items, e) => items.push({ kind: "user", text: String(e.text), at: e.at as number | undefined }),
  assistant: (items, e) => {
    for (const b of blocksOf(e)) {
      if (b.type === "text" && b.text?.trim()) items.push({ kind: "say", text: b.text, at: e.at as number | undefined });
      if (b.type === "tool_use") items.push({ kind: "tool", id: b.id!, what: toolLine(b.name!, b.input!) });
    }
  },
  // Tool results come back as the "user"'s.
  user: (items, e) => {
    for (const b of blocksOf(e).filter((b) => b.type === "tool_result")) {
      // The newest step of that id (ids are the agent's own, unique in practice): from the end, where
      // it nearly always is, without copying the chat's items for each result.
      let t: Tool | undefined;
      for (let i = items.length - 1; i >= 0 && !t; i--) {
        const it = items[i];
        if (it.kind === "tool" && it.id === b.tool_use_id) t = it;
      }
      if (t) Object.assign(t, { result: resultText(b.content), error: !!b.is_error && !b.denied, denied: !!b.denied });
    }
  },
  result: (items, e) => void (e.subtype !== "success" && items.push({ kind: "note", error: true, text: stopped(e) })),
  kaptn_approval: (items, e) => items.push({ kind: "ask", id: Number(e.id), what: String(e.what), of: String(e.kind ?? "") }),
  kaptn_decided: (items, e) => {
    const a = items.find((i): i is AskItem => i.kind === "ask" && i.id === e.id);
    if (a && a.allow === undefined && !a.gone) Object.assign(a, e.gone ? { gone: true } : { allow: !!e.allow, always: !!e.always, note: (e.note as string | null) ?? undefined });
  },
  kaptn_allowed: (items, e) => items.push({ kind: "allowed", what: String(e.what), of: String(e.kind) }),
  kaptn_news: (items, e) => items.push({ kind: "news", text: String(e.text) }),
  kaptn_helper: (items, e) => items.push({ kind: "helper", pane: Number(e.pane), name: String(e.name ?? "") }),
  kaptn_exit: (items, e) => void (!e.ok && items.push({ kind: "note", error: true, text: `The Captain ended with an error.${e.error ? ` ${String(e.error)}` : ""}` })),
  kaptn_stopped: (items) => items.push({ kind: "note", text: "Stopped." }),
};

export function read(events: CaptainEvent[]) {
  const items: Item[] = [];
  events.forEach((e) => READ[e.type]?.(items, e));
  return items;
}

/** The chat's requests that wait for the user; the newest of them. */
export const pendingAsks = (items: Item[]) => items.filter((it): it is AskItem => it.kind === "ask" && it.allow === undefined && !it.gone);
export const pendingAsk = (items: Item[]) => pendingAsks(items).pop();

/** Items as shown: a turn's tool steps folded into one group. */
export type Shown = Item | { kind: "steps"; steps: Tool[] };
export function fold(items: Item[]): Shown[] {
  const out: Shown[] = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (it.kind !== "tool") out.push(it);
    else if (last?.kind === "steps") last.steps.push(it);
    else out.push({ kind: "steps", steps: [it] });
  }
  return out;
}

/** A turn: your message (and when) and what the Captain did after it (the first turn may have no
 *  message). */
export type Turn = { user?: string; at?: number; captain: Shown[] };
export function turns(shown: Shown[]): Turn[] {
  const out: Turn[] = [];
  for (const it of shown) {
    if (it.kind === "user" || it.kind === "news" || !out.length) out.push(it.kind === "user" ? { user: it.text, at: it.at, captain: [] } : { captain: [] });
    if (it.kind !== "user") out[out.length - 1].captain.push(it);
  }
  return out;
}

export const firstLine = (s = "") => s.trim().split("\n")[0];

/** What the Captain said in a turn, in its words. */
export const saidIn = (t: Turn) => t.captain.flatMap((it) => (it.kind === "say" ? [it.text] : [])).join("\n\n");

/** The first line of the Captain's last finished reply, as plain words (no Markdown marks). */
export function lastReply(ts: Turn[], busy: boolean) {
  const done = busy ? ts.slice(0, -1) : ts;
  const said = done.map(saidIn).filter(Boolean);
  return firstLine(said[said.length - 1])
    .replace(/^(#+|>|[-*+]|\d+[.)])\s+/, "")
    .replace(/\*\*|__|~~|`/g, "");
}

// ---- the threads ----

/** When the user last looked at each thread (unix ms; "*": anything older counts as seen). The
 *  window's own, kept across restarts. */
export type Seen = Record<string, number>;
const readSeen = (): Seen => {
  try {
    return JSON.parse(stored("captain-seen", ""));
  } catch {
    return { "*": Date.now() };
  }
};

export function useSeen() {
  const [seen, setSeen] = useState(readSeen);
  const mark = (id: number, at: number) =>
    setSeen((s) => {
      if ((s[id] ?? 0) >= at) return s;
      const next = { ...s, [id]: at };
      store("captain-seen", JSON.stringify(next));
      return next;
    });
  return [seen, mark] as const;
}

export type ThreadState = "working" | "needs" | "done" | undefined;
/** A thread as its mark shows it: asking the user, working (itself, or agents it started:
 *  `helping`), or done since the user last looked. */
export const stateOf = (t: Listed, seen: Seen, helping = false): ThreadState => (t.asks.length ? "needs" : t.working || helping ? "working" : t.active > (seen[t.id] ?? seen["*"] ?? 0) ? "done" : undefined);

/** Whether agents chat `id` started are at work. */
export const helping = (panes: Panes, id: number) => Object.values(panes).some((x) => x.thread === id && x.state === "working");

/** A chat's state as its header says it: its mark and name. */
export function StateChip({ state }: { state: ThreadState }) {
  if (!state) return null;
  return (
    <span className={"cap-state " + state}>
      <span aria-hidden>
        <Dot state={state} />
      </span>
      {STATE_LABEL[state]}
    </span>
  );
}

/** What a chat's views do with it (the open one, `thread`; none: a new one) and how it is now (as
 *  listed, `t`): send to it (`sent`: once it went, with its thread), stop its turn. */
export function chatActions(thread: number | null, t: Listed | undefined, panes: Panes, report: (e: Error) => void, sent: (id: number) => void) {
  const busy = !!t?.working;
  return {
    busy,
    // working: on a turn, or agents it started are (the box stays free to write in meanwhile)
    state: (t?.asks.length ? "needs" : busy || (thread !== null && helping(panes, thread)) ? "working" : undefined) as ThreadState,
    send: (text: string) => void client.request({ t: "captainsend", thread: thread ?? undefined, text }).then((m) => sent(m.thread.id), report),
    stop: () => void client.request({ t: "captainstop", thread: thread! }).catch(report),
  };
}

// ---- the projects ----

export type Known = { projects: Project[]; groups: Groups };

/** The projects and groups, read once (`setKnown`: as a change saved them); `failed`: they couldn't
 *  be, `load` tries again. */
export function useKnown(report: (e: Error) => void) {
  const [known, setKnown] = useState<Known | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    client.request({ t: "projects" }).then(setKnown, (e) => (setFailed(true), report(e)));
  };
  useEffect(load, []);
  return [known, setKnown, failed, load] as const;
}

// ---- the message box ----

/** What `@` mentions: a group, a project (by its folder's name), a pane, or an issue assigned to you
 *  (`kaptn#12`: its workspace folder's name and number). `token` is what's typed in, which the daemon
 *  reads back as what it stands for (captain.rs `mentions`). */
type Mention = { token: string; label: string; hint: string };

/** The `@` mention being typed before the caret: where its `@` is, and what follows it so far. */
function typing(text: string, caret: number) {
  const m = /(?:^|\s)@([^@\n]{0,40})$/.exec(text.slice(0, caret));
  return m ? { at: caret - m[1].length - 1, q: m[1].toLowerCase() } : null;
}

type MentionSource = { panes: Panes; agents: Agent[]; known: Known | null };

/** The list `@` opens in the message box, filtered as you type: arrows move, Enter or Tab picks,
 *  Escape closes it. */
function useMentions({ panes, agents, known }: MentionSource, text: string, setText: (t: string) => void, box: React.RefObject<HTMLTextAreaElement | null>) {
  const [caret, setCaret] = useState(0);
  const [sel, setSel] = useState(0);
  /** Where the `@` was whose list Escape closed. */
  const [closed, setClosed] = useState(-1);
  const t = typing(text, caret);
  const issues = useMyIssues(!!t && __KAPTN_DEV__);
  const all: Mention[] = [
    ...(known?.groups.groups ?? []).map((g) => ({ token: g.name, label: g.name, hint: "group" })),
    ...(known?.projects ?? []).map((pr) => ({ token: basename(pr.path), label: basename(pr.path), hint: shortPath(pr.path) })),
    ...Object.entries(panes).map(([id, x]) => ({ token: `pane ${id}`, label: `pane ${id} · ${x.agent ? agentName(agents, x.agent) : "shell"} · ${x.title}`, hint: "" })),
    ...issues.filter((i) => i.folder).map((i) => ({ token: `${basename(i.folder!)}#${i.number}`, label: `#${i.number} ${i.title}`, hint: i.repo })),
  ];
  const list = t && t.at !== closed ? all.filter((m) => [m.label, m.token].some((x) => x.toLowerCase().includes(t.q))).slice(0, 8) : [];
  const at = Math.min(sel, list.length - 1);
  const pick = (m: Mention) => {
    const before = `${text.slice(0, t!.at)}@${m.token} `;
    // Closed for this @: what was picked still matches it, and Enter must send, not pick again.
    setClosed(t!.at);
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

/** The issues assigned to you, read once, the first time `wanted` (the `@` list opened): they ask
 *  every tracker account's server. */
function useMyIssues(wanted: boolean) {
  const [issues, setIssues] = useState<MyIssue[] | null>(null);
  useEffect(() => {
    if (!wanted || issues) return;
    setIssues([]);
    client.request({ t: "myissues" }).then((m) => setIssues(m.issues), () => setIssues(null)); // the next `@` tries again
  }, [wanted]);
  return issues ?? [];
}

export type ComposerProps = MentionSource & {
  settings: KaptnSettings | null;
  report: (e: Error) => void;
  /** The agent a chat keeps (none: a new chat's, picked here). */
  locked?: string;
  /** The Captain is on a turn: Stop (or Escape) stops it; a message sent meanwhile goes next. */
  busy: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  autoFocus?: boolean;
  /** Text put in the box from elsewhere (an example clicked), a new object each time. */
  seed?: { text: string };
  /** The chat whose draft this is (null: a new chat's): what's typed and not sent is kept for it,
   *  through another view shown and kaptn restarted. Callers key the box by it, so each chat's
   *  draft comes back with it. */
  draft: number | null;
};

/** Where a chat's unsent text is kept (this window's storage: a convenience, not the user's data). */
const draftKey = (thread: number | null) => `captain-draft:${thread ?? "new"}`;

/** The message box: what's typed, the agent and its model, send and stop. Enter sends, Shift+Enter
 *  starts a new line, Escape stops the Captain's turn. */
export function Composer({ agents, settings, report, panes, known, locked, busy, onSend, onStop, autoFocus, seed, draft }: ComposerProps) {
  const [text, setText] = useState(() => stored(draftKey(draft), ""));
  useEffect(() => store(draftKey(draft), text), [draft, text]);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!seed) return;
    setText(seed.text);
    box.current?.focus();
  }, [seed]);
  const mention = useMentions({ panes, agents, known }, text, setText, box);
  const listed = mention.list.length > 0;
  const send = () => {
    if (!text.trim()) return;
    onSend(text.trim());
    setText("");
  };
  // Escape stops the turn only pressed twice (a stray one mustn't): the first says so for a moment.
  const [escaped, setEscaped] = useState(false);
  useEffect(() => {
    if (!escaped) return;
    const t = setTimeout(() => setEscaped(false), 2000);
    return () => clearTimeout(t);
  }, [escaped]);
  const onKey = (e: React.KeyboardEvent) => {
    if (mention.onKey(e)) return;
    if (e.key === "Escape" && busy) return (e.preventDefault(), escaped ? (setEscaped(false), onStop()) : setEscaped(true));
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    send();
  };
  return (
    <div className="composer">
      {listed && (
        <div className="mentions" id="mentions" role="listbox" aria-label="Mention">
          {mention.list.map((m, i) => (
            <div key={`${m.hint}${m.token}`} id={`mention-${i}`} role="option" aria-selected={i === mention.at} className={"mention" + (i === mention.at ? " sel" : "")} onMouseDown={(e) => (e.preventDefault(), mention.pick(m))}>
              <span className="mention-label" title={m.label}>
                {m.label}
              </span>
              <span className="mention-hint">{m.hint}</span>
            </div>
          ))}
        </div>
      )}
      <textarea
        ref={box}
        aria-label="Message the Captain"
        placeholder="Message the Captain. @ mentions a project or a pane."
        value={text}
        rows={2}
        autoFocus={autoFocus}
        aria-autocomplete="list"
        aria-controls={listed ? "mentions" : undefined}
        aria-activedescendant={listed ? `mention-${mention.at}` : undefined}
        onChange={(e) => (setText(e.target.value), mention.moved(e))}
        onSelect={mention.moved}
        onKeyDown={onKey}
      />
      <div className="composer-bar">
        <Picks agents={agents} settings={settings} report={report} locked={locked} />
        {/* together at the end, on a line of their own when the box is narrow */}
        <span className="composer-acts">
          <span className="composer-hint" aria-live="polite">
            {busy && escaped ? "Press Esc again to stop" : ""}
          </span>
          {busy && (
            <button className="composer-stop" aria-label="Stop" title="Stop the Captain's turn (Esc twice)" onClick={onStop}>
              <Square size={13} aria-hidden />
            </button>
          )}
          <button className="composer-go" aria-label="Send" title={busy ? "Send (Enter). It goes once the Captain finishes this turn." : "Send (Enter)"} disabled={!text.trim()} onClick={send}>
            <ArrowUp size={16} aria-hidden />
          </button>
        </span>
      </div>
    </div>
  );
}

/** The Captain's agent (for a new chat: one keeps its agent, `locked`) and its model. */
function Picks({ agents, settings, report, locked }: Pick<ComposerProps, "agents" | "settings" | "report" | "locked">) {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const agent = locked ?? settings?.captain_agent ?? "";
  useEffect(() => {
    setModels([]);
    if (agent) client.request({ t: "models", agent }).then((m) => setModels(m.models), () => {});
  }, [agent]);
  const set = (key: string, value: unknown) => client.request({ t: "setsetting", key, value }).catch(report);
  const pick = captainPick(settings, agent);
  const model = pick.model;
  return (
    <>
      {/* a chat keeps the agent it started with: said, not a field that does nothing */}
      {locked ? (
        <span className="composer-pick">
          Agent <span className="composer-agent">{agentName(agents, locked)}</span>
          <span className="composer-kept">kept for this chat</span>
        </span>
      ) : (
        <label className="composer-pick">
          Agent
          <select value={agent} title="Which agent is the Captain" onChange={(e) => void set("captain_agent", e.target.value)}>
            {agents
              .filter((a) => a.captain)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </select>
        </label>
      )}
      <label className="composer-pick">
        Model
        <select value={model} onChange={(e) => void set("captain", { ...settings?.captain, [agent]: { ...pick, model: e.target.value } })} title="The Captain's model. A change applies from the next message.">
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

// ---- approvals ----

/** What a chat's parts can do: open a link, answer an approval (`note`: not allowed, what to do
 *  instead), stop allowing a kind of request (undefined: it isn't allowed now), go to a pane (an
 *  agent it started). */
export type Acts = { open: (url: string) => void; approve: (id: number, allow: boolean, always?: boolean, note?: string) => void; revoke: (kind: string) => (() => void) | undefined; goPane?: (id: number) => void };

export const approve = (report: (e: Error) => void) => (id: number, allow: boolean, always?: boolean, note?: string) => void client.request({ t: "approve", id, allow, always, note }).catch(report);

/** "Stop allowing", while the kind is allowed for the chat. */
export function StopAllowing({ of, acts }: { of: string; acts: Acts }) {
  const stop = acts.revoke(of);
  return stop ? (
    <button className="link stop-allowing" onClick={stop} title={`Ask again before the Captain does this (${of})`}>
      Stop allowing
    </button>
  ) : null;
}

/** The kind of a plan the Captain shows before it starts agents (`kaptn plan`): its steps, a line each. */
const PLAN = "start agents on a plan";

const answered = (item: AskItem) =>
  item.gone ? "No longer waiting" : item.allow === undefined ? null : item.always ? "Allowed for this chat" : item.allow ? "Allowed" : item.note ? `Changed: ${item.note}` : "Denied";

/** What the Captain waits for the user to allow, and the answer once given: the only box with a
 *  strong edge, while it waits. A plan's Edit opens a field in its place for what to change. */
export function Ask({ item, acts }: { item: AskItem; acts: Acts }) {
  const answer = answered(item);
  const plan = item.of === PLAN;
  // "back": the field closed unsent, the keyboard back on Edit
  const [edit, setEdit] = useState<"no" | "open" | "back">("no");
  return (
    <div className={"cap-ask" + (answer ? " answered" : "") + (plan ? " plan" : "")} role="group" aria-label={plan ? "The Captain's plan" : "The Captain asks"}>
      {plan ? (
        <span className="cap-ask-what">
          <span className="cap-ask-label">Plan</span>
          {item.what}
        </span>
      ) : (
        <span className="cap-ask-what">{item.what}?</span>
      )}
      {answer ? (
        <span className="muted">
          {answer}
          {item.always && <StopAllowing of={item.of} acts={acts} />}
        </span>
      ) : edit === "open" ? (
        <PlanNote send={(note) => acts.approve(item.id, false, false, note)} onCancel={() => setEdit("back")} />
      ) : (
        <span className="cap-ask-btns">
          <button className="btn primary" onClick={() => acts.approve(item.id, true)}>
            Allow
          </button>
          {item.of && (
            <button className="btn" onClick={() => acts.approve(item.id, true, true)} title={`Let the Captain ${item.of} without asking, for the rest of this chat`}>
              Allow for this chat
            </button>
          )}
          {plan && (
            <button className="btn" autoFocus={edit === "back"} onClick={() => setEdit("open")}>
              Edit
            </button>
          )}
          <button className="btn" onClick={() => acts.approve(item.id, false)}>
            Deny
          </button>
        </span>
      )}
    </div>
  );
}

/** What the user wants changed in a plan: sent back once (the Captain revises it and asks again),
 *  then the keyboard goes back to the message box. */
function PlanNote({ send, onCancel }: { send: (note: string) => void; onCancel: () => void }) {
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  const go = (from: HTMLElement) => {
    if (!note.trim() || sent) return;
    setSent(true);
    send(note.trim());
    from.closest(".page")?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
  };
  return (
    <>
      <textarea
        className="cap-ask-note"
        aria-label="What to change"
        placeholder="What should the Captain do differently?"
        autoFocus
        disabled={sent}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => (e.key === "Enter" && !e.shiftKey ? (e.preventDefault(), go(e.currentTarget)) : e.key === "Escape" && (e.stopPropagation(), onCancel()))}
      />
      <span className="cap-ask-btns">
        <button className="btn primary" disabled={!note.trim() || sent} onClick={(e) => go(e.currentTarget)}>
          Send changes
        </button>
        <button className="btn" onClick={onCancel}>
          Cancel
        </button>
      </span>
    </>
  );
}
