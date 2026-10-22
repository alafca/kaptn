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
use crate::protocol::{Msg, Req};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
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
    /// Requests waiting for the user: id → (thread, the answer's way back).
    approvals: Mutex<HashMap<u64, (u64, tokio::sync::oneshot::Sender<bool>)>>,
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
    // Started outside the lock (the tick and every `kaptn` request take it); if another message
    // started one meanwhile, that one stays.
    if !st.captain.running.lock().unwrap().contains_key(&id) {
        let r = start(st, &thread, &s.captain_model).inspect_err(|e| log(st, id, json!({"type": "kaptn_exit", "ok": false, "error": e.to_string()})))?;
        let mut running = st.captain.running.lock().unwrap();
        match running.entry(id) {
            std::collections::hash_map::Entry::Vacant(e) => drop(e.insert(r)),
            std::collections::hash_map::Entry::Occupied(_) => {
                drop(running);
                end(r);
            }
        }
    }
    let agent = crate::agents::agent(&thread.agent).and_then(|a| a.headless.as_ref()).ok_or_else(|| anyhow::anyhow!("{} can't be the Captain", thread.agent))?;
    let message = format!("{}\n\n{text}", now_block(st));
    let line = agent.message.replace("{text}", &serde_json::to_string(&message)?);
    let stdin = {
        let mut running = st.captain.running.lock().unwrap();
        let r = running.get_mut(&id).ok_or_else(|| anyhow::anyhow!("the Captain ended as it started"))?;
        (r.busy, r.last) = (true, Instant::now());
        r.stdin.clone()
    };
    let mut stdin = stdin.lock().unwrap();
    stdin.write_all(format!("{line}\n").as_bytes())?;
    stdin.flush()?;
    Ok(thread)
}

/// Stops thread `id`'s agent (it's resumed by the next message); what it waited on the user for is
/// refused.
pub fn stop(st: &St, id: u64) {
    st.captain.approvals.lock().unwrap().retain(|_, (thread, _)| *thread != id);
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

/// Every second: an agent idle for IDLE ends.
pub fn tick(st: &St) {
    let idle: Vec<Running> = {
        let mut running = st.captain.running.lock().unwrap();
        let ids: Vec<u64> = running.iter().filter(|(_, r)| !r.busy && r.last.elapsed() >= IDLE).map(|(&id, _)| id).collect();
        ids.iter().filter_map(|id| running.remove(id)).collect()
    };
    idle.into_iter().for_each(end);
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
pub fn asks(st: &St, req: &Req) -> bool {
    let shell = |id: &u32| st.pane(*id).is_none_or(|p| p.agent.is_none());
    match req {
        Req::Send { id, .. } => shell(id),
        Req::Spawn(s) => s.agent.is_none(),
        Req::Kill { .. } | Req::WorktreeEnd { .. } | Req::FlowRun { .. } | Req::FlowSave { .. } | Req::RoleSave { .. } | Req::FlowDecide { .. } | Req::FlowMerge { .. } | Req::FlowStop { .. } | Req::Restart => true,
        _ => false,
    }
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

/// Holds request `req` from thread `thread`'s Captain until the user allows it (it's then done) or
/// doesn't. Its answer.
pub async fn approval(st: &Arc<St>, thread: u64, req: Req, by: Caller) -> Msg {
    let id = fresh_id();
    let (tx, rx) = tokio::sync::oneshot::channel();
    st.captain.approvals.lock().unwrap().insert(id, (thread, tx));
    log(st, thread, json!({"type": "kaptn_approval", "id": id, "what": describe(st, &req)}));
    if !rx.await.unwrap_or(false) {
        return Msg::error("the user said no");
    }
    match crate::engine::dispatch(st, req, by) {
        Answer::Now(m) => m,
        Answer::Later(f) => f.await,
    }
}

/// The user's answer to approval `id`.
pub fn decide(st: &St, id: u64, allow: bool) -> Msg {
    let Some((thread, tx)) = st.captain.approvals.lock().unwrap().remove(&id) else { return Msg::error("that isn't waiting any more") };
    // The Captain's command may have given up waiting meanwhile: then nothing happens.
    let heard = tx.send(allow).is_ok();
    log(st, thread, json!({"type": "kaptn_decided", "id": id, "allow": allow, "gone": !heard}));
    if heard { Msg::Ok } else { Msg::error("the Captain stopped waiting for that") }
}
