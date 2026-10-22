//! The Captain (Home): one of the user's agents, run headless in its own folder (`<state>/captain/`),
//! that runs kaptn for them through the `kaptn` command (skill/CAPTAIN.md). A conversation is a
//! thread. While one is going, its agent process takes the user's messages on stdin (Claude), or a
//! process of it runs each message (Codex, opencode), and prints its events as JSON lines; those, as
//! Claude's (`claude_like`), go to every window and into `<thread>.jsonl` (kaptn's own copy: the
//! chat reads back as it was). What it asks kaptn that destroys or publishes waits for the user to
//! allow it (`asks`): a card in the chat, whichever agent it is.
// ponytail: a policy, not a sandbox (as for panes, engine.rs `may_drive`): its tools are only `kaptn`,
// reading and the web, and reading daemon.json is denied to Claude (Codex and opencode can't deny a
// read), but a determined agent could get round that.
use crate::engine::{Answer, Caller, St};
use std::sync::atomic::{AtomicI64, Ordering};
use crate::protocol::{Msg, PaneState, Req};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A conversation with the Captain.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Thread {
    /// When it began (unix ms).
    pub id: u64,
    /// Its first message, shortened.
    pub title: String,
    pub agent: String,
    pub account: Option<String>,
    /// The agent's own conversation, once it said (what it resumes).
    pub session: Option<String>,
    /// The model it runs on now (settings `captain_model` when it last started; none: the agent's own).
    #[serde(default)]
    pub model: Option<String>,
    pub updated: i64,
}

/// A thread's agent while it runs.
struct Running {
    /// Its process: one that takes message after message (Claude) runs until it ends or idles out;
    /// one that takes a message a run (Codex, opencode) is a new one each turn, there only during it.
    /// Shared with the thread reading its events, which reaps it if it ends by itself.
    child: Slot,
    /// Where its messages go (none: a process a turn). Shared, so a message is written without
    /// holding `running` (the agent may be slow to read).
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    /// Signs its `kaptn` requests (as a pane's token does).
    token: String,
    /// Working on a message (from the message to its result).
    busy: bool,
    last: Instant,
}

type Slot = Arc<Mutex<Option<Child>>>;

#[derive(Default)]
pub struct Captain {
    /// One change to `threads.json` at a time.
    changing: Mutex<()>,
    running: Mutex<HashMap<u64, Running>>,
    /// Requests waiting for the user: id → (thread, its kind, the answer's way back).
    approvals: Mutex<HashMap<u64, Waiting>>,
    /// What each thread started → (that thread, the last news of it).
    // ponytail: kept while the daemon runs (a few entries per thread); a restart forgets them.
    started: Mutex<HashMap<Started, (u64, String)>>,
    inbox: Mutex<Inbox>,
    allowed: Mutex<Allowed>,
}

