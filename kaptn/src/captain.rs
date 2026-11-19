//! The Captain (Home): one of the user's agents, run headless in its own folder (`<state>/captain/`),
//! that runs kaptn for them through the `kaptn` command (skill/CAPTAIN.md). A conversation is a
//! thread. Its agent takes a turn's message on stdin (one process taking message after message, or a
//! process a turn: `Proc`) and prints its events as JSON lines; those, as Claude's (`claude_like`), go to
//! every window and into `<thread>.jsonl` (kaptn's own copy: the chat reads back as it was). What it
//! asks kaptn that destroys or publishes waits for the user to allow it (`gate`): a card in the chat,
//! whichever agent it is.
// ponytail: a policy, not a sandbox (as for panes, engine.rs `may_drive`): its tools are only `kaptn`,
// reading and the web, and reading daemon.json is denied to Claude (Codex and opencode can't deny a
// read), but a determined agent could get round that.
use crate::engine::{Answer, Caller, St};
use crate::protocol::{Msg, Req, Target};
use crate::wake::Parent;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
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
    /// The model its turns run on (the one picked for its agent at its last message; none: the agent's own).
    #[serde(default)]
    pub model: Option<String>,
    pub updated: i64,
    /// Kept at the top of the window's list.
    #[serde(default)]
    pub pinned: bool,
}

/// A thread as the window lists it: how it is now too.
#[derive(Serialize)]
pub struct Listed {
    #[serde(flatten)]
    pub thread: Thread,
    /// On a turn, or a run of its own.
    pub working: bool,
    /// Its requests waiting for the user.
    pub asks: Vec<Asked>,
    /// Its last event (unix ms).
    pub active: i64,
}

/// A request waiting for the user, as Needs you lists it.
#[derive(Serialize)]
pub struct Asked {
    pub id: u64,
    pub what: String,
}

/// A thread that's going: its agent ran in the last IDLE, so news of what it started is a turn of
/// its own (else only in its chat, for the user's next message to carry).
struct Running {
    proc: Proc,
    /// On a turn: from its message to its end (a stream's `result`, a turn's process ending).
    on_turn: bool,
    /// Off a turn, its stream is on a run of its own (a background task it started finished). Shown
    /// as working, but a message doesn't wait for it: such a run may never say its result.
    // ponytail: the message's turn then ends on the next result, that run's or its own (a stream reads
    // its stdin in order, so the answer still comes, as a run of its own); results carry nothing to
    // tell them apart. Pair them by count if Claude's stream-json ever says which input a result answers.
    unprompted: bool,
    /// Its model changed during a turn: its stream ends before the next, which resumes on the new one.
    restart: bool,
    /// Messages that came during that turn: they go as the next.
    pending: Vec<String>,
    /// Since its last result: whether it started an agent, and whether the user allowed its plan
    /// (`may_start`). Kept until a result, not reset by a message: a run of its own's result may end
    /// a message's turn early (`unprompted`), and the plan holds for what it says after.
    started: bool,
    planned: bool,
    /// Signs its `kaptn` requests (as a pane's token does).
    token: String,
    /// The kinds of request it may make without asking ("Allow for this conversation"), read from
    /// its log when it started going.
    allowed: BTreeSet<Kind>,
    last: Instant,
}

/// A thread's agent process, as its `[headless]` runs it. Each is shared (`Slot`) with the thread
/// reading its events, which reaps it if it ends by itself.
enum Proc {
    /// None now: the next turn starts one, resuming the conversation.
    None,
    /// One that takes message after message on stdin (`message` in `[headless]`: Claude), so a turn
    /// costs no startup: a turn ends on its `result`. It ends when the thread stops going.
    Stream { child: Slot, stdin: Pipe },
    /// The turn's own (Codex, opencode: a run a message, the message its stdin): the turn ends when
    /// it exits.
    Turn(Slot),
}

type Slot = Arc<Mutex<Option<Child>>>;
type Pipe = Arc<Mutex<Box<dyn Write + Send>>>;

impl Proc {
    fn is(&self, slot: &Slot) -> bool {
        matches!(self, Proc::Stream { child: s, .. } | Proc::Turn(s) if Arc::ptr_eq(s, slot))
    }

