// Home: the Captain to talk to (an agent that runs kaptn for you, captain.rs), what needs you, and
// your recent projects. It fills the window's right side, as the flow factory does.
import { useEffect, useRef, useState } from "react";
import { ArrowUp, FolderOpen, Square } from "lucide-react";
import { client } from "./client";
import { basename } from "./layout";
import { Markdown } from "./md";
import { agentName, type Panes } from "./names";
import type { Agent, CaptainEvent, Groups, Project, RunInfo, Thread } from "./protocol";
import type { MenuItem } from "./widgets";
import { Dot } from "./widgets";

type Props = {
  panes: Panes;
  name: (id: number) => string;
  runs: Record<string, RunInfo>;
  agents: Agent[];
  /** Each Captain thread's events this window has (`setLog`: a thread's, read back in full). */
  log: Record<number, CaptainEvent[]>;
  setLog: (thread: number, events: CaptainEvent[]) => void;
  onProject: (path: string) => void;
  onPane: (id: number) => void;
  onRuns: () => void;
  menu: (e: React.MouseEvent, items: MenuItem[]) => void;
  report: (e: Error) => void;
};

export function Home(p: Props) {
  return (
    <div className="home">
      <div className="home-col">
        <Captain {...p} />
        <NeedsYou {...p} />
        <Recent {...p} />
      </div>
    </div>
  );
}

// ---- the Captain ----

/** What a thread shows: its events read as messages, tool steps and approval cards. */
type Item =
  | { kind: "user" | "say" | "note"; text: string }
  | { kind: "tool"; id: string; what: string; result?: string; error?: boolean }
  | { kind: "ask"; id: number; what: string; allow?: boolean };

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
      const t = items.find((i): i is Extract<Item, { kind: "tool" }> => i.kind === "tool" && i.id === b.tool_use_id);
      if (t) Object.assign(t, { result: resultText(b.content), error: !!b.is_error });
    }
  },
  result: (items, e) => void (e.subtype !== "success" && items.push({ kind: "note", text: `It stopped: ${String(e.result ?? e.subtype)}` })),
  kaptn_approval: (items, e) => items.push({ kind: "ask", id: Number(e.id), what: String(e.what) }),
  kaptn_decided: (items, e) => {
    const a = items.find((i): i is Extract<Item, { kind: "ask" }> => i.kind === "ask" && i.id === e.id);
    if (a) a.allow = !!e.allow;
  },
  kaptn_exit: (items, e) => void (!e.ok && items.push({ kind: "note", text: `The Captain ended with an error${e.error ? `: ${String(e.error)}` : "."}` })),
  kaptn_stopped: (items) => items.push({ kind: "note", text: "Stopped." }),
};
const read = (items: Item[], e: CaptainEvent) => READ[e.type]?.(items, e);

/** Whether the Captain is working on the thread's last message. */
const working = (events: CaptainEvent[]) => {
  const last = events.map((e) => e.type).lastIndexOf("kaptn_user");
  return last >= 0 && !events.slice(last).some((e) => ["result", "kaptn_exit", "kaptn_stopped"].includes(e.type));
};

