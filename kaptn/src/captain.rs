//! The Captain (Home): one of the user's agents, run headless in its own folder (`<state>/captain/`),
//! that runs kaptn for them through the `kaptn` command (skill/CAPTAIN.md). A conversation is a
//! thread. While one is going, its agent process takes the user's messages on stdin and prints its
//! events as JSON lines; those go to every window and into `<thread>.jsonl` (kaptn's own copy: the
//! chat reads back as it was). What it asks kaptn that destroys or publishes waits for the user to
//! allow it (`gated`): a card in the chat.
// ponytail: a policy, not a sandbox (as for panes, engine.rs `may_drive`): its tools are only `kaptn`,
// reading and the web, and reading daemon.json is denied, but a determined agent could get round that.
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
    child: Child,
    /// Shared, so a message is written without holding `running` (the agent may be slow to read).
    stdin: Arc<Mutex<ChildStdin>>,
    /// Signs its `kaptn` requests (as a pane's token does).
    token: String,
    /// Working on a message (from the message to its result).
    busy: bool,
    last: Instant,
}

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
    // News it missed while it wasn't running comes first, so it knows.
    let missed = st.captain.inbox.lock().unwrap().missed(id);
    deliver(st, &thread, &missed.map_or_else(|| text.to_string(), |m| format!("{m}\n\n{text}")))?;
    Ok(thread)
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

/// Writes `text` to thread `thread`'s running agent as a message.
fn write(st: &St, thread: &Thread, text: &str) -> anyhow::Result<()> {
    let id = thread.id;
    let agent = crate::agents::agent(&thread.agent).and_then(|a| a.headless.as_ref()).ok_or_else(|| anyhow::anyhow!("{} can't be the Captain", thread.agent))?;
    let message = format!("{}\n\n{text}", now_block(st));
    let line = agent.message.replace("{text}", &serde_json::to_string(&message)?);
    let stdin = {
        let mut running = st.captain.running.lock().unwrap();
        let r = running.get_mut(&id).ok_or_else(|| anyhow::anyhow!("the Captain isn't running"))?;
        (r.busy, r.last) = (true, Instant::now());
        r.stdin.clone()
    };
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

/// Ends an agent's process, and reaps it.
fn end(mut r: Running) {
    let _ = r.child.kill();
    let _ = r.child.wait();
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

/// Starts thread `t`'s agent in the Captain's folder, resuming its conversation if it has one.
fn start(st: &Arc<St>, t: &Thread, model: &str) -> anyhow::Result<Running> {
    let token = crate::lifecycle::secret();
    let mut child = command(st, t, model, &token)?.spawn()?;
    let (stdin, stdout, stderr) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let said: Arc<Mutex<VecDeque<String>>> = Default::default();
    let said2 = said.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let mut s = said2.lock().unwrap();
            s.push_back(line);
            if s.len() > 20 {
                s.pop_front();
            }
        }
    });
    let (st2, id, tok, mut session) = (st.clone(), t.id, token.clone(), t.session.clone());
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
            heard(&st2, id, &event, &mut session);
            log(&st2, id, event);
        }
        // Ended: by itself (an error, a crash), or stopped. Gone from `running` unless it's another one by now.
        let mut running = st2.captain.running.lock().unwrap();
        let ours = running.get(&id).is_some_and(|r| r.token == tok);
        let ok = if ours { running.remove(&id).and_then(|mut r| r.child.wait().ok()).is_some_and(|s| s.success()) } else { true };
        drop(running);
        if ours {
            let error = (!ok).then(|| said.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n"));
            log(&st2, id, json!({"type": "kaptn_exit", "ok": ok, "error": error}));
        }
    });
    Ok(Running { child, stdin: Arc::new(Mutex::new(stdin)), token, busy: false, last: Instant::now() })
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
    let mut cmd = Command::new(program);
    cmd.args(&args).current_dir(&home).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let (unset, set) = crate::pane::child_env();
    for k in unset {
        cmd.env_remove(k);
    }
    cmd.envs(set);
    cmd.envs(crate::agents::account_env(agent, account_dir));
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