    /// Ends its process now, if it has one (whoever reads its events then finds it gone).
    fn end(&mut self) {
        if let Proc::Stream { child: s, .. } | Proc::Turn(s) = std::mem::replace(self, Proc::None)
            && let Some(mut child) = s.lock().unwrap().take()
        {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Running {
    fn new(allowed: BTreeSet<Kind>) -> Running {
        Running { proc: Proc::None, on_turn: false, unprompted: false, restart: false, pending: vec![], started: false, planned: false, token: crate::lifecycle::secret(), allowed, last: Instant::now() }
    }

    /// On a turn, or on a run of its own.
    fn busy(&self) -> bool {
        self.on_turn || self.unprompted
    }

    /// Takes `message`: Some, a turn on it now; None, it's the next turn's (one is going).
    fn take(&mut self, message: String) -> Option<String> {
        self.last = Instant::now();
        if self.on_turn {
            self.pending.push(message);
            return None;
        }
        self.on_turn = true;
        Some(message)
    }

    /// Its turn (or run of its own) is over: what came meanwhile, as the next turn, if anything did.
    fn next(&mut self) -> Option<String> {
        (self.on_turn, self.unprompted, self.started, self.planned, self.last) = (false, false, false, false, Instant::now());
        let next = std::mem::take(&mut self.pending);
        (!next.is_empty()).then(|| next.join("\n\n")).and_then(|m| self.take(m))
    }

    /// Whether this turn may start an agent now (counted if so): its plan was allowed (or plans are,
    /// for the conversation), or it's the turn's first agent and read-only.
    // ponytail: read-only is the agent's own file rules; Claude's and opencode's shells can still
    // write. The free agent is policy, not a sandbox (as captain.rs's own tools are).
    fn may_start(&mut self, read_only: bool) -> bool {
        let may = self.planned || self.allowed.contains(&Kind::Plan) || (read_only && !self.started);
        self.started |= may;
        may
    }

    /// Process `slot` said a result: a stream's turn, or its run of its own, is over (a turn's own
    /// process's isn't until it exits). The next turn, if there's one.
    fn answered(&mut self, slot: &Slot) -> Option<String> {
        (self.busy() && matches!(&self.proc, Proc::Stream { child, .. } if Arc::ptr_eq(child, slot))).then(|| self.next()).flatten()
    }

    /// Process `slot` said something off a turn: a run of its own. Whether that's news.
    fn stirred(&mut self, slot: &Slot) -> bool {
        let new = !self.busy() && self.proc.is(slot);
        self.unprompted |= new;
        new
    }

    /// Process `slot` ended. If it's this thread's: whether it was on a turn (now over), and the next.
    fn ended(&mut self, slot: &Slot) -> (bool, Option<String>) {
        if !self.proc.is(slot) {
            return (false, None);
        }
        self.proc = Proc::None;
        (self.on_turn, if self.busy() { self.next() } else { None })
    }
}

#[derive(Default)]
pub struct Captain {
    /// One change to `threads.json` at a time.
    changing: Mutex<()>,
    running: Mutex<HashMap<u64, Running>>,
    /// Requests waiting for the user, by id.
    approvals: Mutex<HashMap<u64, Waiting>>,
    /// Threads deleted while the daemon runs: what still comes for one (its process's last events,
    /// a helper's news) isn't kept, so its log doesn't come back.
    deleted: Mutex<HashSet<u64>>,
}

/// A request waiting for the user: its thread, kind, what it does, and the answer's way back.
struct Waiting {
    thread: u64,
    kind: Kind,
    what: String,
    tx: tokio::sync::oneshot::Sender<Decision>,
}

/// The user's answer: allowed, or not (with what they want instead, if they said).
type Decision = Result<(), Option<String>>;

/// A kind of request the Captain asks the user about first (`gate`), as the card and the chat say
/// it: what "Allow for this conversation" allows. Logs keep it as said, older ones too.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum Kind {
    #[serde(rename = "type into a shell pane")]
    TypeIntoShell,
    #[serde(rename = "open a shell")]
    OpenShell,
    #[serde(rename = "close a pane")]
    ClosePane,
    #[serde(rename = "end a worktree")]
    EndWorktree,
    #[serde(rename = "archive a worktree")]
    Archive,
    #[serde(rename = "restore an archived worktree")]
    Restore,
    #[serde(rename = "forget an archived worktree")]
    ForgetArchived,
    #[serde(rename = "commit")]
    Commit,
    #[serde(rename = "push")]
    Push,
    #[serde(rename = "open a PR")]
    OpenPr,
    #[serde(rename = "run a flow")]
    RunFlow,
    #[serde(rename = "save a flow")]
    SaveFlow,
    #[serde(rename = "save a role")]
    SaveRole,
    #[serde(rename = "decide a flow step")]
    DecideStep,
    #[serde(rename = "finish a flow's merge")]
    FinishMerge,
    #[serde(rename = "stop a flow")]
    StopFlow,
    #[serde(rename = "restart kaptn")]
    Restart,
    #[serde(rename = "start agents on a plan")]
    Plan,
    #[serde(rename = "set up or change a watch")]
    Watch,
}

/// A thread stops going after this long without a turn.
const IDLE: Duration = Duration::from_secs(15 * 60);

fn dir() -> PathBuf {
    crate::state_dir().join("captain")
}

pub fn threads() -> Vec<Thread> {
    threads_in(&dir())
}

fn threads_in(dir: &Path) -> Vec<Thread> {
    let mut t = stored(dir).unwrap_or_else(|e| (eprintln!("{e}"), vec![]).1);
    t.sort_by_key(|t| std::cmp::Reverse(t.updated));
    t
}

/// The threads as kept; an Err when the file can't be read, so a change never writes over it
/// (one that doesn't parse is set aside, `read_state`).
fn stored(dir: &Path) -> anyhow::Result<Vec<Thread>> {
    Ok(crate::files::read_state(&dir.join("threads.json"))?.unwrap_or_default())
}

/// The threads as the window lists them (read from disk first: the locks are the tick's and every
/// `kaptn` request's).
pub fn listed(st: &St) -> Vec<Listed> {
    let mtime = |id: u64| std::fs::metadata(dir().join(format!("{id}.jsonl"))).and_then(|m| m.modified()).ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_millis() as i64);
    let threads: Vec<(i64, Thread)> = threads().into_iter().map(|t| (mtime(t.id).unwrap_or(t.updated), t)).collect();
    let running = st.captain.running.lock().unwrap();
    let approvals = st.captain.approvals.lock().unwrap();
    let asks = |id: u64| {
        let mut asks: Vec<(&u64, &Waiting)> = approvals.iter().filter(|(_, w)| w.thread == id).collect();
        asks.sort_by_key(|(id, _)| **id);
        asks.into_iter().map(|(&id, w)| Asked { id, what: w.what.clone() }).collect()
    };
    threads.into_iter().map(|(active, t)| Listed { working: running.get(&t.id).is_some_and(Running::busy), asks: asks(t.id), active, thread: t }).collect()
}

/// Every window hears how the threads are now (one went on or off a turn, asks or got its answer).
fn tell_threads(st: &St) {
    st.emit(0, &Msg::CaptainThreads { threads: listed(st) });
}

/// Changes one thread (`new`, if it isn't there yet), under the lock; the thread as it is now.
fn change(c: &Captain, id: u64, new: Option<Thread>, f: impl FnOnce(&mut Thread)) -> anyhow::Result<Thread> {
    let _g = c.changing.lock().unwrap();
    change_in(&dir(), id, new, f)
}

fn change_in(dir: &Path, id: u64, new: Option<Thread>, f: impl FnOnce(&mut Thread)) -> anyhow::Result<Thread> {
    let mut all = stored(dir)?;
    let at = match (all.iter().position(|t| t.id == id), new) {
        (Some(at), _) => at,
        (None, Some(t)) => (all.push(t), all.len() - 1).1,
        (None, None) => anyhow::bail!("no conversation {id}"),
    };
    f(&mut all[at]);
    let t = all[at].clone();
    std::fs::create_dir_all(dir)?;
    crate::files::write_atomic(&dir.join("threads.json"), &serde_json::to_vec_pretty(&all)?)?;
    Ok(t)
}

/// Thread `id` gone from `dir`: from the list, and its log.
fn remove_in(dir: &Path, id: u64) -> anyhow::Result<()> {
    let all: Vec<Thread> = stored(dir)?.into_iter().filter(|t| t.id != id).collect();
    crate::files::write_atomic(&dir.join("threads.json"), &serde_json::to_vec_pretty(&all)?)?;
    match std::fs::remove_file(dir.join(format!("{id}.jsonl"))) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// A thread's title as typed: its first line, shortened; none if that's blank.
fn title_of(text: &str) -> Option<String> {
    let line = text.trim().lines().next().unwrap_or_default().trim();
    (!line.is_empty()).then(|| line.chars().take(80).collect())
}

/// Thread `id` renamed (`title`), or pinned or unpinned.
pub fn edit(st: &St, id: u64, title: Option<String>, pinned: Option<bool>) -> anyhow::Result<Thread> {
    let title = match title {
        Some(t) => Some(title_of(&t).ok_or_else(|| anyhow::anyhow!("a chat needs a name"))?),
        None => None,
    };
    change(&st.captain, id, None, |t| {
        t.title = title.unwrap_or(std::mem::take(&mut t.title));
        t.pinned = pinned.unwrap_or(t.pinned);
    })
}

/// Thread `id` deleted: its agent stopped, its helpers' news dropped, then its chat gone.
pub fn delete(st: &St, id: u64) -> anyhow::Result<()> {
    stop(st, id);
    st.captain.deleted.lock().unwrap().insert(id);
    st.news.lock().unwrap().remove(&Parent::Thread(id));
    let gone = {
        let _g = st.captain.changing.lock().unwrap();
        remove_in(&dir(), id)
    };
    tell_threads(st);
    gone
}

/// Thread `id`'s events as kaptn kept them (the last 5000).
// ponytail: the whole file is read each time; trim it if threads get that long.
fn kept(id: u64) -> Vec<Value> {
    kept_of(id, &[])
}

/// Those of the types in `types` only (none: all), the others not parsed: kaptn's own events are a
/// few among the agent's many (`log` writes them compact, `"type":"…"` as written here).
fn kept_of(id: u64, types: &[&str]) -> Vec<Value> {
    kept_in(&std::fs::read_to_string(dir().join(format!("{id}.jsonl"))).unwrap_or_default(), types)
}

fn kept_in(text: &str, types: &[&str]) -> Vec<Value> {
    let lines: Vec<&str> = text.lines().collect();
    let marks: Vec<String> = types.iter().map(|t| format!("\"type\":\"{t}\"")).collect();
    let wanted = |l: &&&str| marks.is_empty() || marks.iter().any(|m| l.contains(m.as_str()));
    lines[lines.len().saturating_sub(5000)..].iter().filter(wanted).filter_map(|l| serde_json::from_str(l).ok()).collect()
}

/// The kinds of request a thread's log says it may make without asking. A kind kaptn no longer has
/// is left out.
fn allowed(events: &[Value]) -> BTreeSet<Kind> {
    let mut kinds = BTreeSet::new();
    for e in events {
        let Ok(kind) = Kind::deserialize(&e["kind"]) else { continue };
        match e["type"].as_str() {
            Some("kaptn_decided") if e["always"] == true => drop(kinds.insert(kind)),
            Some("kaptn_revoked") => drop(kinds.remove(&kind)),
            _ => {}
        }
    }
    kinds
}

/// Thread `id` as the window reads it back: its events (a request it asked about that nothing waits
/// on any more, as kaptn restarted or the Captain stopped, marked gone) and what it may do unasked.
pub fn log_of(st: &St, id: u64) -> Msg {
    let mut events = kept(id);
    let waiting = st.captain.approvals.lock().unwrap();
    let decided: Vec<Value> = events.iter().filter(|e| e["type"] == "kaptn_decided").map(|e| e["id"].clone()).collect();
    let gone: Vec<Value> = events.iter().filter(|e| e["type"] == "kaptn_approval" && !decided.contains(&e["id"]) && !e["id"].as_u64().is_some_and(|a| waiting.contains_key(&a))).map(|e| e["id"].clone()).collect();
    events.extend(gone.into_iter().map(|a| json!({"type": "kaptn_decided", "id": a, "gone": true})));
    Msg::CaptainLog { thread: id, allowed: allowed(&events), events }
}

/// News thread `id` wasn't sent since the user's last message (it wasn't going): the last few, for
/// their next message to carry.
fn missed(id: u64) -> Option<String> {
    let events = kept_of(id, &["kaptn_user", "kaptn_news"]);
    let since = events.iter().rposition(|e| e["type"] == "kaptn_user").map_or(0, |i| i + 1);
    let news: Vec<&str> = events[since..].iter().filter(|e| e["type"] == "kaptn_news" && e["sent"] == false).filter_map(|e| e["text"].as_str()).collect();
    (!news.is_empty()).then(|| news[news.len().saturating_sub(10)..].join("\n"))
}

/// A helper the thread started (`kaptn pane spawn`): its chat lists it under the turn, with its state.
pub fn helper_started(st: &St, thread: u64, pane: u32, name: &str) {
    log(st, thread, json!({"type": "kaptn_helper", "pane": pane, "name": name}));
}

/// Keeps an event of thread `id`, stamped with when (unix ms, for the chat's times), and tells every
/// window. Nothing, for a thread deleted.
fn log(st: &St, id: u64, mut event: Value) {
    if st.captain.deleted.lock().unwrap().contains(&id) {
        return;
    }
    if let Some(e) = event.as_object_mut() {
        e.insert("at".into(), json!(crate::resume::now_ms()));
    }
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
    let now = crate::resume::now_ms();
    let id = id.unwrap_or(now as u64);
    let thread = touch(st, &s, new_thread(&s, id, title_of(text).unwrap_or_default(), now), now)?;
    // News it missed while it wasn't going comes first, so it knows; then what the message's mentions
    // stand for. The chat keeps the message as typed, once it went (if it isn't sent, the news is
    // still missed).
    let message = [missed(id), mentions(st, text), Some(text.to_string())].into_iter().flatten().collect::<Vec<_>>().join("\n\n");
    deliver(st, id, message)?;
    log(st, id, json!({"type": "kaptn_user", "text": text}));
    Ok(thread)
}

/// A thread made now: the Captain's agent and account as set (its model is set as it's sent to).
fn new_thread(s: &crate::settings::Settings, id: u64, title: String, now: i64) -> Thread {
    let account = Some(s.captain(&s.captain_agent).account).filter(|a| !a.is_empty());
    Thread { id, title, agent: s.captain_agent.clone(), account, session: None, model: None, updated: now, pinned: false }
}

/// Thread `new.id`, made as `new` if it isn't there, about to have a turn: it keeps its agent and
/// account; its model is the one picked for that agent now. Another one: its stream ends before its
/// next turn (`write`), which resumes the conversation on it.
fn touch(st: &St, s: &crate::settings::Settings, new: Thread, now: i64) -> anyhow::Result<Thread> {
    let (id, mut was) = (new.id, None);
    let model = |agent: &str| Some(s.captain(agent).model).filter(|m| !m.is_empty());
    let thread = change(&st.captain, id, Some(new), |t| (t.updated, was) = (now, Some(std::mem::replace(&mut t.model, model(&t.agent)))))?;
    if was.is_some_and(|m| m != thread.model)
        && let Some(r) = st.captain.running.lock().unwrap().get_mut(&id)
    {
        r.restart = true;
    }
    Ok(thread)
}

/// A watch's chat (watches.rs) for a run now: `thread`, or a new one titled `title` (none, or it
/// was deleted). Its id.
pub fn watch_chat(st: &Arc<St>, thread: Option<u64>, title: &str) -> anyhow::Result<u64> {
    let now = crate::resume::now_ms();
    let id = thread.filter(|id| threads().iter().any(|t| t.id == *id)).unwrap_or_else(fresh_id);
    let s = st.settings.lock().unwrap().clone();
    touch(st, &s, new_thread(&s, id, title.into(), now), now)?;
    tell_threads(st);
    Ok(id)
}

/// A watch's turn on `text` in its chat `id`, after news it missed; the chat shows it as kaptn's news.
pub fn watch_turn(st: &Arc<St>, id: u64, text: String) -> anyhow::Result<()> {
    deliver(st, id, [missed(id), Some(text.clone())].into_iter().flatten().collect::<Vec<_>>().join("\n\n"))?;
    log(st, id, json!({"type": "kaptn_news", "text": text, "sent": true}));
    Ok(())
}

/// Whether the Captain's account (as set for new chats) has used 90% or more of a usage limit that
/// hasn't reset yet, as its agent last said (watches wait while it has).
pub fn nearly_out(st: &St) -> bool {
    let s = st.settings.lock().unwrap().clone();
    let (Some(agent), now) = (crate::agents::agent(&s.captain_agent), crate::resume::now()) else { return false };
    let Ok(acct) = crate::engine::pick_account(st, &agent.id, Some(s.captain(&agent.id).account).filter(|a| !a.is_empty()).as_deref()) else { return false };
    let dir = acct.as_ref().and_then(|a| st.accounts.config_dir(a)).unwrap_or_else(|| crate::agents::expand(&agent.default_dir));
    crate::usage::limits(agent.store, &dir, &crate::state_dir()).iter().any(|l| l.used_percent >= 90.0 && l.resets_at.is_none_or(|r| r > now))
}

/// What the `@` mentions in `text` stand for (`@in2ai` a group, `@api` a project by its folder's
/// name, `@pane 4`), as a line for the Captain. None: it mentions nothing kaptn knows.
fn mentions(st: &St, text: &str) -> Option<String> {
    if !may_mention(text) {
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
        // Issues are the dev edition's.
        for m in issue_mentions(text, &name, &p.path).into_iter().filter(|_| crate::DEV) {
            if !known.contains(&m) {
                known.push(m);
            }
        }
        known.push((name, format!("{}{groups}", p.path)));
    }
    for p in st.all_panes().iter().filter(|p| !p.login) {
        known.push((format!("pane {}", p.id), pane_line(p)));
    }
    expand(text, &known)
}

/// `@<project>#12` in `text`: issue 12 of that project's repository, and how to read it or put an
/// agent on it.
fn issue_mentions(text: &str, name: &str, path: &str) -> Vec<(String, String)> {
    let (lower, at) = (text.to_ascii_lowercase(), format!("@{}#", name.to_ascii_lowercase()));
    let numbers = lower.match_indices(&at).map(|(i, m)| text[i + m.len()..].chars().take_while(char::is_ascii_digit).collect::<String>());
    let what = |n: &str| format!("issue #{n} of the repository in {path} (`kaptn home issue {n} --folder \"{path}\"` shows it; `kaptn pane spawn --issue {n} --cwd \"{path}\" --agent <agent>` puts an agent on it)");
    numbers.filter(|n| !n.is_empty()).map(|n| (format!("{name}#{n}"), what(&n))).collect()
}

/// A pane as the Captain reads of it: `pane 4: needs, asking: …, claude "fix" in C:\w`.
fn pane_line(p: &crate::pane::Pane) -> String {
    let state = format!("{:?}", p.state()).to_lowercase();
    let asking = p.asking().map_or_else(String::new, |a| format!(", asking: {a}"));
    format!("pane {}: {state}{asking}, {} \"{}\" in {}", p.id, p.agent.as_ref().map_or("shell", |(a, _)| a), p.title, p.cwd.lock().unwrap())
}

/// `text` has an `@` starting a word (not none, not only in an email): it may mention something.
fn may_mention(text: &str) -> bool {
    text.match_indices('@').any(|(i, _)| !text[..i].chars().next_back().is_some_and(word) && text[i + 1..].chars().next().is_some_and(word))
}

/// A character of a name (`@in2ai`, `@ASM2-client`).
fn word(c: char) -> bool {
    c.is_alphanumeric() || c == '-' || c == '_'
}

/// The `[context]` line for the names (`known`: each with what it stands for) `text` mentions.
fn expand(text: &str, known: &[(String, String)]) -> Option<String> {
    let found: Vec<String> = known.iter().filter(|(name, _)| !name.is_empty() && mentioned(text, name)).map(|(name, what)| format!("@{name} = {what}")).collect();
    (!found.is_empty()).then(|| format!("[context] {}", found.join("; ")))
}

/// `text` has `@name` as a word of its own (not in an email, nor the start of a longer name), any case.
fn mentioned(text: &str, name: &str) -> bool {
    // ASCII lowercase keeps every byte where it was, so the indices stay good for `text`.
    let (lower, at) = (text.to_ascii_lowercase(), format!("@{}", name.to_ascii_lowercase()));
    lower.match_indices(&at).any(|(i, m)| !text[..i].chars().next_back().is_some_and(word) && !text[i + m.len()..].chars().next().is_some_and(word))
}

/// Gives thread `id`'s agent `message`: a turn now, or the next one if it's busy.
fn deliver(st: &Arc<St>, id: u64, message: String) -> anyhow::Result<()> {
    // A thread that wasn't going starts with what its log allows (read outside the lock, which the
    // tick and every `kaptn` request take).
    let fresh = (!st.captain.running.lock().unwrap().contains_key(&id)).then(|| allowed(&kept_of(id, &["kaptn_decided", "kaptn_revoked"])));
    let now = st.captain.running.lock().unwrap().entry(id).or_insert_with(|| Running::new(fresh.unwrap_or_default())).take(message);
    let Some(message) = now else { return Ok(()) };
    tell_threads(st);
    turn(st, id, message)
}

/// Stops thread `id`'s agent (the next message resumes its conversation); what it waited on the
/// user for is refused, and what was waiting to go to it is kept for the next message to carry.
pub fn stop(st: &St, id: u64) {
    st.captain.approvals.lock().unwrap().retain(|_, w| w.thread != id);
    // Its helpers still at work stop with it (closed); those done stay, with what they found.
    let busy = |p: &crate::pane::Pane| matches!(p.state(), crate::protocol::PaneState::Working | crate::protocol::PaneState::Needs);
    for p in st.all_panes().iter().filter(|p| p.parent_thread() == Some(id) && busy(p)) {
        crate::layout::close_tab_of(st, p.id);
        p.kill();
    }
    let Some(mut r) = st.captain.running.lock().unwrap().remove(&id) else { return };
    r.proc.end();
    log(st, id, json!({"type": "kaptn_stopped"}));
    if let Some(text) = undelivered(&r.pending) {
        log(st, id, json!({"type": "kaptn_news", "text": text, "sent": false}));
    }
    tell_threads(st);
}

/// What was waiting for the turn a stop ended, as news (`missed`): the chat shows it wasn't read, and
/// the user's next message carries it, rather than it going on by itself.
fn undelivered(pending: &[String]) -> Option<String> {
    (!pending.is_empty()).then(|| format!("[kaptn] You were stopped before these reached you; the user's next message says whether they still stand:\n\n{}", pending.join("\n\n")))
}

/// Every second: a thread idle for IDLE stops going, and its process (a stream's) ends; the next
/// message resumes its conversation.
pub fn tick(st: &St) {
    let mut running = st.captain.running.lock().unwrap();
    let idle: Vec<u64> = running.iter().filter(|(_, r)| !r.busy() && r.last.elapsed() >= IDLE).map(|(&id, _)| id).collect();
    let mut idle: Vec<Running> = idle.iter().filter_map(|id| running.remove(id)).collect();
    drop(running);
    idle.iter_mut().for_each(|r| r.proc.end());
}

/// Whether thread `id` is busy (its news waits for the end of that, wake.rs).
pub fn busy(st: &St, id: u64) -> bool {
    st.captain.running.lock().unwrap().get(&id).is_some_and(Running::busy)
}

/// News for thread `id` (wake.rs): a turn of its own if the thread is going, else only in its chat,
/// and the user's next message carries it (`missed`).
pub fn hear(st: &Arc<St>, id: u64, text: String) {
    let going = st.captain.running.lock().unwrap().contains_key(&id);
    let sent = going && deliver(st, id, text.clone()).inspect_err(|e| eprintln!("captain {id}: news: {e}")).is_ok();
    log(st, id, json!({"type": "kaptn_news", "text": text, "sent": sent}));
}

/// Thread `id`'s turn (taken: `on_turn`) on `message`: written to its stream's stdin, or to a
/// process started for it, which resumes its conversation. If it can't be, the turn is over.
fn turn(st: &Arc<St>, id: u64, message: String) -> anyhow::Result<()> {
    write(st, id, message).inspect_err(|e| {
        log(st, id, json!({"type": "kaptn_exit", "ok": false, "error": e.to_string()}));
        let next = st.captain.running.lock().unwrap().get_mut(&id).and_then(Running::next);
        go_on(st, id, next);
    })
}

/// A turn is over: the windows hear so, and the turn after it goes, if one came for it meanwhile
/// (marked in the chat: it's working).
fn go_on(st: &Arc<St>, id: u64, next: Option<String>) {
    tell_threads(st);
    if let Some(message) = next {
        log(st, id, json!({"type": "kaptn_turn"}));
        let _ = turn(st, id, message);
    }
}

fn write(st: &Arc<St>, id: u64, message: String) -> anyhow::Result<()> {
    let t = threads().into_iter().find(|t| t.id == id).ok_or_else(|| anyhow::anyhow!("no conversation {id}"))?;
    let h = crate::agents::agent(&t.agent).and_then(|a| a.headless.clone()).ok_or_else(|| anyhow::anyhow!("{} can't be the Captain", t.agent))?;
    let text = format!("{}\n\n{message}", now_block(st));
    let input = match &h.message {
        Some(m) => format!("{}\n", m.replace("{text}", &serde_json::to_string(&text)?)),
        None => text,
    };
    let stdin = ensure_process(st, &t, &h)?;
    // Its own thread: a pipe holds only so much until the agent reads it. A turn's own process has
    // its stdin closed once written (that's its whole message); a stream's stays open for the next.
    // If it can't be written, the process is gone, and its end ends the turn.
    std::thread::spawn(move || {
        let mut stdin = stdin.lock().unwrap();
        drop(stdin.write_all(input.as_bytes()).and_then(|()| stdin.flush()));
    });
    Ok(())
}

/// Thread `t`'s stream's stdin (ended first if its model changed), or a process started for its turn.
fn ensure_process(st: &Arc<St>, t: &Thread, h: &crate::agents::Headless) -> anyhow::Result<Pipe> {
    let (stream, token) = {
        let mut running = st.captain.running.lock().unwrap();
        let r = running.get_mut(&t.id).ok_or_else(|| anyhow::anyhow!("the Captain was stopped"))?;
        if std::mem::take(&mut r.restart) {
            r.proc.end();
        }
        (if let Proc::Stream { stdin, .. } = &r.proc { Some(stdin.clone()) } else { None }, r.token.clone())
    };
    if let Some(stdin) = stream {
        return Ok(stdin);
    }
    let (child, stdin) = spawn(st, t, h, &token)?;
    let mut proc = if h.message.is_some() { Proc::Stream { child, stdin: stdin.clone() } } else { Proc::Turn(child) };
    match st.captain.running.lock().unwrap().get_mut(&t.id) {
        Some(r) => r.proc = proc,
        None => proc.end(), // stopped meanwhile
    }
    Ok(stdin)
}

/// Starts thread `t`'s agent process, signing with `token`; its events go to the thread as they come.
/// The process and its stdin.
fn spawn(st: &Arc<St>, t: &Thread, h: &crate::agents::Headless, token: &str) -> anyhow::Result<(Slot, Pipe)> {
    let mut child = command(st, t, token)?.spawn()?;
    let (stdin, stdout, stderr) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let slot = Slot::new(Mutex::new(Some(child)));
    let said: Arc<Said> = Default::default();
    let said2 = said.clone();
    std::thread::spawn(move || BufReader::new(stderr).lines().map_while(Result::ok).for_each(|l| said2.keep(l)));
    let (st, reaped, id, events, mut session) = (st.clone(), slot.clone(), t.id, h.events, t.session.clone());
    std::thread::spawn(move || {
        let mut answered = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                said.keep(line);
                continue;
            };
            for mut event in claude_like(events, event) {
                mark_denied(&mut event);
                answered |= event["type"] == "result";
                heard(&st, id, &event, &mut session);
                let kind = event["type"].clone();
                log(&st, id, event);
                after(&st, id, &reaped, &kind);
            }
        }
        exited(&st, id, &reaped, answered, &said);
    });
    Ok((slot, Arc::new(Mutex::new(Box::new(stdin)))))
}