type Waiting = (u64, &'static str, tokio::sync::oneshot::Sender<bool>);

/// A pane or flow run a thread's Captain started: it hears when that's done or needs the user.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
enum Started {
    Pane(u32),
    Run(String),
}

/// News for the threads: the latest of each thing a thread started, held while it works on a turn;
/// and what a thread whose agent wasn't running missed, for the user's next message to carry.
#[derive(Default)]
struct Inbox {
    news: HashMap<u64, Vec<(Started, String)>>,
    unsent: HashMap<u64, Vec<String>>,
}

impl Inbox {
    fn put(&mut self, thread: u64, what: Started, text: String) {
        let q = self.news.entry(thread).or_default();
        q.retain(|(w, _)| *w != what);
        q.push((what, text));
    }

    /// The Captain saw `what` itself (it waited on it, read its result): no news of it to come.
    fn forget(&mut self, what: &Started) {
        self.news.values_mut().for_each(|q| q.retain(|(w, _)| w != what));
        self.news.retain(|_, q| !q.is_empty());
    }

    /// Takes the news of each thread that isn't working on a turn, a line each, and whether it goes
    /// to its agent. `running`: the thread's agent is (Some), and busy with a turn (true). News for
    /// one that isn't running is kept for its next message instead (it isn't started for news).
    fn due(&mut self, running: impl Fn(u64) -> Option<bool>) -> Vec<(u64, String, bool)> {
        let ready: Vec<u64> = self.news.keys().copied().filter(|&t| running(t) != Some(true)).collect();
        let mut out = vec![];
        for t in ready {
            let lines: Vec<String> = self.news.remove(&t).unwrap_or_default().into_iter().map(|(_, s)| format!("[kaptn] {s}")).collect();
            let live = running(t).is_some();
            if !live {
                self.unsent.entry(t).or_default().extend(lines.iter().cloned());
            }
            out.push((t, lines.join("\n"), live));
        }
        out
    }

    /// What thread `t` missed while its agent wasn't running (the last few lines), taken.
    fn missed(&mut self, t: u64) -> Option<String> {
        self.unsent.remove(&t).map(|l| l[l.len().saturating_sub(10)..].join("\n"))
    }
}

/// The kinds of request (`asks`) each thread may make without asking: "Allow for this conversation".
// ponytail: in memory; a daemon restart forgets them, and the user is asked again.
#[derive(Default)]
struct Allowed(HashMap<u64, BTreeSet<&'static str>>);

impl Allowed {
    fn allows(&self, thread: u64, kind: &str) -> bool {
        self.0.get(&thread).is_some_and(|k| k.contains(kind))
    }

    fn allow(&mut self, thread: u64, kind: &'static str) {
        self.0.entry(thread).or_default().insert(kind);
    }

    fn revoke(&mut self, thread: u64, kind: &str) {
        self.0.get_mut(&thread).map(|k| k.remove(kind));
    }
}

/// An idle Captain's process ends after this; its next message resumes it.
const IDLE: Duration = Duration::from_secs(15 * 60);

fn dir() -> PathBuf {
    crate::state_dir().join("captain")
}

pub fn threads() -> Vec<Thread> {
    let mut t: Vec<Thread> = crate::files::read_json(&dir().join("threads.json")).unwrap_or_default();
    t.sort_by_key(|t| std::cmp::Reverse(t.updated));
    t
}

/// Changes one thread (`new`, if it isn't there yet), under the lock; the thread as it is now.
fn change(c: &Captain, id: u64, new: Option<Thread>, f: impl FnOnce(&mut Thread)) -> anyhow::Result<Thread> {
    let _g = c.changing.lock().unwrap();
    let mut all = threads();
    let at = match (all.iter().position(|t| t.id == id), new) {
        (Some(at), _) => at,
        (None, Some(t)) => (all.push(t), all.len() - 1).1,
        (None, None) => anyhow::bail!("no conversation {id}"),
    };
    f(&mut all[at]);
    let t = all[at].clone();
    crate::files::write_atomic(&dir().join("threads.json"), &serde_json::to_vec_pretty(&all)?)?;
    Ok(t)
}

/// A thread's events, as kaptn kept them (the last 5000). A request it asked about that nothing
/// waits on any more (kaptn restarted, the Captain stopped) is marked gone.
// ponytail: the whole file is read each time it's opened; trim it if threads get that long.
pub fn events(st: &St, id: u64) -> Vec<Value> {
    let text = std::fs::read_to_string(dir().join(format!("{id}.jsonl"))).unwrap_or_default();
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<Value> = lines[lines.len().saturating_sub(5000)..].iter().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let waiting = st.captain.approvals.lock().unwrap();
    let decided: Vec<Value> = out.iter().filter(|e| e["type"] == "kaptn_decided").map(|e| e["id"].clone()).collect();
    let gone: Vec<Value> = out.iter().filter(|e| e["type"] == "kaptn_approval" && !decided.contains(&e["id"]) && !e["id"].as_u64().is_some_and(|a| waiting.contains_key(&a))).map(|e| e["id"].clone()).collect();
    out.extend(gone.into_iter().map(|a| json!({"type": "kaptn_decided", "id": a, "gone": true})));
    // Kinds the log says are allowed that kaptn forgot (it restarted): asked again, as the chat says.
    let mut said = BTreeSet::new();
    for e in &out {
        let kind = e["kind"].as_str().unwrap_or_default().to_string();
        match e["type"].as_str() {
            Some("kaptn_decided") if e["always"] == true => drop(said.insert(kind)),
            Some("kaptn_revoked") => drop(said.remove(&kind)),
            _ => {}
        }
    }
    let allowed = st.captain.allowed.lock().unwrap();
    out.extend(said.into_iter().filter(|k| !allowed.allows(id, k)).map(|k| json!({"type": "kaptn_revoked", "kind": k})));
    out
}

/// Keeps an event of thread `id` and tells every window.
fn log(st: &St, id: u64, event: Value) {
    if let Err(e) = crate::files::append_line(&dir().join(format!("{id}.jsonl")), &event.to_string()) {
        eprintln!("captain {id}: keeping an event: {e}");
    }
    st.emit(0, &Msg::Captain { thread: id, event });
}

/// The thread whose Captain signs with `token`.
pub fn thread_of(st: &St, token: &str) -> Option<u64> {
    st.captain.running.lock().unwrap().iter().find(|(_, r)| crate::server::same(&r.token, token)).map(|(&id, _)| id)
}

/// The user's message to thread `id` (none: a new thread). The thread.
pub fn send(st: &Arc<St>, id: Option<u64>, text: &str) -> anyhow::Result<Thread> {
    anyhow::ensure!(!text.trim().is_empty(), "the message is empty");
    let s = st.settings.lock().unwrap().clone();
    let now = crate::resume::now() * 1000;
    let id = id.unwrap_or(now as u64);
    // One that takes a message a run can't take another while it works (Claude's queues it).
    let on_one = st.captain.running.lock().unwrap().get(&id).is_some_and(|r| r.stdin.is_none() && r.busy);
    anyhow::ensure!(!on_one, "the Captain is still on the last message");
    let title: String = text.lines().next().unwrap_or_default().chars().take(80).collect();
    let account = (!s.captain_account.is_empty()).then(|| s.captain_account.clone());
    let model = (!s.captain_model.is_empty()).then(|| s.captain_model.clone());
    let new = Thread { id, title, agent: s.captain_agent.clone(), account, session: None, model: model.clone(), updated: now };
    let before = threads().into_iter().find(|t| t.id == id).map(|t| t.model);
    let thread = change(&st.captain, id, Some(new), |t| (t.updated, t.model) = (now, model.clone()))?;
    // Another model picked since it started: it starts again on that one, its conversation resumed.
    if before.is_some_and(|m| m != model)
        && let Some(r) = st.captain.running.lock().unwrap().remove(&id)
    {
        end(r);
    }
    log(st, id, json!({"type": "kaptn_user", "text": text}));
    // News it missed while it wasn't running comes first, so it knows; then what the message's
    // mentions stand for. The chat keeps the message as typed.
    let missed = st.captain.inbox.lock().unwrap().missed(id);
    let message = [missed, mentions(st, text), Some(text.to_string())].into_iter().flatten().collect::<Vec<_>>().join("\n\n");
    deliver(st, &thread, &message)?;
    Ok(thread)
}

/// What the `@` mentions in `text` stand for (`@in2ai` a group, `@api` a project by its folder's
/// name, `@pane 4`), as a line for the Captain. None: it mentions nothing kaptn knows.
fn mentions(st: &St, text: &str) -> Option<String> {
    if !text.contains('@') {
        return None;
    }
    let projects = crate::projects::list(st);
    let mut known: Vec<(String, String)> = vec![];
    for g in crate::projects::load().groups {
        let has: Vec<&str> = projects.iter().filter(|p| p.groups.contains(&g.name)).map(|p| p.path.as_str()).collect();
        known.push((g.name, if has.is_empty() { "a group with no projects yet".into() } else { format!("the group of {}", has.join(", ")) }));
    }
    for p in &projects {
        let name = Path::new(&p.path).file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
        let groups = if p.groups.is_empty() { String::new() } else { format!(" (group {})", p.groups.join(", ")) };
        known.push((name, format!("{}{groups}", p.path)));
    }
    for p in st.all_panes().iter().filter(|p| !p.login) {
        let state = format!("{:?}", p.state()).to_lowercase();
        known.push((format!("pane {}", p.id), format!("{} \"{}\" in {}, {state}", p.agent.as_ref().map_or("shell", |(a, _)| a), p.title, p.cwd.lock().unwrap())));
    }
    expand(text, &known)
}

/// The `[context]` line for the names (`known`: each with what it stands for) `text` mentions.
fn expand(text: &str, known: &[(String, String)]) -> Option<String> {
    let found: Vec<String> = known.iter().filter(|(name, _)| !name.is_empty() && mentioned(text, name)).map(|(name, what)| format!("@{name} = {what}")).collect();
    (!found.is_empty()).then(|| format!("[context] {}", found.join("; ")))
}

/// `text` has `@name` as a word of its own (not in an email, nor the start of a longer name), any case.
fn mentioned(text: &str, name: &str) -> bool {
    let word = |c: char| c.is_alphanumeric() || c == '-' || c == '_';
    // ASCII lowercase keeps every byte where it was, so the indices stay good for `text`.
    let (lower, at) = (text.to_ascii_lowercase(), format!("@{}", name.to_ascii_lowercase()));
    lower.match_indices(&at).any(|(i, m)| !text[..i].chars().next_back().is_some_and(word) && !text[i + m.len()..].chars().next().is_some_and(word))
}

/// Writes `text` to thread `thread`'s agent as a message, starting (resuming) it if it isn't running.
fn deliver(st: &Arc<St>, thread: &Thread, text: &str) -> anyhow::Result<()> {
    let id = thread.id;
    // Started outside the lock (the tick and every `kaptn` request take it); if another message
    // started one meanwhile, that one stays.
    if !st.captain.running.lock().unwrap().contains_key(&id) {
        let r = start(st, thread, thread.model.as_deref().unwrap_or_default()).inspect_err(|e| log(st, id, json!({"type": "kaptn_exit", "ok": false, "error": e.to_string()})))?;
        let mut running = st.captain.running.lock().unwrap();
        match running.entry(id) {
            std::collections::hash_map::Entry::Vacant(e) => drop(e.insert(r)),
            std::collections::hash_map::Entry::Occupied(_) => {
                drop(running);
                end(r);
            }
        }
    }
    write(st, thread, text)
}

/// Writes `text` to thread `thread`'s running agent as a message (one that takes a message a run:
/// a run of it for this one).
fn write(st: &Arc<St>, thread: &Thread, text: &str) -> anyhow::Result<()> {
    let id = thread.id;
    let agent = crate::agents::agent(&thread.agent).and_then(|a| a.headless.as_ref()).ok_or_else(|| anyhow::anyhow!("{} can't be the Captain", thread.agent))?;
    let message = format!("{}\n\n{text}", now_block(st));
    let (stdin, turn) = {
        let mut running = st.captain.running.lock().unwrap();
        let r = running.get_mut(&id).ok_or_else(|| anyhow::anyhow!("the Captain isn't running"))?;
        anyhow::ensure!(r.stdin.is_some() || !r.busy, "the Captain is still on the last message");
        (r.busy, r.last) = (true, Instant::now());
        if r.stdin.is_none() {
            r.child = Slot::default();
        }
        (r.stdin.clone(), (r.child.clone(), r.token.clone()))
    };
    let Some(stdin) = stdin else {
        let (slot, token) = turn;
        let mut stdin = spawn(st, thread, thread.model.as_deref().unwrap_or_default(), &token, &slot).inspect_err(|e| {
            if let Some(r) = st.captain.running.lock().unwrap().get_mut(&id) {
                r.busy = false;
            }
            log(st, id, json!({"type": "kaptn_exit", "ok": false, "error": e.to_string()}));
        })?;
        // Closed once written: that's its whole message.
        return Ok(stdin.write_all(message.as_bytes())?);
    };
    let line = agent.message.as_deref().unwrap_or_default().replace("{text}", &serde_json::to_string(&message)?);
    let mut stdin = stdin.lock().unwrap();
    stdin.write_all(format!("{line}\n").as_bytes())?;
    stdin.flush()?;
    Ok(())
}

/// Stops thread `id`'s agent (it's resumed by the next message); what it waited on the user for is
/// refused.
pub fn stop(st: &St, id: u64) {
    st.captain.approvals.lock().unwrap().retain(|_, (thread, _, _)| *thread != id);
    if let Some(r) = st.captain.running.lock().unwrap().remove(&id) {
        end(r);
        log(st, id, json!({"type": "kaptn_stopped"}));
    }
}

/// Ends an agent's process, if it has one now, and reaps it.
fn end(r: Running) {
    if let Some(mut child) = r.child.lock().unwrap().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Every second: news goes to each thread whose agent is running and not working on a turn (one
/// that isn't running only has it in its chat, and its next message carries it), and an agent idle
/// for IDLE ends.
pub fn tick(st: &Arc<St>) {
    let (due, idle): (Vec<(u64, String, bool)>, Vec<Running>) = {
        let mut running = st.captain.running.lock().unwrap();
        let due = st.captain.inbox.lock().unwrap().due(|t| running.get(&t).map(|r| r.busy));
        let ids: Vec<u64> = running.iter().filter(|(_, r)| !r.busy && r.last.elapsed() >= IDLE).map(|(&id, _)| id).collect();
        (due, ids.iter().filter_map(|id| running.remove(id)).collect())
    };
    idle.into_iter().for_each(end);
    for (id, text, live) in due {
        let Some(thread) = threads().into_iter().find(|t| t.id == id) else { continue };
        log(st, id, json!({"type": "kaptn_news", "text": text, "sent": live}));
        if live {
            // Its own thread: writing to the agent may take a while.
            let st = st.clone();
            std::thread::spawn(move || write(&st, &thread, &text).inspect_err(|e| eprintln!("captain {id}: news: {e}")));
        }
    }
}

/// Pane `p` changed `state`: news for the thread that started it, if one did.
pub fn pane_news(st: &St, p: &crate::pane::Pane, state: PaneState) {
    let who = format!("pane {} ({}, {})", p.id, p.agent.as_ref().map_or("shell", |(a, _)| a), p.title);
    let text = match state {
        PaneState::Done => Some(format!("{who} is done")),
        PaneState::Needs => Some(format!("{who} needs you{}", p.asking().map_or_else(String::new, |a| format!(": {a}")))),
        _ => None,
    };
    tell(st, Started::Pane(p.id), text);
}

/// Flow run `r` changed: news for the thread that started it, if one did.
pub fn run_news(st: &St, r: &crate::runner::RunInfo) {
    let who = format!("flow run {} ({})", r.id, r.flow);
    let text = match (&r.ended, r.nodes.iter().find(|n| n.state == "needs")) {
        (Some((true, _)), _) => Some(format!("{who} is done")),
        (Some((false, why)), _) => Some(format!("{who} failed: {why}")),
        (None, Some(n)) => Some(format!("{who} needs you at step {}", n.id)),
        (None, None) => None,
    };
    tell(st, Started::Run(r.id.clone()), text);
}

/// News of `what` (None: nothing to tell now) for its thread, unless that's what it last heard.
fn tell(st: &St, what: Started, text: Option<String>) {
    let mut started = st.captain.started.lock().unwrap();
    let Some((thread, last)) = started.get_mut(&what) else { return };
    if text.as_ref() == Some(last) {
        return;
    }
    *last = text.clone().unwrap_or_default();
    let thread = *thread;
    drop(started);
    if let Some(text) = text {
        st.captain.inbox.lock().unwrap().put(thread, what, text);
    }
}

/// Starts thread `t`'s agent: its process now if it takes message after message, else each message's.
fn start(st: &Arc<St>, t: &Thread, model: &str) -> anyhow::Result<Running> {
    let h = crate::agents::agent(&t.agent).and_then(|a| a.headless.clone()).ok_or_else(|| anyhow::anyhow!("{} can't be the Captain", t.agent))?;
    let (token, child) = (crate::lifecycle::secret(), Slot::default());
    let stdin = match h.message {
        Some(_) => Some(Arc::new(Mutex::new(spawn(st, t, model, &token, &child)?))),
        None => None,
    };
    Ok(Running { child, stdin, token, busy: false, last: Instant::now() })
}

/// Starts thread `t`'s agent process (into `slot`) in the Captain's folder, resuming its
/// conversation if it has one; its events go to the thread as they come. Its stdin.
fn spawn(st: &Arc<St>, t: &Thread, model: &str, token: &str, slot: &Slot) -> anyhow::Result<ChildStdin> {
    let mut child = command(st, t, model, token)?.spawn()?;
    let h = crate::agents::agent(&t.agent).and_then(|a| a.headless.clone()).unwrap_or_default();
    let (events, turn) = (h.events, h.message.is_none());
    let (stdin, stdout, stderr) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
    *slot.lock().unwrap() = Some(child);
    // Its last lines that aren't events (stderr, and what else it prints): why it failed, if it does.
    let said: Arc<Mutex<VecDeque<String>>> = Default::default();
    let keep = |said: &Mutex<VecDeque<String>>, line: String| {
        let mut s = said.lock().unwrap();
        s.push_back(line);
        if s.len() > 20 {
            s.pop_front();
        }
    };
    let said2 = said.clone();
    std::thread::spawn(move || BufReader::new(stderr).lines().map_while(Result::ok).for_each(|l| keep(&said2, l)));
    let (st2, id, slot, mut session) = (st.clone(), t.id, slot.clone(), t.session.clone());
    std::thread::spawn(move || {
        let mut answered = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                keep(&said, line);
                continue;
            };
            for event in claude_like(events, event) {
                answered |= event["type"] == "result";
                heard(&st2, id, &event, &mut session);
                log(&st2, id, event);
            }
        }
        // Ended: by itself (a turn's run done, an error, a crash), or stopped (whoever stopped it
        // took it and reaped it).
        let Some(mut child) = slot.lock().unwrap().take() else { return };
        let ok = child.wait().is_ok_and(|s| s.success());
        // One that takes message after message is gone from `running`; a turn's run leaves it idle.
        // Unless it's another one there by now.
        let mut running = st2.captain.running.lock().unwrap();
        match running.get_mut(&id).filter(|r| Arc::ptr_eq(&r.child, &slot)) {
            Some(r) if turn => (r.busy, r.last) = (false, Instant::now()),
            Some(_) => drop(running.remove(&id)),
            None => {}
        }
        drop(running);
        if !ok || !turn {
            let error = (!ok).then(|| said.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n"));
            log(&st2, id, json!({"type": "kaptn_exit", "ok": ok, "error": error}));
        } else if !answered {
            // opencode doesn't say its turn is done: it is when it exits.
            log(&st2, id, json!({"type": "result", "subtype": "success"}));
        }
    });
    Ok(stdin)
}

/// An agent's event as kaptn keeps it: Claude's stream-json as it is; Codex's and opencode's turned
/// into the same (text, a tool's use and its result, the turn's result, the conversation's id).
fn claude_like(events: crate::agents::Events, e: Value) -> Vec<Value> {
    use crate::agents::Events;
    match events {
        Events::Claude => vec![e],
        Events::Codex => from_codex(&e),
        Events::Opencode => from_opencode(&e),
    }
}

fn said(text: &Value) -> Value {
    json!({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}})
}

fn tool_use(id: &Value, name: &Value, input: Value) -> Value {
    json!({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": id, "name": name, "input": input}]}})
}

fn tool_result(id: &Value, content: &Value, failed: bool) -> Value {
    json!({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": id, "content": content, "is_error": failed}]}})
}

fn failed(why: &Value) -> Value {
    json!({"type": "result", "subtype": "error", "result": why})
}

/// `codex exec --json`: its thread, then items (a message, a command, a tool call…) started and
/// completed, and the turn's end. Its `error` items are warnings, and an `error` event comes again as
/// the turn failing.
fn from_codex(e: &Value) -> Vec<Value> {
    let item = &e["item"];
    let tool = !matches!(item["type"].as_str(), None | Some("agent_message" | "reasoning" | "error" | "todo_list"));
    match e["type"].as_str().unwrap_or_default() {
        "thread.started" => vec![json!({"type": "system", "subtype": "init", "session_id": e["thread_id"]})],
        "item.completed" if item["type"] == "agent_message" => vec![said(&item["text"])],
        "item.started" if tool => {
            let input = match item["command"].as_str() {
                Some(c) => json!({"command": unwrapped(c)}),
                None => Value::Object(item.as_object().into_iter().flatten().filter(|(k, _)| !["id", "type", "status"].contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()),
            };
            vec![tool_use(&item["id"], &item["type"], input)]
        }
        "item.completed" if tool => {
            let out = [&item["aggregated_output"], &item["error"]["message"], &item["result"]].into_iter().find(|v| !v.is_null()).cloned().unwrap_or_default();
            let bad = item["status"] == "failed" || item["exit_code"].as_i64().is_some_and(|c| c != 0);
            vec![tool_result(&item["id"], &if out.is_string() { out } else { out.to_string().into() }, bad)]
        }
        "turn.completed" => vec![json!({"type": "result", "subtype": "success"})],
        "turn.failed" => vec![failed(&e["error"]["message"])],
        _ => vec![],
    }
}

/// A command as the agent wrote it, not its shell's wrapping (`pwsh -Command '…'`, `bash -lc '…'`).
fn unwrapped(cmd: &str) -> String {
    // Each shell's flag and quote, and how a quote is written inside it.
    for (flag, quote, inside) in [(" -Command '", "'", "''"), (" -Command \"", "\"", "\\\""), (" -lc '", "'", "'\\''")] {
        if let Some(inner) = cmd.find(flag).filter(|_| cmd.ends_with(quote)).and_then(|at| cmd.get(at + flag.len()..cmd.len() - 1)) {
            return inner.replace(inside, quote);
        }
    }
    cmd.into()
}

/// `opencode run --format json`: each part as it's done (text, a tool with its result), on every
/// event the conversation's id. Its turn ends when it exits.
fn from_opencode(e: &Value) -> Vec<Value> {
    let p = &e["part"];
    let mut out = match e["type"].as_str().unwrap_or_default() {
        "text" => vec![said(&p["text"])],
        "tool_use" => {
            let s = &p["state"];
            let out = if s["status"] == "error" { &s["error"] } else { &s["output"] };
            vec![tool_use(&p["callID"], &p["tool"], s["input"].clone()), tool_result(&p["callID"], out, s["status"] == "error")]
        }
        "error" => vec![failed(&[&e["error"]["data"]["message"], &e["error"]["name"]].into_iter().find(|v| !v.is_null()).cloned().unwrap_or_default())],
        _ => vec![],
    };
    if let Some(first) = out.first_mut() {
        first["session_id"] = e["sessionID"].clone();
    }
    out
}

/// Thread `t`'s agent, headless, in the Captain's folder (its instructions and settings written
/// there), signing its `kaptn` requests with `token`.
fn command(st: &St, t: &Thread, model: &str, token: &str) -> anyhow::Result<Command> {
    let agent = crate::agents::agent(&t.agent).ok_or_else(|| anyhow::anyhow!("unknown agent {}", t.agent))?;
    let h = agent.headless.as_ref().ok_or_else(|| anyhow::anyhow!("{} can't be the Captain", agent.name))?;
    let acct = crate::engine::pick_account(st, &agent.id, t.account.as_deref())?;
    let account_dir = acct.as_ref().and_then(|a| st.accounts.config_dir(a));
    let config = account_dir.clone().unwrap_or_else(|| crate::agents::expand(&agent.default_dir));
    let home = dir();
    std::fs::create_dir_all(&home)?;
    crate::files::write_atomic(&home.join(&h.instructions), include_str!("../../skill/CAPTAIN.md").as_bytes())?;
    let settings = h.settings.as_ref().map(|(file, _)| home.join(file)).unwrap_or_default();
    if let Some((_, text)) = &h.settings {
        crate::files::write_atomic(&settings, text.replace("{state}", &crate::agents::root_glob(&crate::state_dir())).as_bytes())?;
    }
    let program = which::which(&agent.cmd[0]).map_err(|_| anyhow::anyhow!("{} isn't installed, or isn't on PATH", agent.cmd[0]))?;
    let mut args: Vec<String> = agent.cmd[1..].iter().cloned().chain(h.args.iter().map(|a| a.replace("{settings}", &settings.to_string_lossy()))).collect();
    if !model.is_empty() {
        args.extend(agent.model.iter().map(|a| a.replace("{model}", model)));
    }
    if let Some(s) = t.session.as_deref().filter(|s| crate::sessions::exists(agent.store, &config, &home, s)) {
        args.extend(agent.resume.iter().map(|a| a.replace("{id}", s)));
    }
    args.extend(h.last.iter().cloned());
    let mut cmd = Command::new(program);
    cmd.args(&args).current_dir(&home).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let (unset, set) = crate::pane::child_env();
    for k in unset {
        cmd.env_remove(k);
    }
    cmd.envs(set);
    cmd.envs(crate::agents::account_env(agent, account_dir));
    cmd.envs(&h.env);
    cmd.env("KAPTN_PANE_TOKEN", token).env("KAPTN_PANE_DAEMON", crate::state_dir()).env("KAPTN_STATE_DIR", crate::state_dir()).env("KAPTN_CAPTAIN", "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console window of its own
    }
    Ok(cmd)
}

/// What kaptn learns from an event: the agent's conversation (to resume; `session`, the one it
/// knows), the end of a turn.
fn heard(st: &St, id: u64, event: &Value, session: &mut Option<String>) {
    if let Some(s) = event["session_id"].as_str().filter(|s| crate::sessions::valid_id(s) && session.as_deref() != Some(*s)) {
        *session = Some(s.into());
        let _ = change(&st.captain, id, None, |t| t.session = Some(s.into()));
    }
    if event["type"] == "result"
        && let Some(r) = st.captain.running.lock().unwrap().get_mut(&id)
    {
        (r.busy, r.last) = (false, Instant::now());
    }
}

/// kaptn as it is now, at the top of each message: the Captain needn't ask for it.
fn now_block(st: &St) -> String {
    let l = st.layout.lock().unwrap().layout.clone();
    let mut out = vec!["<kaptn-now>".to_string(), "Workspaces:".into()];
    for w in &l.workspaces {
        let name = w.name.clone().unwrap_or_else(|| Path::new(&w.path).file_name().map_or("Scratch".into(), |n| n.to_string_lossy().into()));
        out.push(format!("- {name}: {}{}", if w.path.is_empty() { "~" } else { &w.path }, if w.id == l.workspace { " (the user is here)" } else { "" }));
    }
    let mut panes = st.all_panes();
    panes.sort_by_key(|p| p.id);
    out.push(if panes.iter().any(|p| !p.login) { "Panes:".into() } else { "Panes: none".into() });
    for p in panes.iter().filter(|p| !p.login) {
        let state = format!("{:?}", p.state()).to_lowercase();
        let asking = p.asking().map_or_else(String::new, |a| format!(", asking: {a}"));
        out.push(format!("- pane {}: {state}{asking}, {} \"{}\" in {}", p.id, p.agent.as_ref().map_or("shell", |(a, _)| a), p.title, p.cwd.lock().unwrap()));
    }
    out.push("</kaptn-now>".into());
    out.join("\n")
}

/// What the Captain may do only once the user allows it: what destroys, publishes, or runs commands
/// of its own choosing (typing into a shell, opening one, a flow's checks). Typing into an agent's
/// pane, or giving an agent a task, doesn't ask: that agent asks the user before acting itself.
/// The kind of request it is (what "Allow for this conversation" allows), if it asks.
fn asks(st: &St, req: &Req) -> Option<&'static str> {
    let shell = |id: &u32| st.pane(*id).is_none_or(|p| p.agent.is_none());
    Some(match req {
        Req::Send { id, .. } if shell(id) => "type into a shell pane",
        Req::Spawn(s) if s.agent.is_none() => "open a shell",
        Req::Kill { .. } => "close a pane",
        Req::WorktreeEnd { .. } => "end a worktree",
        Req::Commit { .. } => "commit",
        Req::Push { .. } => "push",
        Req::PrCreate { .. } => "open a PR",
        Req::FlowRun { .. } => "run a flow",
        Req::FlowSave { .. } => "save a flow",
        Req::RoleSave { .. } => "save a role",
        Req::FlowDecide { .. } => "decide a flow step",
        Req::FlowMerge { .. } => "finish a flow's merge",
        Req::FlowStop { .. } => "stop a flow",
        Req::Restart => "restart kaptn",
        _ => return None,
    })
}

/// What an asked-about request does, as the card says it.
fn describe(st: &St, req: &Req) -> String {
    let pane = |id: &u32| st.pane(*id).map_or_else(|| format!("pane {id}"), |p| format!("pane {id} ({})", p.title));
    match req {
        Req::Send { id, text, .. } => format!("Type into {}: {text}", pane(id)),
        Req::Spawn(s) => format!("Open a shell in {}{}", s.cwd.as_deref().unwrap_or("its folder"), s.cmd.as_ref().map_or_else(String::new, |c| format!(", running {}", c.join(" ")))),
        Req::Kill { id } => format!("Close {}", pane(id)),
        Req::WorktreeEnd { path: Some(path), merge, .. } => format!("{} the worktree left behind at {}", if *merge { "Merge into its repository, then delete," } else { "Delete, with its branch and work," }, path.display()),
        Req::WorktreeEnd { id, merge: true, .. } => format!("Merge {}'s worktree into its repository, then delete it", pane(&id.unwrap_or_default())),
        Req::WorktreeEnd { id, merge: false, .. } => format!("Delete {}'s worktree and its branch, with its work", pane(&id.unwrap_or_default())),
        Req::Commit { id, message } => format!("Commit what {} changed, as you: {message}", pane(id)),
        Req::Push { id } => format!("Push {}'s branch to origin", pane(id)),
        Req::PrCreate { id, title, .. } => format!("Open a pull request of {}'s branch{}", pane(id), if title.trim().is_empty() { String::new() } else { format!(": {title}") }),
        Req::FlowRun { flow, cwd, set, .. } => format!("Run flow {flow} in {cwd}{}", if set.is_empty() { String::new() } else { format!(", with {}", set.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(", ")) }),
        Req::FlowSave { name, .. } => format!("Save flow {name}"),
        Req::RoleSave { name, .. } => format!("Save role {name}"),
        Req::FlowDecide { run, node, approve, .. } => format!("{} step {node} of flow run {run}", if *approve { "Approve" } else { "Reject" }),
        Req::FlowMerge { run, merged } => format!("{} flow run {run}'s merge", if *merged { "Finish" } else { "Leave out" }),
        Req::FlowStop { run } => format!("Stop flow run {run}"),
        _ => "Restart kaptn".into(),
    }
}

/// An id no earlier card can have (cards outlive the daemon in the thread's log), short enough for
/// the window's numbers.
fn fresh_id() -> u64 {
    static LAST: AtomicI64 = AtomicI64::new(0);
    let id = (crate::resume::now() * 1000).max(LAST.load(Ordering::Relaxed) + 1);
    LAST.store(id, Ordering::Relaxed);
    id as u64
}

/// A `kaptn` request from thread `thread`'s Captain. One that asks waits for the user to allow it
/// (or passes, with a line in the chat, if they allowed its kind for this conversation). What it
/// starts is remembered, so the thread hears when that's done or needs the user.
pub async fn request(st: &Arc<St>, thread: u64, req: Req, by: Caller) -> Msg {
    let starts = matches!(req, Req::Spawn(_) | Req::FlowRun { .. });
    let looks = match req {
        Req::Wait { id, .. } | Req::Result { id } => Some(id),
        _ => None,
    };
    let reply = match asks(st, &req) {
        Some(kind) if st.captain.allowed.lock().unwrap().allows(thread, kind) => {
            log(st, thread, json!({"type": "kaptn_allowed", "kind": kind, "what": describe(st, &req)}));
            run(st, req, by).await
        }
        Some(kind) => approval(st, thread, kind, req, by).await,
        None => run(st, req, by).await,
    };
    let started = match &reply {
        Msg::Spawned(p) if starts => Some(Started::Pane(p.id)),
        Msg::Run(r) if starts => Some(Started::Run(r.id.clone())),
        _ => None,
    };
    if let Some(s) = started {
        st.captain.started.lock().unwrap().insert(s, (thread, String::new()));
    }
    // It saw that pane as it is itself: no news of it to come.
    if let Some(id) = looks {
        st.captain.inbox.lock().unwrap().forget(&Started::Pane(id));
    }
    reply
}

async fn run(st: &Arc<St>, req: Req, by: Caller) -> Msg {
    match crate::engine::dispatch(st, req, by) {
        Answer::Now(m) => m,
        Answer::Later(f) => f.await,
    }
}

/// Holds request `req` (of kind `kind`) from thread `thread`'s Captain until the user allows it
/// (it's then done) or doesn't. Its answer.
async fn approval(st: &Arc<St>, thread: u64, kind: &'static str, req: Req, by: Caller) -> Msg {
    let id = fresh_id();
    let (tx, rx) = tokio::sync::oneshot::channel();
    st.captain.approvals.lock().unwrap().insert(id, (thread, kind, tx));
    log(st, thread, json!({"type": "kaptn_approval", "id": id, "kind": kind, "what": describe(st, &req)}));
    if !rx.await.unwrap_or(false) {
        return Msg::error("the user said no");
    }
    run(st, req, by).await
}

/// The user's answer to approval `id` (`always`: its kind passes for the rest of the thread).
pub fn decide(st: &St, id: u64, allow: bool, always: bool) -> Msg {
    let Some((thread, kind, tx)) = st.captain.approvals.lock().unwrap().remove(&id) else { return Msg::error("that isn't waiting any more") };
    let always = allow && always;
    if always {
        st.captain.allowed.lock().unwrap().allow(thread, kind);
    }
    // The Captain's command may have given up waiting meanwhile: then nothing happens.
    let heard = tx.send(allow).is_ok();
    log(st, thread, json!({"type": "kaptn_decided", "id": id, "allow": allow, "always": always, "kind": kind, "gone": !heard}));
    if heard { Msg::Ok } else { Msg::error("the Captain stopped waiting for that") }
}

/// Thread `thread`'s requests of kind `kind` ask the user again.
pub fn revoke(st: &St, thread: u64, kind: &str) {
    st.captain.allowed.lock().unwrap().revoke(thread, kind);
    log(st, thread, json!({"type": "kaptn_revoked", "kind": kind}));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn news_waits_for_an_idle_thread_and_keeps_the_latest_of_each() {
        let mut inbox = Inbox::default();
        inbox.put(1, Started::Pane(4), "pane 4 needs you".into());
        inbox.put(1, Started::Run("r".into()), "flow run r is done".into());
        inbox.put(1, Started::Pane(4), "pane 4 is done".into());
        inbox.put(2, Started::Pane(5), "pane 5 is done".into());
        // Thread 2 is working on a turn: its news waits; thread 1 is idle: its news goes.
        let busy2 = |t| Some(t == 2);
        assert_eq!(inbox.due(busy2), vec![(1, "[kaptn] flow run r is done\n[kaptn] pane 4 is done".to_string(), true)]);
        assert!(inbox.due(busy2).is_empty());
        // Seen by the Captain itself meanwhile: dropped.
        inbox.put(2, Started::Pane(6), "pane 6 is done".into());
        inbox.forget(&Started::Pane(5));
        assert_eq!(inbox.due(|_| Some(false)), vec![(2, "[kaptn] pane 6 is done".to_string(), true)]);
        assert!(inbox.news.is_empty() && inbox.missed(2).is_none());
    }

    #[test]
    fn news_for_a_thread_not_running_isnt_sent_but_kept_for_its_next_message() {
        let mut inbox = Inbox::default();
        inbox.put(3, Started::Pane(7), "pane 7 is done".into());
        assert_eq!(inbox.due(|_| None), vec![(3, "[kaptn] pane 7 is done".to_string(), false)]);
        inbox.put(3, Started::Pane(8), "pane 8 needs you".into());
        assert_eq!(inbox.due(|_| None).len(), 1);
        assert_eq!(inbox.missed(3).as_deref(), Some("[kaptn] pane 7 is done\n[kaptn] pane 8 needs you"));
        assert!(inbox.missed(3).is_none(), "taken once");
    }

    #[test]
    fn mentions_say_what_they_stand_for() {
        let known = [("in2ai", "the group of C:\\in2ai\\api"), ("ASM2-client", "C:\\w\\ASM2-client (group in2ai)"), ("api", "C:\\in2ai\\api"), ("pane 4", "codex \"fix\" in C:\\w, working"), ("pane 45", "shell")].map(|(a, b)| (a.to_string(), b.to_string()));
        let line = expand("look at @asm2-client and @pane 4, like @in2ai.", &known).unwrap();
        assert_eq!(line, "[context] @in2ai = the group of C:\\in2ai\\api; @ASM2-client = C:\\w\\ASM2-client (group in2ai); @pane 4 = codex \"fix\" in C:\\w, working");
        assert_eq!(expand("me@api.com, @apis, @pane 4x", &known), None, "an email, a longer name");
        assert!(expand("@pane 45", &known).unwrap().ends_with("@pane 45 = shell"), "not pane 4");
        assert_eq!(expand("no mentions", &known), None);
    }

    /// Lines as `codex exec --json` (0.162) printed them.
    #[test]
    fn codex_events_read_as_claudes() {
        let read = |line: &str| from_codex(&serde_json::from_str(line).unwrap());
        assert_eq!(read(r#"{"type":"thread.started","thread_id":"01a162fb-a00c-72d1-8efa-151beae8a699"}"#)[0]["session_id"], "01a162fb-a00c-72d1-8efa-151beae8a699");
        assert!(read(r#"{"type":"item.completed","item":{"id":"item_0","type":"error","message":"clamping Interrupt hook timeout to 3s"}}"#).is_empty(), "a warning");
        let started = read(r#"{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command 'kaptn pane list --name ''x'''","aggregated_output":"","exit_code":null,"status":"in_progress"}}"#);
        assert_eq!(started, vec![tool_use(&"item_1".into(), &"command_execution".into(), json!({"command": "kaptn pane list --name 'x'"}))]);
        let done = read(r#"{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"x","aggregated_output":"no panes\r\n","exit_code":1,"status":"failed"}}"#);
        assert_eq!(done, vec![tool_result(&"item_1".into(), &"no panes\r\n".into(), true)]);
        assert_eq!(read(r#"{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"done"}}"#), vec![said(&"done".into())]);
        assert_eq!(read(r#"{"type":"turn.completed","usage":{"input_tokens":28869}}"#)[0]["subtype"], "success");
        assert!(read(r#"{"type":"error","message":"status 400"}"#).is_empty(), "said again as the turn failing");
        assert_eq!(read(r#"{"type":"turn.failed","error":{"message":"status 400"}}"#), vec![failed(&"status 400".into())]);
        assert_eq!(unwrapped("/bin/bash -lc 'echo '\\''hi'\\'''"), "echo 'hi'");
        assert_eq!(unwrapped(r#"pwsh.exe -Command "Get-Content -Raw 'a b' \"x\"""#), r#"Get-Content -Raw 'a b' "x""#);
    }

    /// Lines as `opencode run --format json` (1.19) printed them.
    #[test]
    fn opencode_events_read_as_claudes() {
        let read = |line: &str| from_opencode(&serde_json::from_str(line).unwrap());
        let text = read(r#"{"type":"text","sessionID":"ses_e9d0","part":{"type":"text","text":"pong"}}"#);
        assert_eq!((text[0]["session_id"].as_str(), &text[0]["message"]), (Some("ses_e9d0"), &said(&"pong".into())["message"]));
        let tool = read(r#"{"type":"tool_use","sessionID":"ses_e9d0","part":{"type":"tool","tool":"bash","callID":"c1","state":{"status":"completed","input":{"command":"kaptn pane list"},"output":"200"}}}"#);
        assert_eq!(tool[1], tool_result(&"c1".into(), &"200".into(), false));
        assert_eq!(tool[0]["message"], tool_use(&"c1".into(), &"bash".into(), json!({"command": "kaptn pane list"}))["message"]);
        let denied = read(r#"{"type":"tool_use","sessionID":"s","part":{"type":"tool","tool":"bash","callID":"c2","state":{"status":"error","input":{"command":"rm x"},"error":"a rule prevents it"}}}"#);
        assert_eq!(denied[1], tool_result(&"c2".into(), &"a rule prevents it".into(), true));
        assert!(read(r#"{"type":"step_finish","sessionID":"s","part":{"reason":"stop"}}"#).is_empty(), "its turn ends when it exits");
        let err = read(r#"{"type":"error","sessionID":"s","error":{"name":"APIError","data":{"message":"Cannot connect to API"}}}"#);
        assert_eq!((err[0]["subtype"].as_str(), err[0]["result"].as_str()), (Some("error"), Some("Cannot connect to API")));
    }

    #[test]
    fn allowed_is_per_thread_and_per_kind() {
        let mut a = Allowed::default();
        a.allow(1, "close a pane");
        assert!(a.allows(1, "close a pane"));
        assert!(!a.allows(2, "close a pane"), "another thread");
        assert!(!a.allows(1, "type into a shell pane"), "another kind");
        a.revoke(1, "close a pane");
        a.revoke(3, "close a pane");
        assert!(!a.allows(1, "close a pane"));
    }
}
