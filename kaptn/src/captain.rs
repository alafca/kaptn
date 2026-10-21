//! The Captain (Home): one of the user's agents, run headless in its own folder (`<state>/captain/`),
//! that runs kaptn for them through the `kaptn` command (skill/CAPTAIN.md). A conversation is a
//! thread. While one is going, its agent process takes the user's messages on stdin and prints its
//! events as JSON lines; those go to every window and into `<thread>.jsonl` (kaptn's own copy: the
//! chat reads back as it was). What it asks kaptn that destroys or publishes waits for the user to
//! allow it (`gated`): a card in the chat.
// ponytail: a policy, not a sandbox (as for panes, engine.rs `may_drive`): its tools are only `kaptn`,
// reading and the web, and reading daemon.json is denied, but a determined agent could get round that.
use crate::engine::{Answer, Caller, St};
use crate::protocol::{Msg, Req};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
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
    pub updated: i64,
}

/// A thread's agent while it runs.
struct Running {
    child: Child,
    stdin: ChildStdin,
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
    next_approval: AtomicU64,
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

/// Changes one thread (made by `make` if it's new), under the lock; the thread as it is now.
fn change(c: &Captain, id: u64, make: impl FnOnce() -> Thread, f: impl FnOnce(&mut Thread)) -> anyhow::Result<Thread> {
    let _g = c.changing.lock().unwrap();
    let mut all = threads();
    let at = all.iter().position(|t| t.id == id).unwrap_or_else(|| {
        all.push(make());
        all.len() - 1
    });
    f(&mut all[at]);
    let t = all[at].clone();
    crate::files::write_atomic(&dir().join("threads.json"), &serde_json::to_vec_pretty(&all)?)?;
    Ok(t)
}

/// A thread's events, as kaptn kept them (the last 5000).
pub fn events(id: u64) -> Vec<Value> {
    let text = std::fs::read_to_string(dir().join(format!("{id}.jsonl"))).unwrap_or_default();
    let all: Vec<Value> = text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    all[all.len().saturating_sub(5000)..].to_vec()
}

/// Keeps an event of thread `id` and tells every window.
fn log(st: &St, id: u64, event: Value) {
    let line = format!("{event}\n");
    let file = dir().join(format!("{id}.jsonl"));
    if let Err(e) = std::fs::OpenOptions::new().create(true).append(true).open(&file).and_then(|mut f| f.write_all(line.as_bytes())) {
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
    let thread = change(&st.captain, id, || Thread { id, title, agent: s.captain_agent.clone(), account, session: None, updated: now }, |t| t.updated = now)?;
    log(st, id, json!({"type": "kaptn_user", "text": text}));
    let mut running = st.captain.running.lock().unwrap();
    let r = match running.entry(id) {
        std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
        std::collections::hash_map::Entry::Vacant(e) => match start(st, &thread, &s.captain_model) {
            Ok(r) => e.insert(r),
            Err(err) => {
                drop(running);
                log(st, id, json!({"type": "kaptn_exit", "ok": false, "error": err.to_string()}));
                return Err(err);
            }
        },
    };
    let agent = crate::agents::agent(&thread.agent).and_then(|a| a.headless.as_ref()).ok_or_else(|| anyhow::anyhow!("{} can't be the Captain", thread.agent))?;
    let message = format!("{}\n\n{text}", now_block(st));
    let line = agent.message.replace("{text}", &serde_json::to_string(&message)?);
    r.stdin.write_all(format!("{line}\n").as_bytes())?;
    r.stdin.flush()?;
    (r.busy, r.last) = (true, Instant::now());
    Ok(thread)
}

/// Stops thread `id`'s agent (it's resumed by the next message).
pub fn stop(st: &St, id: u64) {
    if let Some(mut r) = st.captain.running.lock().unwrap().remove(&id) {
        let _ = r.child.kill();
        log(st, id, json!({"type": "kaptn_stopped"}));
    }
}

/// Every second: an agent idle for IDLE ends.
pub fn tick(st: &St) {
    let mut running = st.captain.running.lock().unwrap();
    running.retain(|_, r| {
        let keep = r.busy || r.last.elapsed() < IDLE;
        if !keep {
            let _ = r.child.kill();
        }
        keep
    });
}

/// Starts thread `t`'s agent in the Captain's folder, resuming its conversation if it has one.
fn start(st: &Arc<St>, t: &Thread, model: &str) -> anyhow::Result<Running> {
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
    let token = crate::lifecycle::secret();
    let mut cmd = Command::new(program);
    cmd.args(&args).current_dir(&home).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let (unset, set) = crate::pane::child_env();
    for k in unset {
        cmd.env_remove(k);
    }
    cmd.envs(set);
    cmd.envs(crate::agents::account_env(agent, account_dir));
    cmd.env("KAPTN_PANE_TOKEN", &token).env("KAPTN_PANE_DAEMON", crate::state_dir()).env("KAPTN_STATE_DIR", crate::state_dir()).env("KAPTN_CAPTAIN", "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console window of its own
    }
    let mut child = cmd.spawn()?;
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
    let (st2, id, tok) = (st.clone(), t.id, token.clone());
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
            heard(&st2, id, &event);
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
    Ok(Running { child, stdin, token, busy: false, last: Instant::now() })
}

/// What kaptn learns from an event: the agent's conversation (to resume), the end of a turn.
fn heard(st: &St, id: u64, event: &Value) {
    if let Some(s) = event["session_id"].as_str().filter(|s| crate::sessions::valid_id(s))
        && threads().iter().any(|t| t.id == id && t.session.as_deref() != Some(s))
    {
        let _ = change(&st.captain, id, || unreachable!(), |t| t.session = Some(s.into()));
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
        let name = w.name.clone().unwrap_or_else(|| Path::new(&w.path).file_name().map_or("home".into(), |n| n.to_string_lossy().into()));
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

/// Requests that destroy or publish: the Captain's wait for the user to allow them.
pub fn gated(req: &Req) -> bool {
    matches!(req, Req::Kill { .. } | Req::WorktreeEnd { .. } | Req::FlowDecide { .. } | Req::FlowMerge { .. } | Req::FlowStop { .. } | Req::SetSetting { .. } | Req::AddAccount { .. } | Req::RemoveAccount { .. } | Req::SetConfig { .. } | Req::Restart | Req::SwitchAccount { .. } | Req::MemorySave { .. })
}

/// What a gated request does, as the card says it.
fn describe(st: &St, req: &Req) -> String {
    let pane = |id: &u32| st.pane(*id).map_or_else(|| format!("pane {id}"), |p| format!("pane {id} ({})", p.title));
    match req {
        Req::Kill { id } => format!("Close {}", pane(id)),
        Req::WorktreeEnd { id, merge: true } => format!("Merge {}'s worktree into its repository, then delete it", pane(id)),
        Req::WorktreeEnd { id, merge: false } => format!("Delete {}'s worktree and its branch, with its work", pane(id)),
        Req::FlowDecide { run, node, approve, .. } => format!("{} step {node} of flow run {run}", if *approve { "Approve" } else { "Reject" }),
        Req::FlowMerge { run, merged } => format!("{} flow run {run}'s merge", if *merged { "Finish" } else { "Leave out" }),
        Req::FlowStop { run } => format!("Stop flow run {run}"),
        Req::SetSetting { key, value } => format!("Set kaptn's setting {key} to {value}"),
        Req::SwitchAccount { id, account } => format!("Move {} to account {account}", pane(id)),
        Req::MemorySave { path, .. } => format!("Save {}", path.display()),
        Req::Restart => "Restart kaptn".into(),
        _ => "Change kaptn's accounts or their settings".into(),
    }
}

/// Holds gated request `req` from thread `thread`'s Captain until the user allows it (it's then done
/// as theirs) or doesn't.
pub fn approval(st: &Arc<St>, thread: u64, req: Req, by: Caller) -> Answer {
    let id = st.captain.next_approval.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = tokio::sync::oneshot::channel();
    st.captain.approvals.lock().unwrap().insert(id, (thread, tx));
    log(st, thread, json!({"type": "kaptn_approval", "id": id, "what": describe(st, &req)}));
    let st = st.clone();
    Answer::Later(Box::pin(async move {
        if !rx.await.unwrap_or(false) {
            return Msg::error("the user said no");
        }
        match crate::engine::dispatch(&st, req, Caller { captain: None, ..by }) {
            Answer::Now(m) => m,
            Answer::Later(f) => f.await,
        }
    }))
}

/// The user's answer to approval `id`.
pub fn decide(st: &St, id: u64, allow: bool) -> Msg {
    let Some((thread, tx)) = st.captain.approvals.lock().unwrap().remove(&id) else { return Msg::error("that isn't waiting any more") };
    let _ = tx.send(allow);
    log(st, thread, json!({"type": "kaptn_decided", "id": id, "allow": allow}));
    Msg::Ok
}