/// What an event of thread `id`'s process (in `slot`) of type `kind` changes: a result ends a turn
/// (or a run of its own); the agent saying something off a turn starts a run of its own.
fn after(st: &Arc<St>, id: u64, slot: &Slot, kind: &Value) {
    let mut running = st.captain.running.lock().unwrap();
    let Some(r) = running.get_mut(&id) else { return };
    if kind == "result" {
        let next = r.answered(slot);
        drop(running);
        go_on(st, id, next);
    } else if kind == "assistant" && r.stirred(slot) {
        drop(running);
        tell_threads(st);
    }
}

/// An agent process's last lines that aren't events (stderr, and what else it prints): why it
/// failed, if it does.
#[derive(Default)]
struct Said(Mutex<VecDeque<String>>);

impl Said {
    fn keep(&self, line: String) {
        let mut s = self.0.lock().unwrap();
        s.push_back(line);
        if s.len() > 20 {
            s.pop_front();
        }
    }
}

/// Thread `id`'s agent process (in `slot`) ended its output: a turn's done, it failed, or it was
/// stopped (whoever stopped it took it from `slot` and reaped it). `answered`: it said a result.
fn exited(st: &Arc<St>, id: u64, slot: &Slot, answered: bool, said: &Said) {
    let Some(mut child) = slot.lock().unwrap().take() else { return };
    let ok = child.wait().is_ok_and(|s| s.success());
    let (on_turn, next) = st.captain.running.lock().unwrap().get_mut(&id).map_or((false, None), |r| r.ended(slot));
    if !ok {
        let error = said.0.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n");
        log(st, id, json!({"type": "kaptn_exit", "ok": false, "error": error}));
    } else if on_turn && !answered {
        // opencode doesn't say its turn is done: it is when it exits.
        log(st, id, json!({"type": "result", "subtype": "success"}));
    }
    go_on(st, id, next);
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
fn command(st: &St, t: &Thread, token: &str) -> anyhow::Result<Command> {
    let agent = crate::agents::agent(&t.agent).ok_or_else(|| anyhow::anyhow!("unknown agent {}", t.agent))?;
    let h = agent.headless.as_ref().ok_or_else(|| anyhow::anyhow!("{} can't be the Captain", agent.name))?;
    let acct = crate::engine::pick_account(st, &agent.id, t.account.as_deref())?;
    let account_dir = acct.as_ref().and_then(|a| st.accounts.config_dir(a));
    let config = account_dir.clone().unwrap_or_else(|| crate::agents::expand(&agent.default_dir));
    let home = dir();
    std::fs::create_dir_all(&home)?;
    crate::files::write_atomic(&home.join(&h.instructions), crate::edition(include_str!("../../skill/CAPTAIN.md")).as_bytes())?;
    let settings = h.settings.as_ref().map(|(file, _)| home.join(file)).unwrap_or_default();
    if let Some((_, text)) = &h.settings {
        crate::files::write_atomic(&settings, text.replace("{state}", &crate::agents::root_glob(&crate::state_dir())).as_bytes())?;
    }
    let program = which::which(&agent.cmd[0]).map_err(|_| anyhow::anyhow!("{} isn't installed, or isn't on PATH", agent.cmd[0]))?;
    let mut args: Vec<String> = agent.cmd[1..].iter().cloned().chain(h.args.iter().map(|a| a.replace("{settings}", &settings.to_string_lossy()))).collect();
    if let Some(model) = t.model.as_deref().filter(|m| !m.is_empty()) {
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
/// knows).
fn heard(st: &St, id: u64, event: &Value, session: &mut Option<String>) {
    if let Some(s) = event["session_id"].as_str().filter(|s| crate::sessions::valid_id(s) && session.as_deref() != Some(*s)) {
        *session = Some(s.into());
        let _ = change(&st.captain, id, None, |t| t.session = Some(s.into()));
    }
}

/// kaptn as it is now, at the top of each message: the Captain needn't ask for it.
fn now_block(st: &St) -> String {
    let l = st.layout.lock().unwrap().layout.clone();
    let mut out = vec!["<kaptn-now>".to_string(), "Workspaces:".into()];
    for w in &l.workspaces {
        out.push(format!("- {}: {}{}", w.display_name(), if w.path.is_empty() { "~" } else { &w.path }, if w.id == l.workspace { " (the user is here)" } else { "" }));
    }
    let mut panes = st.all_panes();
    panes.sort_by_key(|p| p.id);
    out.push(if panes.iter().any(|p| !p.login) { "Panes:".into() } else { "Panes: none".into() });
    out.extend(panes.iter().filter(|p| !p.login).map(|p| format!("- {}", pane_line(p))));
    out.push("</kaptn-now>".into());
    out.join("\n")
}

/// What the Captain may do only once the user allows it: what destroys, publishes, or runs commands
/// of its own choosing (typing into a shell, opening one, a flow's checks). Typing into an agent's
/// pane, or giving an agent a task, doesn't ask: that agent asks the user before acting itself.
/// If it asks: the kind of request it is (what "Allow for this conversation" allows), and what it
/// does, as the card says it.
fn gate(st: &St, req: &Req) -> Option<(Kind, String)> {
    match req {
        Req::Send { .. } | Req::Spawn(_) | Req::Kill { .. } => describe_pane(st, req),
        Req::WorktreeEnd { .. } | Req::Commit { .. } | Req::Push { .. } | Req::PrCreate { .. } => describe_ship(st, req),
        Req::Archive { .. } | Req::Restore { .. } | Req::ArchivedRemove { .. } => describe_archive(st, req),
        Req::Restart => Some((Kind::Restart, "Restart kaptn".into())),
        Req::WatchAdd { text, every, at } => Some((Kind::Watch, format!("Watch {}: {}", crate::watches::when(*every, *at), text.trim()))),
        // Pausing one asks nothing: it only stops it.
        Req::WatchSet { id, paused, remove } if *remove || *paused == Some(false) => Some((Kind::Watch, format!("{} watch {}", if *remove { "Delete" } else { "Resume" }, watch_called(*id)))),
        Req::Plan { steps } => Some((Kind::Plan, steps.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| format!("- {s}")).collect::<Vec<_>>().join("\n"))),
        _ => describe_flow(req),
    }
}

/// Typing into a shell, opening one, closing a pane.
fn describe_pane(st: &St, req: &Req) -> Option<(Kind, String)> {
    let shell = |id: &u32| st.pane(*id).is_none_or(|p| p.agent.is_none());
    Some(match req {
        Req::Send { id, text, .. } if shell(id) => (Kind::TypeIntoShell, format!("Type into {}: {text}", pane_called(st, *id))),
        Req::Spawn(s) if s.agent.is_none() => (Kind::OpenShell, format!("Open a shell in {}{}", s.cwd.as_deref().unwrap_or("its folder"), s.cmd.as_ref().map_or_else(String::new, |c| format!(", running {}", c.join(" "))))),
        Req::Kill { id } => (Kind::ClosePane, format!("Close {}", pane_called(st, *id))),
        _ => return None,
    })
}

/// A worktree's work merged or deleted, committed, pushed, or opened as a pull request.
fn describe_ship(st: &St, req: &Req) -> Option<(Kind, String)> {
    // The branch a push publishes, by name when kaptn knows it.
    let branch = |of: &Target| match of {
        Target::Pane(id) => st.pane(*id).and_then(|p| p.tree.as_ref().map(|t| format!("branch {} of {}", t.branch, pane_called(st, *id)))),
        Target::Path(_) => None,
    };
    Some(match req {
        Req::WorktreeEnd { of, merge: true } => (Kind::EndWorktree, format!("Merge {} into its repository, then delete it", tree_called(st, of))),
        Req::WorktreeEnd { of, .. } => (Kind::EndWorktree, format!("Delete {} and its branch, with its work", tree_called(st, of))),
        Req::Commit { of, message } => (Kind::Commit, format!("Commit what changed in {}, as you: {message}", tree_called(st, of))),
        Req::Push { of } => (Kind::Push, format!("Push {} to origin", branch(of).unwrap_or_else(|| format!("the branch of {}", tree_called(st, of))))),
        Req::PrCreate { of, title, .. } => (Kind::OpenPr, format!("Open a pull request of the branch of {}{}", tree_called(st, of), said_if(!title.trim().is_empty(), format!(": {title}")))),
        _ => return None,
    })
}

/// A worktree archived, restored, or taken off the archived list.
fn describe_archive(st: &St, req: &Req) -> Option<(Kind, String)> {
    let archived = |at: &i64| crate::archive::list().into_iter().find(|a| a.at == *at).map_or_else(|| at.to_string(), |a| format!("{} of {}", a.tree.branch, a.tree.repo.display()));
    Some(match req {
        Req::Archive { of } => (Kind::Archive, format!("Archive {}: close its pane, delete its folder and branch, with what isn't pushed", tree_called(st, of))),
        Req::Restore { at } => (Kind::Restore, format!("Restore the archived worktree {} and open its agent", archived(at))),
        Req::ArchivedRemove { at } => (Kind::ForgetArchived, format!("Take the archived worktree {} off the list", archived(at))),
        _ => return None,
    })
}

/// A flow run, saved, or its run decided, merged or stopped; a role saved.
fn describe_flow(req: &Req) -> Option<(Kind, String)> {
    Some(match req {
        Req::FlowRun { flow, cwd, set, .. } => (Kind::RunFlow, format!("Run flow {flow} in {cwd}{}", said_if(!set.is_empty(), format!(", with {}", set.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(", "))))),
        Req::FlowSave { name, .. } => (Kind::SaveFlow, format!("Save flow {name}")),
        Req::RoleSave { name, .. } => (Kind::SaveRole, format!("Save role {name}")),
        Req::FlowDecide { run, node, approve, .. } => (Kind::DecideStep, format!("{} step {node} of flow run {run}", if *approve { "Approve" } else { "Reject" })),
        Req::FlowMerge { run, merged } => (Kind::FinishMerge, format!("{} flow run {run}'s merge", if *merged { "Finish" } else { "Leave out" })),
        Req::FlowStop { run } => (Kind::StopFlow, format!("Stop flow run {run}")),
        _ => return None,
    })
}

/// `s` when `some`, else nothing.
fn said_if(some: bool, s: String) -> String {
    if some { s } else { String::new() }
}

/// Watch `id` as a card names it: its number and what it does.
fn watch_called(id: u64) -> String {
    crate::watches::list().into_iter().find(|w| w.id == id).map_or_else(|| id.to_string(), |w| format!("\"{}\"", w.text))
}

/// Pane `id` as a card names it: "pane 4 (Codex · review #69)".
fn pane_called(st: &St, id: u32) -> String {
    st.pane(id).map_or_else(|| format!("pane {id}"), |p| format!("pane {id} ({})", named(&p)))
}

/// The worktree `of` names, as a card says it.
fn tree_called(st: &St, of: &Target) -> String {
    match of {
        Target::Pane(id) => format!("{}'s worktree", pane_called(st, *id)),
        Target::Path(path) => format!("the worktree left behind at {}", path.display()),
    }
}

/// A pane as a card names it: its agent and title ("Codex · review #69"), or a shell's title.
fn named(p: &crate::pane::Pane) -> String {
    match &p.agent {
        Some((a, _)) => format!("{} · {}", crate::agents::agent(a).map_or(a.as_str(), |x| x.name.as_str()), p.title),
        None => p.title.clone(),
    }
}

/// An id no earlier card can have (cards outlive the daemon in the thread's log), short enough for
/// the window's numbers.
fn fresh_id() -> u64 {
    static LAST: AtomicI64 = AtomicI64::new(0);
    let id = crate::resume::now_ms().max(LAST.load(Ordering::Relaxed) + 1);
    LAST.store(id, Ordering::Relaxed);
    id as u64
}

/// A `kaptn` request from thread `thread`'s Captain. One that asks waits for the user to allow it
/// (or passes, with a line in the chat, if they allowed its kind for this conversation). What it
/// starts has the thread for its parent (`by`), so the thread hears when that's done or needs the
/// user (wake.rs).
pub async fn request(st: &Arc<St>, thread: u64, req: Req, by: Caller) -> Msg {
    // Before any card: the user isn't asked to allow what this edition would refuse anyway.
    if let Some(no) = crate::engine::not_here(&req) {
        return no;
    }
    let agent = match &req {
        Req::Spawn(s) if s.agent.is_some() => Some(s.read_only),
        _ => None,
    };
    let with = |f: &dyn Fn(&mut Running) -> bool| st.captain.running.lock().unwrap().get_mut(&thread).is_some_and(f);
    if agent.is_some_and(|ro| !with(&|r| r.may_start(ro))) {
        return Msg::error(NO_PLAN);
    }
    let answer = match gate(st, &req) {
        Some((kind, what)) if with(&|r| r.allowed.contains(&kind)) => {
            log(st, thread, json!({"type": "kaptn_allowed", "kind": kind, "what": what}));
            run(st, thread, req, by).await
        }
        Some((kind, what)) => approval(st, thread, kind, what, req, by).await,
        None => run(st, thread, req, by).await,
    };
    // An agent that didn't start leaves the turn's free one.
    if agent.is_some() && matches!(answer, Msg::Error { .. }) {
        with(&|r| std::mem::take(&mut r.started));
    }
    answer
}

/// What starting an agent without a plan answers.
const NO_PLAN: &str = "show the user your plan first: kaptn plan \"<step>\" \"<step>\" ... (needed before a second agent in a turn, or one that can change things; one --read-only agent needs none)";

async fn run(st: &Arc<St>, thread: u64, req: Req, by: Caller) -> Msg {
    // A plan allowed: the agents it names may start, until the turn's result.
    if let Req::Plan { .. } = req {
        if let Some(r) = st.captain.running.lock().unwrap().get_mut(&thread) {
            r.planned = true;
        }
        return Msg::Ok;
    }
    match crate::engine::dispatch(st, req, by) {
        Answer::Now(m) => m,
        Answer::Later(f) => f.await,
    }
}

/// What a request the user didn't allow answers (its command prints it, failing).
const SAID_NO: &str = "the user said no";

/// Marks the tool results that are the user's no (`denied`): the chat shows them as an answer, not
/// as a step that failed.
fn mark_denied(event: &mut Value) {
    // Not `event["message"]["content"]`: it panics when `message` is text (Claude's `permission_denied`),
    // which would end the thread's reader, and adds a message to an event with none.
    let Some(blocks) = event.get_mut("message").and_then(|m| m.get_mut("content")).and_then(Value::as_array_mut) else { return };
    for b in blocks.iter_mut().filter(|b| b["type"] == "tool_result" && b["is_error"] == true && b["content"].to_string().contains(SAID_NO)) {
        b["denied"] = json!(true);
    }
}

/// Holds request `req` (of kind `kind`, doing `what`) from thread `thread`'s Captain until the user
/// allows it (it's then done) or doesn't. Its answer.
async fn approval(st: &Arc<St>, thread: u64, kind: Kind, what: String, req: Req, by: Caller) -> Msg {
    let id = fresh_id();
    let (tx, rx) = tokio::sync::oneshot::channel();
    st.captain.approvals.lock().unwrap().insert(id, Waiting { thread, kind, what: what.clone(), tx });
    log(st, thread, json!({"type": "kaptn_approval", "id": id, "kind": kind, "what": what}));
    tell_threads(st);
    crate::push::tell(st, "The Captain asks", &what, crate::push::Open::Thread(thread));
    match rx.await {
        Ok(Ok(())) => run(st, thread, req, by).await,
        Ok(Err(Some(note))) => Msg::error(format!("{SAID_NO}, and wants this instead: {note}")),
        _ => Msg::error(SAID_NO),
    }
}

/// The user's answer to approval `id` (`always`: its kind passes for the rest of the thread; `note`:
/// not allowed, what they want instead).
/// What approval `id` waits for, while it waits.
pub fn waiting_kind(st: &St, id: u64) -> Option<Kind> {
    st.captain.approvals.lock().unwrap().get(&id).map(|w| w.kind)
}

pub fn decide(st: &St, id: u64, allow: bool, always: bool, note: Option<String>) -> Msg {
    let Some(Waiting { thread, kind, tx, .. }) = st.captain.approvals.lock().unwrap().remove(&id) else { return Msg::error("that isn't waiting any more") };
    let always = allow && always;
    let note = note.map(|n| n.trim().to_string()).filter(|n| !allow && !n.is_empty());
    if always && let Some(r) = st.captain.running.lock().unwrap().get_mut(&thread) {
        r.allowed.insert(kind);
    }
    // The Captain's command may have given up waiting meanwhile: then nothing happens.
    let heard = tx.send(if allow { Ok(()) } else { Err(note.clone()) }).is_ok();
    log(st, thread, json!({"type": "kaptn_decided", "id": id, "allow": allow, "always": always, "kind": kind, "note": note, "gone": !heard}));
    tell_threads(st);
    if always {
        tell_allowed(st, thread);
    }
    if heard { Msg::Ok } else { Msg::error("the Captain stopped waiting for that") }
}

/// Thread `thread`'s requests of kind `kind` ask the user again.
pub fn revoke(st: &St, thread: u64, kind: Kind) {
    if let Some(r) = st.captain.running.lock().unwrap().get_mut(&thread) {
        r.allowed.remove(&kind);
    }
    log(st, thread, json!({"type": "kaptn_revoked", "kind": kind}));
    tell_allowed(st, thread);
}

/// Every window hears what thread `thread` may do unasked now: as it runs with, or (not going) as
/// its log says.
fn tell_allowed(st: &St, thread: u64) {
    let going = st.captain.running.lock().unwrap().get(&thread).map(|r| r.allowed.clone());
    st.emit(0, &Msg::CaptainAllowed { thread, allowed: going.unwrap_or_else(|| allowed(&kept(thread))) });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_during_a_turn_of_its_own_process_goes_when_that_exits() {
        let (mut r, slot) = (Running::new(BTreeSet::new()), Slot::default());
        assert_eq!(r.take("one".into()).as_deref(), Some("one"), "a turn now");
        r.proc = Proc::Turn(slot.clone());
        assert!(r.take("two".into()).is_none() && r.take("three".into()).is_none(), "queued: a turn is going");
        assert_eq!(r.answered(&slot), None, "its result: the turn goes on until the process exits");
        assert_eq!(r.ended(&Slot::default()), (false, None), "another process's end changes nothing");
        assert_eq!(r.ended(&slot), (true, Some("two\n\nthree".into())), "what came meanwhile, as one turn");
        assert!(matches!(r.proc, Proc::None) && r.on_turn, "the next turn starts its own process");
        assert_eq!(r.next(), None);
        assert!(!r.on_turn && r.take("four".into()).is_some());
    }

    #[test]
    fn a_message_during_a_streams_turn_goes_on_its_result() {
        let (mut r, child) = (Running::new(BTreeSet::new()), Slot::default());
        assert!(r.take("one".into()).is_some());
        r.proc = Proc::Stream { child: child.clone(), stdin: Arc::new(Mutex::new(Box::new(std::io::sink()))) };
        assert!(r.take("two".into()).is_none(), "queued");
        assert_eq!(r.answered(&Slot::default()), None, "another process's result");
        assert_eq!(r.answered(&child).as_deref(), Some("two"), "its result: the next turn, on the same process");
        assert!(matches!(r.proc, Proc::Stream { .. }) && r.on_turn);
        assert_eq!(r.answered(&child), None);
        assert!(!r.on_turn && matches!(r.proc, Proc::Stream { .. }), "idle, still running");
        assert_eq!(r.ended(&child), (false, None), "it ended between turns: the next starts another");
        assert!(matches!(r.proc, Proc::None));
    }

    #[test]
    fn a_message_during_a_streams_run_of_its_own_goes_now() {
        let (mut r, child) = (Running::new(BTreeSet::new()), Slot::default());
        r.take("one".into());
        r.proc = Proc::Stream { child: child.clone(), stdin: Arc::new(Mutex::new(Box::new(std::io::sink()))) };
        assert!(!r.stirred(&child), "on a turn: what it says is the turn's");
        assert_eq!(r.answered(&child), None, "the turn's over");
        assert!(!r.stirred(&Slot::default()) && !r.busy(), "another process's");
        assert!(r.stirred(&child) && r.busy(), "a background task finished: a run of its own");
        assert!(!r.stirred(&child), "told once");
        assert_eq!(r.take("two".into()).as_deref(), Some("two"), "the user's message doesn't wait: that run may never end");
        assert!(r.take("three".into()).is_none(), "a turn is going: queued");
        assert_eq!(r.answered(&child).as_deref(), Some("three"), "a result: the next turn");
        assert!(r.on_turn && !r.unprompted);
    }

    #[test]
    fn a_turn_starts_one_read_only_agent_or_more_on_a_plan() {
        let mut r = Running::new(BTreeSet::new());
        r.take("one".into());
        assert!(!r.may_start(false), "one that can change things: a plan first");
        assert!(r.may_start(true), "the turn's first, read-only");
        assert!(!r.may_start(true), "a second: a plan first");
        r.planned = true;
        assert!(r.may_start(false) && r.may_start(false), "on the plan the user allowed");
        assert!(r.take("two".into()).is_none() && r.planned, "a message meanwhile keeps it");
        r.next();
        assert!(!r.planned && !r.may_start(false), "after its result: a plan again");
        r.allowed.insert(Kind::Plan);
        assert!(r.may_start(false), "plans allowed for the conversation");
    }

    #[test]
    fn the_users_no_is_marked_not_a_failure() {
        let mut no = tool_result(&json!("t1"), &json!(format!("kaptn pane: {SAID_NO}")), true);
        let mut failed = tool_result(&json!("t2"), &json!("kaptn pane: no pane 4"), true);
        mark_denied(&mut no);
        mark_denied(&mut failed);
        assert_eq!(no["message"]["content"][0]["denied"], true);
        assert!(failed["message"]["content"][0].get("denied").is_none());
    }

    #[test]
    fn an_event_whose_message_is_text_is_left_as_it_is() {
        // Claude's own permission check says this: reading it must not end the thread's reader.
        let denied = json!({"type": "system", "subtype": "permission_denied", "message": "A variable in this command can't be checked before it runs"});
        let mut event = denied.clone();
        mark_denied(&mut event);
        assert_eq!(event, denied);
        // Nor does an event with no message get one.
        let mut result = json!({"type": "result"});
        mark_denied(&mut result);
        assert_eq!(result, json!({"type": "result"}));
    }

    #[test]
    fn a_log_read_for_some_types_parses_only_those() {
        let user = json!({"type": "kaptn_user", "text": "hi"});
        // An agent's event quoting one of kaptn's types inside it isn't one.
        let said = json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "\"type\":\"kaptn_user\""}]}});
        let news = json!({"type": "kaptn_news", "text": "done", "sent": false});
        let text = [&user, &said, &news].map(|e| e.to_string()).join("\n");
        assert_eq!(kept_in(&text, &["kaptn_user", "kaptn_news"]), vec![user.clone(), news.clone()]);
        assert_eq!(kept_in(&text, &[]), vec![user, said, news], "none named: all");
    }

    #[test]
    fn what_a_stop_left_unread_is_kept() {
        assert_eq!(undelivered(&[]), None);
        let kept = undelivered(&["so?".into(), "what about Azahar".into()]).unwrap();
        assert!(kept.starts_with("[kaptn] ") && kept.ends_with("so?\n\nwhat about Azahar"));
    }

    #[test]
    fn threads_are_renamed_pinned_and_deleted() {
        let dir = std::env::temp_dir().join(format!("kaptn-threads-{}", std::process::id()));
        let new = |id| Thread { id, title: "first".into(), agent: "claude".into(), account: None, session: None, model: None, updated: id as i64, pinned: false };
        change_in(&dir, 1, Some(new(1)), |_| {}).unwrap();
        change_in(&dir, 2, Some(new(2)), |_| {}).unwrap();
        std::fs::write(dir.join("1.jsonl"), "{}\n").unwrap();
        let t = change_in(&dir, 1, None, |t| (t.title, t.pinned) = ("Fix the login".into(), true)).unwrap();
        assert_eq!((t.title.as_str(), t.pinned), ("Fix the login", true));
        assert!(threads_in(&dir).iter().any(|t| t.id == 1 && t.pinned), "kept");
        remove_in(&dir, 1).unwrap();
        assert_eq!(threads_in(&dir).iter().map(|t| t.id).collect::<Vec<_>>(), [2], "the other stays");
        assert!(!dir.join("1.jsonl").exists(), "its log gone");
        remove_in(&dir, 2).unwrap();
        assert!(change_in(&dir, 9, None, |_| {}).is_err(), "no such thread");
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(title_of("  Fix it \nmore").as_deref(), Some("Fix it"));
        assert_eq!(title_of(" \n "), None, "a blank name");
        assert_eq!(title_of(&"x".repeat(100)).map(|t| t.len()), Some(80));
    }

    #[test]
    fn allowed_is_read_from_the_log() {
        let log = [
            json!({"type": "kaptn_decided", "id": 1, "allow": true, "always": true, "kind": "close a pane"}),
            json!({"type": "kaptn_decided", "id": 2, "allow": true, "always": false, "kind": "push"}),
            json!({"type": "kaptn_decided", "id": 3, "allow": true, "always": true, "kind": "run a flow"}),
            json!({"type": "kaptn_decided", "id": 4, "allow": true, "always": true, "kind": "something kaptn dropped"}),
            json!({"type": "kaptn_decided", "id": 5, "gone": true}),
            json!({"type": "kaptn_revoked", "kind": "run a flow"}),
        ];
        assert_eq!(allowed(&log), BTreeSet::from([Kind::ClosePane]));
        assert_eq!(json!(Kind::FinishMerge), "finish a flow's merge", "kept as the chat says it");
    }

    #[test]
    fn issue_mentions_say_how_to_read_them() {
        let found = issue_mentions("fix @Kaptn#12 and @kaptn#7, not @kaptn# or @kaptnx#3", "kaptn", "C:\\w\\kaptn");
        assert_eq!(found.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(), ["kaptn#12", "kaptn#7"]);
        assert!(found[0].1.starts_with("issue #12 of the repository in C:\\w\\kaptn (`kaptn home issue 12 --folder"));
        let line = expand("fix @Kaptn#12 please", &found).unwrap();
        assert!(line.starts_with("[context] @kaptn#12 = issue #12"), "{line}");
    }

    #[test]
    fn mentions_say_what_they_stand_for() {
        let known = [("in2ai", "the group of C:\\in2ai\\api"), ("ASM2-client", "C:\\w\\ASM2-client (group in2ai)"), ("api", "C:\\in2ai\\api"), ("pane 4", "codex \"fix\" in C:\\w, working"), ("pane 45", "shell")].map(|(a, b)| (a.to_string(), b.to_string()));
        let line = expand("look at @asm2-client and @pane 4, like @in2ai.", &known).unwrap();
        assert_eq!(line, "[context] @in2ai = the group of C:\\in2ai\\api; @ASM2-client = C:\\w\\ASM2-client (group in2ai); @pane 4 = codex \"fix\" in C:\\w, working");
        assert_eq!(expand("me@api.com, @apis, @pane 4x", &known), None, "an email, a longer name");
        assert!(expand("@pane 45", &known).unwrap().ends_with("@pane 45 = shell"), "not pane 4");
        assert_eq!(expand("no mentions", &known), None);
        assert!(may_mention("look at @api") && may_mention("@pane 4") && may_mention("(@x)"));
        assert!(!may_mention("no mentions") && !may_mention("me@api.com") && !may_mention("an @ alone"));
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
}