function Captain({ log, setLog, agents, report }: Props) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [thread, setThread] = useState<number | null>(null);
  const [text, setText] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const loadThreads = () => client.request({ t: "captainthreads" }).then((m) => setThreads(m.threads), report);
  useEffect(() => void loadThreads(), []);
  const pick = (id: number | null) => {
    setThread(id);
    if (id !== null) client.request({ t: "captainthread", id }).then((m) => setLog(id, m.events), report);
  };
  const events = thread !== null ? (log[thread] ?? []) : [];
  const items: Item[] = [];
  events.forEach((e) => read(items, e));
  const busy = working(events);
  // In braces: scrollTo returns a promise in newer Chromium, and an effect may return only a cleanup.
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [events.length]);

  const send = () => {
    const t = text.trim();
    if (!t) return;
    setText("");
    client.request({ t: "captainsend", thread: thread ?? undefined, text: t }).then((m) => {
      if (thread === null) setThread(m.thread.id);
      void loadThreads();
    }, report);
  };
  const open = (url: string) => void client.request({ t: "openlink", id: 0, target: url }).catch(report);
  const approve = (id: number, allow: boolean) => void client.request({ t: "approve", id, allow }).catch(report);
  const who = threads.find((t) => t.id === thread);

  return (
    <section className="captain" aria-label="Captain">
      <div className="captain-head">
        <h2 className="home-title">Captain</h2>
        <select aria-label="Conversation" value={thread ?? ""} onChange={(e) => pick(e.target.value ? Number(e.target.value) : null)}>
          <option value="">New conversation</option>
          {threads.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </select>
      </div>
      {items.length > 0 && (
        <div className="captain-log" ref={list} aria-live="polite">
          {items.map((it, i) => (
            <CaptainItem key={i} item={it} open={open} approve={approve} />
          ))}
          {busy && <div className="captain-busy">Working…</div>}
        </div>
      )}
      <div className="captain-box">
        <textarea
          aria-label="Message the Captain"
          placeholder="Ask the Captain: “check the latest issues in the in2ai projects and see what needs doing”"
          value={text}
          rows={3}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey) return;
            e.preventDefault();
            send();
          }}
        />
        <div className="captain-foot">
          <span className="muted">{who ? `${agentName(agents, who.agent)} · Enter sends, Shift+Enter for a new line` : "Enter sends, Shift+Enter for a new line"}</span>
          {busy && thread !== null ? (
            <button className="btn" onClick={() => void client.request({ t: "captainstop", thread }).catch(report)}>
              <Square size={12} aria-hidden /> Stop
            </button>
          ) : (
            <button className="btn primary" aria-label="Send" disabled={!text.trim()} onClick={send}>
              <ArrowUp size={14} aria-hidden />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function CaptainItem({ item, open, approve }: { item: Item; open: (url: string) => void; approve: (id: number, allow: boolean) => void }) {
  switch (item.kind) {
    case "user":
      return <div className="cap-user">{item.text}</div>;
    case "say":
      return <Markdown text={item.text} open={open} />;
    case "note":
      return <div className="cap-note">{item.text}</div>;
    case "tool":
      return (
        <details className={"cap-tool" + (item.error ? " failed" : "")}>
          <summary>
            <code>{item.what}</code>
          </summary>
          {item.result !== undefined && <pre>{item.result || "(nothing)"}</pre>}
        </details>
      );
    case "ask":
      return (
        <div className="cap-ask" role="group" aria-label="The Captain asks">
          <span>{item.what}?</span>
          {item.allow === undefined ? (
            <span className="cap-ask-btns">
              <button className="btn" onClick={() => approve(item.id, false)}>
                Deny
              </button>
              <button className="btn primary" onClick={() => approve(item.id, true)}>
                Allow
              </button>
            </span>
          ) : (
            <span className="muted">{item.allow ? "Allowed" : "Denied"}</span>
          )}
        </div>
      );
  }
}

// ---- needs you ----

function NeedsYou({ panes, name, runs, onPane, onRuns }: Props) {
  const rows: { key: string; state: string; text: string; go: () => void }[] = [];
  for (const [id, p] of Object.entries(panes)) {
    const go = () => onPane(+id);
    if (p.state === "needs") rows.push({ key: `n${id}`, state: "needs", text: `${name(+id)} needs you`, go });
    if (p.switch_to || p.resume_at) rows.push({ key: `l${id}`, state: "needs", text: `${name(+id)} is out of usage`, go });
  }
  for (const r of Object.values(runs)) {
    if (!r.ended && r.nodes.some((n) => n.state === "needs")) rows.push({ key: `r${r.id}`, state: "needs", text: `Flow ${r.flow} waits for you`, go: onRuns });
  }
  if (!rows.length) return null;
  return (
    <section aria-label="Needs you">
      <h2 className="home-title">Needs you</h2>
      <div className="needs">
        {rows.map((r) => (
          <button key={r.key} className="needs-row" onClick={r.go}>
            <Dot state={r.state} /> {r.text}
          </button>
        ))}
      </div>
    </section>
  );
}

// ---- recent ----

const HOME = /^[A-Za-z]:\\Users\\[^\\]+|^\/(Users|home)\/[^/]+/;
const short = (path: string) => path.replace(HOME, "~");
function ago(ms: number) {
  if (!ms) return "";
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}

function Recent({ agents, onProject, menu, report, panes }: Props) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [groups, setGroups] = useState<Groups>({ groups: [], hidden: [] });
  const [group, setGroup] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const take = (m: { projects: Project[]; groups: Groups }) => (setProjects(m.projects), setGroups(m.groups));
  // Again as panes come and go (what's open, what needs you).
  const count = Object.keys(panes).length;
  useEffect(() => void client.request({ t: "projects" }).then(take, report), [count]);
  const save = (g: Groups) => client.request({ t: "projectssave", groups: g }).then(take, report);
  const inGroup = (name: string, path: string, add: boolean) =>
    save({ ...groups, groups: groups.groups.map((g) => (g.name !== name ? g : { ...g, folders: add ? [...g.folders, path] : g.folders.filter((f) => f !== path) })) });
  const cardMenu = (e: React.MouseEvent, pr: Project) =>
    menu(e, [
      { label: "Open", run: () => onProject(pr.path) },
      { label: "Open in File Explorer", run: () => void client.request({ t: "openfolder", path: pr.path }).catch(report) },
      ...groups.groups.map((g) => (pr.groups.includes(g.name) ? { label: `Remove from ${g.name}`, run: () => void inGroup(g.name, pr.path, false) } : { label: `Add to ${g.name}`, run: () => void inGroup(g.name, pr.path, true) })),
      { label: "Hide", danger: true, run: () => void save({ ...groups, hidden: [...groups.hidden, pr.path] }) },
    ]);
  const shown = (projects ?? []).filter((pr) => !group || pr.groups.includes(group));

  return (
    <section aria-label="Recent">
      <div className="recent-head">
        <h2 className="home-title">Recent</h2>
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
            <button className="chip" onClick={() => setNaming(true)} title="A group of projects: add projects to it from their right-click menu">
              + Group
            </button>
          )}
        </div>
      </div>
      {projects && !shown.length && <p className="muted">{group ? `No projects in ${group} yet: add them from a project's right-click menu.` : "No projects yet: the folders you work in show here."}</p>}
      <div className="recent">
        {shown.map((pr) => (
          <button key={pr.path} className="project" data-path={pr.path} onClick={() => onProject(pr.path)} onContextMenu={(e) => (e.preventDefault(), cardMenu(e, pr))} title={pr.path}>
            <span className="project-name">
              <FolderOpen size={14} aria-hidden /> {basename(pr.path)}
              {pr.needs > 0 && <Dot state="needs" />}
            </span>
            <span className="project-path">{short(pr.path)}</span>
            <span className="project-meta">
              {[ago(pr.updated), pr.branch, pr.panes ? `${pr.panes} open` : "", pr.agents.map((a) => agentName(agents, a)).join(", ")].filter(Boolean).join(" · ")}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
