mod agents;
mod cli;
mod config;
mod files;
mod pane;
mod resume;
mod saved;
mod sessions;
mod statusline;
mod usage;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use files::{read_json, read_state, write_atomic};
use pane::{Pane, Spawn};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};

/// Origins allowed to open the WebSocket. A missing Origin means a non-browser client (the CLI).
const ORIGINS: &[&str] = &["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost", "http://localhost:1420"];

#[derive(Serialize, Deserialize)]
struct DaemonInfo {
    port: u16,
    token: String,
    pid: u32,
}

/// `KAPTN_STATE_DIR` runs a separate daemon with its own state (tests, a second setup).
fn state_dir() -> PathBuf {
    std::env::var_os("KAPTN_STATE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::data_local_dir().expect("no local data dir").join("kaptn"))
}

fn info_path() -> PathBuf {
    state_dir().join("daemon.json")
}

fn main() -> anyhow::Result<()> {
    match std::env::args().nth(1).as_deref() {
        Some("daemon") => daemon(),
        Some("ensure") => ensure(),
        Some("notify") => notify(&std::env::args().skip(2).collect::<Vec<_>>()),
        Some("statusline") => statusline::run(&state_dir()),
        Some("pane") => std::process::exit(cli::run(&std::env::args().skip(2).collect::<Vec<_>>())),
        _ => {
            eprintln!("usage: kaptn pane … (kaptn pane help) | kaptn daemon | kaptn ensure | kaptn notify <working|needs|done|idle>");
            std::process::exit(2);
        }
    }
}

/// Prints the running daemon's info as JSON, starting the daemon first if needed.
fn ensure() -> anyhow::Result<()> {
    if let Some(info) = running() {
        println!("{}", serde_json::to_string(&info)?);
        return Ok(());
    }
    std::fs::create_dir_all(state_dir())?;
    let log = std::fs::File::create(state_dir().join("daemon.log"))?;
    let mut cmd = std::process::Command::new(daemon_copy()?);
    cmd.arg("daemon").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(log);
    detach(&mut cmd)?;
    for _ in 0..50 {
        std::thread::sleep(Duration::from_millis(100));
        if let Some(info) = running() {
            println!("{}", serde_json::to_string(&info)?);
            return Ok(());
        }
    }
    anyhow::bail!("daemon did not start; see {}", state_dir().join("daemon.log").display())
}

/// The daemon runs from its own copy of this binary (`<state>/bin/<stamp>/kaptn`), so rebuilding or
/// updating kaptn never hits "file in use" on Windows. The running daemon removes the other copies
/// (see `remove_old_copies`).
fn daemon_copy() -> anyhow::Result<PathBuf> {
    let bin = state_dir().join("bin");
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis();
    let dir = bin.join(stamp.to_string());
    std::fs::create_dir_all(&dir)?;
    let exe = std::env::current_exe()?;
    let copy = dir.join(exe.file_name().unwrap()); // keeps the name `kaptn`, so panes can run `kaptn …`
    std::fs::copy(&exe, &copy)?;
    Ok(copy)
}

/// Deletes the binary copies of earlier daemons (and of ones that lost a start race), never our own.
/// Only the daemon holding the lock does this: Windows lets a running exe be deleted, and the hooks
/// and panes of a running daemon call its copy.
fn remove_old_copies() {
    let mine = std::env::current_exe().ok().and_then(|e| e.parent().map(PathBuf::from));
    for d in std::fs::read_dir(state_dir().join("bin")).into_iter().flatten().flatten() {
        if Some(d.path()) != mine {
            let _ = std::fs::remove_dir_all(d.path());
        }
    }
}

/// Starts `cmd` so it outlives the caller (the app window, a terminal, a job object).
fn detach(cmd: &mut std::process::Command) -> anyhow::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::CommandExt;
        unsafe extern "system" {
            fn SetHandleInformation(h: *mut std::ffi::c_void, mask: u32, flags: u32) -> i32;
        }
        // Windows hands every inheritable handle to the child. Without this the daemon
        // keeps our caller's stdout pipe open and `kaptn ensure | …` never sees EOF.
        for h in [std::io::stdin().as_raw_handle(), std::io::stdout().as_raw_handle(), std::io::stderr().as_raw_handle()] {
            unsafe { SetHandleInformation(h, 1 /* HANDLE_FLAG_INHERIT */, 0) };
        }
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x200;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let flags = CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;
        // Breakaway fails when the parent's job forbids it; then run inside the job.
        if cmd.creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB).spawn().is_ok() {
            return Ok(());
        }
        cmd.creation_flags(flags);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()?;
    Ok(())
}

/// Reports this pane's state (agent hooks call it). The pane comes from KAPTN_PANE_ID.
/// Never fails loudly: a hook that errors would show up inside the agent's UI.
/// `kaptn notify <state> [--hook | <codex's JSON>]`: an agent's hook or notification reports the
/// pane's state, and the conversation it's in: Claude's hooks give `session_id` on stdin (`--hook`),
/// Codex appends a JSON argument with `thread-id`.
fn notify(args: &[String]) -> anyhow::Result<()> {
    use std::io::{Read, Write};
    let state = args.first().cloned().unwrap_or_default();
    let input = if args.iter().any(|a| a == "--hook") {
        let mut s = String::new();
        let _ = std::io::stdin().read_to_string(&mut s);
        s
    } else {
        args.get(1).cloned().unwrap_or_default()
    };
    let v: serde_json::Value = serde_json::from_str(&input).unwrap_or_default();
    let session: String = ["session_id", "thread-id", "thread_id"].iter().find_map(|k| v[k].as_str()).unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    // One connection, no liveness probe first: hooks run on every tool call and block Claude meanwhile.
    let (Ok(pane), Some(info)) = (std::env::var("KAPTN_PANE_ID"), read_json::<DaemonInfo>(&info_path())) else { return Ok(()) };
    if let Ok(mut s) = std::net::TcpStream::connect(("127.0.0.1", info.port)) {
        let _ = write!(s, "POST /notify?token={}&pane={pane}&state={state}&session={session} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", info.token);
        let _ = s.read_to_end(&mut Vec::new());
    }
    Ok(())
}

fn running() -> Option<DaemonInfo> {
    let info: DaemonInfo = read_json(&info_path())?;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], info.port));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)).ok()?;
    Some(info)
}

struct St {
    token: String,
    /// A leaf lock: nothing else is locked while it's held (`pane`, `all_panes` copy out of it).
    panes: Mutex<HashMap<u32, Arc<Pane>>>,
    next_id: AtomicU32,
    /// JSON events for every connected client, tagged with the sending connection (0 = daemon).
    events: broadcast::Sender<(u64, String)>,
    next_conn: AtomicU64,
    /// Workspaces, tabs and split trees. The UI owns the shape; the daemon keeps and shares it.
    layout: Mutex<serde_json::Value>,
    accounts: agents::Accounts,
    settings: Mutex<Settings>,
    /// Asks the saver thread to write `panes.json` (see `save_panes`).
    save: std::sync::mpsc::SyncSender<()>,
    /// One writer at a time for `panes.json`.
    writing: Mutex<()>,
    /// Panes kept in `panes.json` without running (see `write_panes`).
    held: Mutex<HashMap<u32, saved::Saved>>,
}

fn panes_path() -> PathBuf {
    state_dir().join("panes.json")
}

/// Has the open panes written (saved.rs): after a pane starts or ends, a shell moves, or an agent's
/// conversation is learned. Returns at once: the saver thread writes, so callers (pane events, async
/// handlers) never wait on the disk. Requests made while one is pending fold into it.
fn save_panes(st: &St) {
    let _ = st.save.try_send(());
}

/// The saver thread: writes the panes as they are when it gets to it.
fn saver(st: Arc<St>, asks: std::sync::mpsc::Receiver<()>) {
    while asks.recv().is_ok() {
        write_panes(&st);
    }
}

/// Writes `panes.json` now: the running panes, and the held ones. Blocks: only from threads of our
/// own (the saver, a pane's exit) and from startup.
fn write_panes(st: &St) {
    let _one = st.writing.lock().unwrap();
    let mut panes: std::collections::BTreeMap<u32, saved::Saved> = st.held.lock().unwrap().clone().into_iter().collect();
    panes.extend(st.all_panes().iter().filter(|p| !p.login).map(|p| (p.id, p.saved())));
    saved::store(&panes_path(), &panes.into_values().collect::<Vec<_>>());
}

/// How long a pane that ended on its own stays in `panes.json`. A reboot or a logoff kills the
/// panes' programs before it gets to the daemon; then they're still in the file when it starts again.
// ponytail: a fixed grace period; a shutdown signal (WM_QUERYENDSESSION) would say it outright.
const EXIT_GRACE: Duration = Duration::from_secs(10);

/// A pane ended: the user closed it (it leaves `panes.json` now), or it ended on its own (after
/// `EXIT_GRACE`, unless the daemon is gone by then).
fn pane_ended(st: &Arc<St>, id: u32) {
    let Some(p) = st.panes.lock().unwrap().remove(&id) else { return };
    if p.login {
        return;
    }
    if !p.was_killed() {
        st.held.lock().unwrap().insert(id, p.saved());
        let st = st.clone();
        std::thread::spawn(move || {
            std::thread::sleep(EXIT_GRACE);
            st.held.lock().unwrap().remove(&id);
            save_panes(&st);
        });
    }
    // Written before anyone hears of the exit: a pane closed stays closed.
    write_panes(st);
}

/// Brings back the panes that were open when the last daemon stopped, with their old ids (the layout
/// refers to them). They're all held while this runs, so `panes.json` stays whole however far it
/// gets. One that can't start now stays held, for the next start; one that never can (its account or
/// folder is gone) is dropped.
fn restore_panes(st: &Arc<St>) {
    let panes = saved::load(&panes_path());
    if let Some(max) = panes.iter().map(|p| p.id).max() {
        st.next_id.store(max + 1, Ordering::Relaxed);
    }
    *st.held.lock().unwrap() = panes.iter().map(|p| (p.id, p.clone())).collect();
    for p in panes {
        let id = p.id;
        if let Some(why) = never_back(st, &p) {
            eprintln!("not bringing back pane {id}: {why}");
            st.held.lock().unwrap().remove(&id);
            continue;
        }
        let req = SpawnReq { cmd: None, agent: p.agent, account: p.account, login: false, cwd: Some(p.cwd), cols: p.cols, rows: p.rows, prompt: None, near: None, fresh: false, id: Some(id), session: p.session };
        let r = spawn_pane(st, req, 0);
        if r["t"] == "error" {
            eprintln!("bringing back pane {id} next time: {}", r["error"]);
        } else {
            st.held.lock().unwrap().remove(&id);
        }
    }
    write_panes(st);
}

/// Why a saved pane can never come back, if so.
fn never_back(st: &St, p: &saved::Saved) -> Option<String> {
    if let Some(a) = p.account.as_deref().filter(|a| st.accounts.get(a).is_none()) {
        return Some(format!("account {a} is gone"));
    }
    (!std::path::Path::new(&p.cwd).is_dir()).then(|| format!("{} is gone", p.cwd))
}

/// opencode doesn't say which conversation it's in: after each of its turns, the newest one in its
/// folder since the pane started is the one (Claude's hooks and Codex's notification report theirs).
// ponytail: two opencode panes of one account in one folder can swap conversations; a per-pane
// session marker if that ever matters.
fn learn_session(st: &St, id: u32) {
    let Some(p) = st.pane(id) else { return };
    let Some((agent, config)) = &p.agent else { return };
    let Some(a) = agents::agent(agent).filter(|a| a.state == agents::StateSource::Activity) else { return };
    let cwd = PathBuf::from(&*p.cwd.lock().unwrap());
    if let Some(s) = sessions::newest_since(a.usage, config, &cwd, p.started_ms).filter(|s| sessions::valid_id(s) && p.set_session(s)) {
        eprintln!("pane {id}: in conversation {s}");
        save_panes(st);
    }
}

/// kaptn's own settings (`<state>/settings.json`).
#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
struct Settings {
    /// Type "continue" into an agent that stopped on a usage limit, once the limit resets.
    auto_continue: bool,
    /// Desktop notification when an agent needs you or finishes while you're not looking at it.
    notifications: bool,
    /// A new agent pane picks up that agent's newest conversation in its folder.
    resume_last: bool,
    /// Agents get the kaptn skill (skill/SKILL.md) in their skills folder, so they can drive panes.
    kaptn_skill: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { auto_continue: false, notifications: true, resume_last: true, kaptn_skill: true }
    }
}

fn settings_path() -> PathBuf {
    state_dir().join("settings.json")
}

impl St {
    fn auto_continue(&self) -> bool {
        self.settings.lock().unwrap().auto_continue
    }

    fn emit(&self, from: u64, v: serde_json::Value) {
        let _ = self.events.send((from, v.to_string()));
    }

    fn pane(&self, id: u32) -> Option<Arc<Pane>> {
        self.panes.lock().unwrap().get(&id).cloned()
    }

    /// The panes, copied out of the lock: callers lock each pane's fields freely.
    fn all_panes(&self) -> Vec<Arc<Pane>> {
        self.panes.lock().unwrap().values().cloned().collect()
    }
}

fn layout_path() -> PathBuf {
    state_dir().join("layout.json")
}

#[tokio::main]
async fn daemon() -> anyhow::Result<()> {
    // One daemon per state dir, even when two `kaptn ensure` race to start one: the second can't
    // take the lock and leaves. Held (open) for the daemon's lifetime; the OS drops it on exit.
    std::fs::create_dir_all(state_dir())?;
    let lock = std::fs::File::create(state_dir().join("daemon.lock"))?;
    if lock.try_lock().is_err() {
        anyhow::bail!("a daemon is already running");
    }
    remove_old_copies();
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).map_err(|e| anyhow::anyhow!("{e}"))?;
    let token: String = raw.iter().map(|b| format!("{b:02x}")).collect();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let info = DaemonInfo { port: listener.local_addr()?.port(), token: token.clone(), pid: std::process::id() };

    let layout = startup_state(&layout_path()).unwrap_or(serde_json::Value::Null);
    let (save, asks) = std::sync::mpsc::sync_channel(1);
    let st = Arc::new(St {
        token,
        panes: Default::default(),
        next_id: AtomicU32::new(1),
        events: broadcast::channel(1024).0,
        next_conn: AtomicU64::new(1),
        layout: Mutex::new(layout),
        accounts: agents::Accounts::new(&state_dir()),
        settings: Mutex::new(startup_state(&settings_path()).unwrap_or_default()),
        save,
        writing: Mutex::new(()),
        held: Default::default(),
    });
    let s = st.clone();
    std::thread::spawn(move || saver(s, asks));
    // Before the daemon is announced (daemon.json): a window connecting finds every pane back.
    restore_panes(&st);
    write_atomic(&info_path(), &serde_json::to_vec(&info)?)?;
    eprintln!("kaptn daemon on 127.0.0.1:{}", info.port);
    let ticking = st.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            tick(&ticking);
        }
    });
    let app = axum::Router::new()
        .route("/ws", axum::routing::get(upgrade))
        .route("/notify", axum::routing::post(notified))
        .route("/cli", axum::routing::post(cli_request))
        .with_state(st);
    axum::serve(listener, app).await?;
    drop(lock);
    Ok(())
}

/// Every second: activity timeouts, and automatic "continue"s that are due.
fn tick(st: &St) {
    let panes = st.all_panes();
    panes.iter().for_each(|p| p.tick());
    for p in panes.into_iter().filter(|p| p.resume_at.lock().unwrap().is_some_and(|at| at <= resume::now())) {
        p.set_resume(None);
        // Only into a finished agent (a pane waiting on a permission prompt would take the Enter as
        // "yes"), and only if the setting is still on.
        let finished = matches!(*p.state.lock().unwrap(), "done" | "idle");
        if st.auto_continue() && finished {
            tokio::spawn(async move {
                p.input(b"\x1b[200~continue\x1b[201~");
                tokio::time::sleep(Duration::from_millis(300)).await;
                p.input(b"\r");
            });
        }
    }
}

/// A state file read at startup; trouble reading it is logged (see `read_state`) and it starts empty.
fn startup_state<T: serde::de::DeserializeOwned>(path: &std::path::Path) -> Option<T> {
    read_state(path).unwrap_or_else(|e| {
        eprintln!("{e}");
        None
    })
}

async fn upgrade(
    ws: WebSocketUpgrade,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
    State(st): State<Arc<St>>,
) -> Response {
    let token_ok = q.get("token").is_some_and(|t| ct_eq(t.as_bytes(), st.token.as_bytes()));
    let origin_ok = headers.get("origin").is_none_or(|o| {
        let o = o.to_str().unwrap_or_default();
        // Debug builds also accept any localhost dev server (a second dev instance runs on another port).
        ORIGINS.contains(&o) || (cfg!(debug_assertions) && o.starts_with("http://localhost:"))
    });
    if !token_ok || !origin_ok {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |s| conn(s, st))
}

/// `kaptn notify` lands here: POST /notify?token=…&pane=…&state=…
/// `kaptn pane …` (cli.rs): one request per HTTP call, the same requests a window sends, one reply.
async fn cli_request(Query(q): Query<HashMap<String, String>>, State(st): State<Arc<St>>, body: String) -> Response {
    if !q.get("token").is_some_and(|t| ct_eq(t.as_bytes(), st.token.as_bytes())) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let reply = match serde_json::from_str::<Req>(&body) {
        Err(e) => err(e),
        Ok(req) => answer(st, req).await,
    };
    reply.to_string().into_response()
}

/// The request answered whole (no window connection: nothing to attach or stream).
async fn answer(st: Arc<St>, req: Req) -> serde_json::Value {
    match req {
        Req::Spawn(s) => tokio::task::spawn_blocking(move || spawn_pane(&st, s, 0)).await.unwrap_or_else(err),
        Req::Wait { id, text, timeout } => wait_pane(&st, id, text, timeout).await,
        Req::Usage => tokio::task::spawn_blocking(move || usage_msg(&st)).await.unwrap_or_else(err),
        req => {
            let (out, _rx) = mpsc::channel(1);
            handle(req, 0, &st, &out, &mut HashMap::new()).unwrap_or_else(|| serde_json::json!({"t": "ok"}))
        }
    }
}

/// Polls the pane until its agent finished what it was last given (`Pane::finished`), needs you, or
/// exits; with `text`, until that text shows after what was last sent (`Pane::shows`; for shells,
/// which have no states). The state it ended in: "done", "text", "needs", "exited" or "timeout".
async fn wait_pane(st: &St, id: u32, text: Option<String>, timeout: Option<u64>) -> serde_json::Value {
    if st.pane(id).is_none() {
        return err(format!("no pane {id}"));
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(timeout.unwrap_or(20 * 60));
    let state = loop {
        let Some(p) = st.pane(id) else { break "exited" };
        if let Some(state) = waited(&p, text.as_deref()) {
            break state;
        }
        if std::time::Instant::now() >= deadline {
            break "timeout";
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    serde_json::json!({"t": "waited", "state": state})
}

fn waited(p: &Pane, text: Option<&str>) -> Option<&'static str> {
    if let Some(t) = text {
        return p.shows(t).then_some("text");
    }
    if p.finished() {
        return Some("done");
    }
    (*p.state.lock().unwrap() == "needs").then_some("needs")
}

async fn notified(Query(q): Query<HashMap<String, String>>, State(st): State<Arc<St>>) -> StatusCode {
    if !q.get("token").is_some_and(|t| ct_eq(t.as_bytes(), st.token.as_bytes())) {
        return StatusCode::FORBIDDEN;
    }
    let state = match q.get("state").map(String::as_str) {
        Some("working") => "working",
        Some("needs") => "needs",
        Some("done") => "done",
        Some("idle") => "idle",
        _ => return StatusCode::BAD_REQUEST,
    };
    let pane = q.get("pane").and_then(|p| p.parse().ok()).and_then(|id| st.pane(id));
    match pane {
        Some(p) => {
            if q.get("session").is_some_and(|s| sessions::valid_id(s) && p.set_session(s)) {
                save_panes(&st);
            }
            p.set_state(state);
            StatusCode::NO_CONTENT
        }
        None => StatusCode::NOT_FOUND,
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
// `rid`, when a request carries one, is echoed in its reply.
enum Req {
    List,
    Spawn(SpawnReq),
    /// Types `text` into a pane as a paste, then Enter (unless `enter` is false).
    Send {
        id: u32,
        text: String,
        #[serde(default = "yes")]
        enter: bool,
    },
    /// The pane's screen as plain text, scrollback included: its last `lines` lines (default 200).
    Read { id: u32, lines: Option<usize> },
    /// Answers once the pane's agent finished what it was last given (or needs you, or exited); with
    /// `text`, once that text is on screen. `timeout` in seconds (default 20 minutes).
    Wait { id: u32, text: Option<String>, timeout: Option<u64> },
    /// What a helper agent wrote to `.kaptn/out/<id>.md` in its folder (asked for when it got its prompt).
    Result { id: u32 },
    Attach { id: u32, cols: u16, rows: u16 },
    Input { id: u32, data: String },
    Resize { id: u32, cols: u16, rows: u16 },
    Kill { id: u32 },
    Layout,
    SetLayout { layout: serde_json::Value },
    Agents,
    AddAccount {
        agent: String,
        name: String,
        #[serde(default)]
        existing: bool,
    },
    RemoveAccount { id: String },
    /// The user looked at the pane: "done" becomes "idle".
    Seen { id: u32 },
    /// Token use and limits per account, from the agents' own local files.
    Usage,
    /// An account's settings files and their current values.
    Config { account: String },
    /// Sets (or with a null value, removes) one setting in one of the account's files.
    SetConfig { account: String, file: String, key: String, value: serde_json::Value },
    /// Opens one of the account's settings files in the system's default editor.
    OpenConfig { account: String, file: String },
    /// kaptn's own settings.
    Settings,
    SetSetting { key: String, value: serde_json::Value },
}

/// A new pane: `agent` (+ `account`) launches an agent, else `cmd`, else the default shell.
#[derive(Deserialize)]
struct SpawnReq {
    cmd: Option<Vec<String>>,
    agent: Option<String>,
    /// Account id or name. None: the agent's only account, or else its default config.
    account: Option<String>,
    /// Run the agent's sign-in command for `account` instead of the agent itself.
    #[serde(default)]
    login: bool,
    cwd: Option<String>,
    #[serde(default = "default_cols")]
    cols: u16,
    #[serde(default = "default_rows")]
    rows: u16,
    /// The agent's first instructions. kaptn types them in once the agent is ready (see `deliver`),
    /// and asks for the answer in `.kaptn/out/<pane>.md`. Implies a fresh conversation.
    prompt: Option<String>,
    /// The pane that asked (`kaptn pane spawn` inside a pane): windows put the new pane beside it.
    near: Option<u32>,
    /// A new conversation even where `resume_last` would continue one.
    #[serde(default)]
    fresh: bool,
    /// Bringing back a pane after a restart (`restore_panes`): its old id, and its conversation.
    #[serde(skip)]
    id: Option<u32>,
    #[serde(skip)]
    session: Option<String>,
}

fn yes() -> bool {
    true
}
fn default_cols() -> u16 {
    120
}
fn default_rows() -> u16 {
    32
}

type Out = mpsc::Sender<Message>;

/// Sends a reply, echoing the request's `rid` when it had one.
async fn reply_to(out: &Out, mut r: serde_json::Value, rid: Option<serde_json::Value>) {
    if let Some(rid) = rid {
        r["rid"] = rid;
    }
    let _ = out.send(Message::Text(r.to_string().into())).await;
}

/// Answers from the blocking pool, so slow work (scanning transcripts, starting a process) doesn't
/// hold up this window's other requests and terminal input.
fn answer_in_background(out: &Out, rid: Option<serde_json::Value>, f: impl FnOnce() -> serde_json::Value + Send + 'static) {
    let out = out.clone();
    tokio::spawn(async move {
        let r = tokio::task::spawn_blocking(f).await.unwrap_or_else(err);
        reply_to(&out, r, rid).await;
    });
}

/// One client. Control is JSON text; terminal bytes are binary frames: u32 LE pane id + bytes.
async fn conn(socket: WebSocket, st: Arc<St>) {
    let me = st.next_conn.fetch_add(1, Ordering::Relaxed);
    let (mut sink, mut stream) = socket.split();
    // Bounded: a window that falls behind makes `forward` wait, its pane broadcast lags, and the pane
    // re-sends a snapshot instead of this queue growing without limit.
    let (out, mut rx) = mpsc::channel::<Message>(256);
    let mut tasks = vec![tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            if sink.send(m).await.is_err() {
                break;
            }
        }
    })];
    let mut events = st.events.subscribe();
    let o = out.clone();
    tasks.push(tokio::spawn(async move {
        loop {
            let e = match events.recv().await {
                Ok((from, _)) if from == me => continue,
                Ok((_, e)) => e,
                // Fell behind and missed events: the window fetches everything again.
                Err(broadcast::error::RecvError::Lagged(_)) => serde_json::json!({"t": "resync"}).to_string(),
                Err(broadcast::error::RecvError::Closed) => break,
            };
            if o.send(Message::Text(e.into())).await.is_err() {
                break;
            }
        }
    }));

    let mut attached: HashMap<u32, tokio::task::JoinHandle<()>> = HashMap::new();
    while let Some(Ok(msg)) = stream.next().await {
        let Message::Text(text) = msg else { continue };
        let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
        let rid = v.get("rid").cloned();
        let reply = match serde_json::from_value::<Req>(v) {
            Err(e) => Some(err(e)),
            Ok(Req::Usage) => {
                let st = st.clone();
                answer_in_background(&out, rid, move || usage_msg(&st));
                continue;
            }
            Ok(Req::Spawn(s)) => {
                let st = st.clone();
                answer_in_background(&out, rid, move || spawn_pane(&st, s, me));
                continue;
            }
            Ok(Req::Wait { id, text, timeout }) => {
                let (st, out, rid) = (st.clone(), out.clone(), rid.clone());
                tasks.retain(|t| !t.is_finished());
                tasks.push(tokio::spawn(async move { reply_to(&out, wait_pane(&st, id, text, timeout).await, rid).await }));
                continue;
            }
            Ok(req) => handle(req, me, &st, &out, &mut attached),
        };
        // Every request that carries a `rid` gets exactly one reply, so the client never waits forever.
        match (reply, &rid) {
            (Some(r), _) => reply_to(&out, r, rid).await,
            (None, Some(_)) => reply_to(&out, serde_json::json!({"t": "ok"}), rid).await,
            (None, None) => {}
        }
    }
    tasks.into_iter().chain(attached.into_values()).for_each(|t| t.abort());
}

/// Answers one request. None = nothing to report (the client gets {"t":"ok"} if it asked with a `rid`).
fn handle(
    req: Req,
    me: u64,
    st: &Arc<St>,
    out: &Out,
    attached: &mut HashMap<u32, tokio::task::JoinHandle<()>>,
) -> Option<serde_json::Value> {
    let pane = |id| st.pane(id);
    match req {
        Req::List => {
            let mut panes: Vec<_> = st.all_panes().iter().map(|p| p.info()).collect();
            panes.sort_by_key(|p| p["id"].as_u64());
            Some(serde_json::json!({"t": "panes", "panes": panes}))
        }
        Req::Attach { id, cols, rows } => {
            let Some(p) = pane(id) else { return Some(err(format!("no pane {id}"))) };
            p.resize(cols, rows);
            if let Some(old) = attached.insert(id, forward(p, out.clone())) {
                old.abort();
            }
            None
        }
        Req::Input { id, data } => pane(id).map(|p| p.input(agent_key(&p, &data).as_deref().unwrap_or(&data).as_bytes())).and(None),
        Req::Resize { id, cols, rows } => pane(id).map(|p| p.resize(cols, rows)).and(None),
        Req::Kill { id } => pane(id).map(|p| p.kill()).and(None),
        Req::Agents => Some(accounts_msg(st)),
        Req::Config { account } => Some(config_msg(st, &account)),
        Req::Settings => Some(serde_json::json!({"t": "settings", "settings": *st.settings.lock().unwrap()})),
        Req::SetSetting { key, value } => Some(set_setting(st, &key, value)),
        Req::SetConfig { account, file, key, value } => Some(
            match config_file(st, &account, &file).and_then(|f| config::write(&f, &key, &value)) {
                Ok(()) => config_msg(st, &account),
                Err(e) => err(e),
            },
        ),
        Req::OpenConfig { account, file } => match config_file(st, &account, &file).and_then(|f| open_in_editor(&f.path)) {
            Ok(()) => None,
            Err(e) => Some(err(e)),
        },
        Req::Usage | Req::Spawn(_) | Req::Wait { .. } => unreachable!("answered in conn and in `answer`"),
        Req::Send { id, text, enter } => match pane(id) {
            Some(p) => (p.send_text(&text, enter), None).1,
            None => Some(err(format!("no pane {id}"))),
        },
        Req::Read { id, lines } => Some(match pane(id) {
            Some(p) => serde_json::json!({"t": "text", "text": p.text(lines.unwrap_or(200))}),
            None => err(format!("no pane {id}")),
        }),
        Req::Result { id } => Some(match pane(id) {
            Some(p) => read_result(&p),
            None => err(format!("no pane {id}")),
        }),
        Req::AddAccount { agent, name, existing } => Some(match st.accounts.add(&agent, &name, existing) {
            Ok(acct) => {
                st.emit(me, accounts_msg(st));
                serde_json::json!({"t": "account", "account": acct})
            }
            Err(e) => err(e),
        }),
        Req::RemoveAccount { id } => {
            if let Err(e) = st.accounts.remove(&id) {
                return Some(err(e));
            }
            let msg = accounts_msg(st);
            st.emit(me, msg.clone());
            Some(msg)
        }
        Req::Seen { id } => {
            if let Some(p) = pane(id).filter(|p| *p.state.lock().unwrap() == "done") {
                p.set_state("idle");
            }
            None
        }
        Req::Layout => Some(serde_json::json!({"t": "layout", "layout": st.layout.lock().unwrap().clone()})),
        Req::SetLayout { layout } => {
            // Written under its lock: the file ends as the last layout set, not the last one written.
            // ponytail: a small write on the connection's task; the daemon-owned layout moves it off.
            let mut cur = st.layout.lock().unwrap();
            if let Err(e) = write_atomic(&layout_path(), layout.to_string().as_bytes()) {
                eprintln!("saving layout: {e}");
            }
            st.emit(me, serde_json::json!({"t": "layout", "layout": layout}));
            *cur = layout;
            None
        }
    }
}

/// Ctrl+Z / Ctrl+Y (undo / redo; the window sends the same for Cmd+Z / Cmd+Shift+Z) as the pane's
/// agent's own undo / redo keys, from its TOML. Shells, and agents without them, get the key as typed
/// (a shell's Ctrl+Z is its own: PowerShell undoes, a Unix shell suspends the job).
fn agent_key(p: &Pane, data: &str) -> Option<String> {
    let redo = match data {
        "\u{1a}" => false,
        "\u{19}" => true,
        _ => return None,
    };
    let keys = agents::agent(&p.agent.as_ref()?.0)?.keys;
    if redo { keys.redo } else { keys.undo }
}

fn err(e: impl std::fmt::Display) -> serde_json::Value {
    serde_json::json!({"t": "error", "error": e.to_string()})
}

/// What to run for a spawn request: command, extra env, title, whether to infer state from output,
/// and (for agents, not sign-ins) the agent id and config dir its limits are recorded under.
struct LaunchSpec {
    cmd: Vec<String>,
    env: Vec<(String, String)>,
    title: Option<String>,
    activity: bool,
    agent: Option<(String, PathBuf)>,
    login: bool,
    account: Option<String>,
}

fn launch_spec(st: &St, s: &SpawnReq) -> anyhow::Result<LaunchSpec> {
    let Some(agent) = &s.agent else {
        let cmd = s.cmd.clone().filter(|c| !c.is_empty()).unwrap_or_else(default_shell);
        return Ok(LaunchSpec { cmd, env: vec![], title: None, activity: false, agent: None, login: false, account: None });
    };
    let login = s.login;
    let a = agents::agent(agent).ok_or_else(|| anyhow::anyhow!("unknown agent {agent}"))?;
    let restoring = s.id.is_some();
    let acct = if restoring && s.account.is_none() { None } else { pick_account(st, &a.id, s.account.as_deref())? };
    // "Claude Code · work": the agent and the name the user gave the account.
    let title = acct.as_ref().map_or_else(|| a.name.clone(), |x| format!("{} · {}", a.name, x.name));
    let dir = acct.as_ref().and_then(|x| st.accounts.config_dir(x));
    if login {
        return Ok(LaunchSpec { cmd: a.login.clone(), env: agents::account_env(&a, dir), title: Some(format!("sign in · {title}")), activity: false, agent: None, login: true, account: None });
    }
    let config = dir.clone().unwrap_or_else(|| agents::expand(&a.default_dir));
    let (cmd, env) = agents::launch(&a, dir, &state_dir());
    let activity = a.state != agents::StateSource::ClaudeHooks;
    Ok(LaunchSpec { cmd, env, title: Some(title), activity, agent: Some((a.id, config)), login: false, account: acct.map(|x| x.id) })
}

/// The account a spawn means: by id or (case-insensitive) name; none given, the agent's only
/// account, or none at all (the agent's default config).
fn pick_account(st: &St, agent: &str, wanted: Option<&str>) -> anyhow::Result<Option<agents::Account>> {
    let mine: Vec<_> = st.accounts.list().into_iter().filter(|x| x.agent == agent).collect();
    match wanted {
        Some(w) => mine.iter().find(|x| x.id == w || x.name.eq_ignore_ascii_case(w)).cloned().map(Some).ok_or_else(|| {
            let names: Vec<_> = mine.iter().map(|x| x.name.as_str()).collect();
            anyhow::anyhow!("no {agent} account \"{w}\" (there are: {})", if names.is_empty() { "none".into() } else { names.join(", ") })
        }),
        None if mine.len() == 1 => Ok(mine.into_iter().next()),
        None => Ok(None),
    }
}

/// `.kaptn/out/<id>.md` in the pane's folder: where a helper agent writes its answer.
fn result_file(p: &Pane) -> PathBuf {
    PathBuf::from(&*p.cwd.lock().unwrap()).join(".kaptn").join("out").join(format!("{}.md", p.id))
}

/// The helper's answer, if it's a plain file inside the pane's folder: not a link to somewhere else
/// (whatever runs in the pane can make one, and the answer goes to the agent that asked).
fn read_result(p: &Pane) -> serde_json::Value {
    let file = result_file(p);
    let inside = |f: &std::path::Path| {
        let dir = std::fs::canonicalize(&*p.cwd.lock().unwrap()).ok()?;
        let real = std::fs::canonicalize(f).ok()?;
        (real.starts_with(dir) && std::fs::symlink_metadata(f).ok()?.is_file()).then_some(real)
    };
    if !file.exists() {
        return err(format!("no answer yet: {} doesn't exist", file.display()));
    }
    match inside(&file).map(std::fs::read_to_string) {
        Some(Ok(text)) => serde_json::json!({"t": "result", "text": text, "path": file}),
        Some(Err(e)) => err(format!("reading {}: {e}", file.display())),
        None => err(format!("{} isn't a file in the pane's folder", file.display())),
    }
}

/// Types the first instructions into a new agent pane. Typed rather than passed on the command line,
/// which mangles quotes, newlines and `&` through Windows' `.cmd` shims.
fn deliver(p: Arc<Pane>, prompt: String, asks: Vec<String>) {
    // An answer from an earlier pane with this id (after a restart) mustn't pass for this one's.
    let _ = std::fs::remove_file(result_file(&p));
    let text = format!("{prompt}\n\nWhen you're done, write your complete answer to .kaptn/out/{}.md in this folder (create the folder if needed).", p.id);
    std::thread::spawn(move || {
        for attempt in 1..=5 {
            if !wait_until_ready(&p, &asks) {
                return eprintln!("pane {}: gave up waiting for the agent's input", p.id);
            }
            eprintln!("pane {}: typing its prompt (try {attempt})", p.id);
            p.send_text(&text, false);
            if in_input_box(&p, &prompt) {
                std::thread::sleep(Duration::from_millis(150));
                return p.input(b"\r");
            }
        }
        eprintln!("pane {}: the agent didn't take its prompt after 5 tries", p.id);
    });
}

/// Until the agent can take a prompt: bracketed paste is on (its input is up), none of its own
/// questions is on screen (`asks` in its TOML; while one is, the pane needs you), and the screen has
/// been still for a second. False if the pane is gone or 30 minutes pass.
fn wait_until_ready(p: &Pane, asks: &[String]) -> bool {
    let (mut last, mut steady, mut asked) = (String::new(), 0, false);
    for i in 0..(30 * 60 * 4) {
        if i % 40 == 0 {
            eprintln!("pane {}: waiting for its input (paste {}, still {steady}, asking {asked})", p.id, p.accepts_paste());
        }
        std::thread::sleep(Duration::from_millis(250));
        let screen = p.text(60);
        let asking = asks.iter().any(|a| screen.contains(a.as_str()));
        if asking != asked {
            asked = asking;
            p.set_state(if asking { "needs" } else { "idle" });
        }
        steady = if screen == last { steady + 1 } else { 0 };
        last = screen;
        if !asking && steady >= 4 && p.accepts_paste() {
            return true;
        }
    }
    false
}

/// Whether the prompt just typed (without Enter) shows in the agent's input box within 3 seconds.
/// An agent still starting up can drop what's typed even with its input box drawn; then the caller
/// types it again. Checked on the box rather than on states: startup animations look like work.
fn in_input_box(p: &Pane, prompt: &str) -> bool {
    // Long pastes show as a "[Pasted …]" marker in all three agents' input boxes, short ones as text.
    let head: String = prompt.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default().chars().take(30).collect();
    (0..12).any(|_| {
        std::thread::sleep(Duration::from_millis(250));
        let screen = p.text(60);
        screen.contains("[Pasted") || screen.contains(head.trim())
    })
}

fn spawn_pane(st: &Arc<St>, s: SpawnReq, from: u64) -> serde_json::Value {
    if s.prompt.as_deref().is_some_and(|p| p.trim().is_empty()) {
        return err("the prompt is empty");
    }
    let mut spec = match launch_spec(st, &s) {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    // `kaptn` inside the pane reaches this daemon (also when it runs with its own state dir).
    spec.env.push(("KAPTN_STATE_DIR".into(), state_dir().to_string_lossy().into()));
    let id = s.id.unwrap_or_else(|| st.next_id.fetch_add(1, Ordering::Relaxed));
    let st2 = st.clone();
    let on_exit = move |ok: bool| {
        pane_ended(&st2, id);
        st2.emit(0, serde_json::json!({"t": "exit", "id": id, "ok": ok}));
    };
    let st3 = st.clone();
    let emit = move |v: serde_json::Value| {
        if v["t"] == "state" && v["state"] == "done" {
            let st = st3.clone();
            std::thread::spawn(move || learn_session(&st, id));
            if st3.auto_continue() {
                schedule_resume_if_limited(st3.clone(), id);
            }
        }
        if v["t"] == "cwd" {
            save_panes(&st3);
        }
        st3.emit(0, v)
    };
    let start_dir = s.cwd.clone().map(PathBuf::from).or_else(dirs::home_dir).unwrap_or_else(|| ".".into());
    let mut resumed = None;
    if let Some((agent, config)) = &spec.agent {
        resumed = s.session.as_deref().filter(|id| resume_session(agent, config, &start_dir, id, &mut spec.cmd)).map(String::from);
        if resumed.is_none() && !s.fresh && s.prompt.is_none() {
            resumed = resume_last_session(st, agent, config, &start_dir, &mut spec.cmd);
        }
        if st.settings.lock().unwrap().kaptn_skill {
            agents::install_skill(agent, config);
        }
    }
    let start = start_dir.to_string_lossy();
    let spawn = Spawn { id, title: spec.title, cmd: &spec.cmd, env: &spec.env, cwd: Some(&start), cols: s.cols, rows: s.rows, activity: spec.activity, agent: spec.agent, login: spec.login, account: spec.account };
    match Pane::spawn(spawn, on_exit, emit) {
        Ok(p) => {
            if let Some(sess) = &resumed {
                p.set_session(sess);
            }
            let mut reply = p.info();
            st.panes.lock().unwrap().insert(id, p.clone());
            save_panes(st);
            // Other windows (and every window, for `kaptn pane spawn`) put it in their layout.
            reply["t"] = "pane".into();
            reply["near"] = s.near.into();
            reply["place"] = (from == 0).into(); // a window's own panes reach the layout through that window
            st.emit(from, reply.clone());
            if let (Some(prompt), Some((agent, _))) = (s.prompt, &p.agent) {
                let asks = agents::agent(agent).map(|a| a.asks).unwrap_or_default();
                deliver(p.clone(), prompt, asks);
            }
            reply["t"] = "spawned".into();
            reply
        }
        Err(e) => err(format!("Couldn't start {}: {e}", spec.cmd[0])),
    }
}

/// Resumes conversation `id` (a pane brought back after a restart) when it still exists; false
/// otherwise, and the pane starts as a new one would.
fn resume_session(agent: &str, config: &std::path::Path, cwd: &std::path::Path, id: &str, cmd: &mut Vec<String>) -> bool {
    let Some(a) = agents::agent(agent).filter(|a| !a.resume.is_empty()) else { return false };
    if !sessions::exists(a.usage, config, cwd, id) {
        return false;
    }
    cmd.extend(a.resume.iter().map(|s| s.replace("{id}", id)));
    true
}

/// Picks up the folder's newest conversation (kaptn setting `resume_last`; from before kaptn too, see
/// sessions.rs), unless a pane of the same agent and account already runs in that folder, or another
/// pane has that conversation (one being brought back, say): two panes on one conversation would both
/// write it. The conversation it picked up, if any.
fn resume_last_session(st: &St, agent: &str, config: &std::path::Path, cwd: &std::path::Path, cmd: &mut Vec<String>) -> Option<String> {
    let a = agents::agent(agent).filter(|a| !a.resume.is_empty())?;
    if !st.settings.lock().unwrap().resume_last {
        return None;
    }
    let panes = st.all_panes();
    let same = |p: &Pane| p.agent.as_ref().is_some_and(|(id, dir)| id == agent && dir == config);
    if panes.iter().any(|p| same(p) && sessions::same_dir(std::path::Path::new(&*p.cwd.lock().unwrap()), cwd)) {
        return None;
    }
    let id = sessions::last(a.usage, config, &agents::expand(&a.default_dir), cwd)?;
    let held = st.held.lock().unwrap().values().any(|h| h.session.as_deref() == Some(&id));
    if held || panes.iter().any(|p| p.session().as_deref() == Some(&id)) {
        return None;
    }
    cmd.extend(a.resume.iter().map(|s| s.replace("{id}", &id)));
    Some(id)
}

/// An agent that just finished may have stopped on a usage limit: if so, schedule its "continue".
fn schedule_resume_if_limited(st: Arc<St>, id: u32) {
    let finished = std::time::Instant::now();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500)); // let the agent record its limits
        let Some(p) = st.pane(id) else { return };
        // The user may have typed a new prompt during the delay: then it's theirs, not ours.
        let untouched = *p.state.lock().unwrap() == "done" && p.last_input() < finished;
        if let Some(at) = resume::limited_until(&p, &state_dir()).filter(|_| untouched) {
            p.set_resume(Some(at));
        }
    });
}

/// Sets one setting; unknown keys and wrong types are refused (the client is untrusted input).
fn set_setting(st: &St, key: &str, value: serde_json::Value) -> serde_json::Value {
    let mut s = st.settings.lock().unwrap();
    let mut v = serde_json::to_value(&*s).unwrap();
    if v.get(key).is_none() {
        return err(format!("unknown setting {key}"));
    }
    v[key] = value;
    let new: Settings = match serde_json::from_value(v) {
        Ok(n) => n,
        Err(e) => return err(e),
    };
    if let Err(e) = write_atomic(&settings_path(), &serde_json::to_vec_pretty(&new).unwrap()) {
        return err(e);
    }
    *s = new.clone();
    drop(s);
    if !new.auto_continue {
        st.all_panes().iter().for_each(|p| p.set_resume(None));
    }
    let msg = serde_json::json!({"t": "settings", "settings": new});
    // To every window, this one included: the app acts on settings, not only the settings pop-up.
    st.emit(0, msg.clone());
    msg
}

/// Streams a pane to one client: snapshot, then live bytes; re-snapshots if the client falls behind.
fn forward(p: Arc<Pane>, out: Out) -> tokio::task::JoinHandle<()> {
    let id = p.id.to_le_bytes();
    let frame = move |b: &[u8]| Message::Binary([&id[..], b].concat().into());
    tokio::spawn(async move {
        loop {
            let (snap, mut rx) = p.attach();
            if out.send(frame(&snap)).await.is_err() {
                return;
            }
            loop {
                match rx.recv().await {
                    Ok(b) => {
                        if out.send(frame(&b)).await.is_err() {
                            return;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => break,
                    Err(broadcast::error::RecvError::Closed) => return,
                }
            }
        }
    })
}

fn usage_msg(st: &St) -> serde_json::Value {
    let accounts: Vec<_> = st
        .accounts
        .list()
        .into_iter()
        .map(|a| {
            let usage = agents::agent(&a.agent).map(|agent| usage::read(agent.usage, &st.accounts.resolved_dir(&agent, &a), &state_dir()));
            serde_json::json!({"id": a.id, "agent": a.agent, "name": a.name, "usage": usage})
        })
        .collect();
    serde_json::json!({"t": "usage", "days": usage::DAYS, "accounts": accounts})
}

/// The settings file `file` of `account`; the path always comes from the account, never the client.
fn config_file(st: &St, account: &str, file: &str) -> anyhow::Result<config::File> {
    account_files(st, account)?.into_iter().find(|f| f.id == file).ok_or_else(|| anyhow::anyhow!("no settings file {file}"))
}

fn account_files(st: &St, account: &str) -> anyhow::Result<Vec<config::File>> {
    let a = st.accounts.get(account).ok_or_else(|| anyhow::anyhow!("no account {account}"))?;
    let agent = agents::agent(&a.agent).ok_or_else(|| anyhow::anyhow!("unknown agent {}", a.agent))?;
    Ok(config::files(&agent, &st.accounts.resolved_dir(&agent, &a)))
}

fn config_msg(st: &St, account: &str) -> serde_json::Value {
    let files = match account_files(st, account) {
        Ok(f) => f,
        Err(e) => return err(e),
    };
    let files: Vec<_> = files
        .into_iter()
        .map(|f| match config::read(&f) {
            Ok((values, editable)) => serde_json::json!({"id": f.id, "path": f.path, "values": values, "editable": editable}),
            Err(e) => serde_json::json!({"id": f.id, "path": f.path, "values": {}, "editable": false, "error": e.to_string()}),
        })
        .collect();
    serde_json::json!({"t": "config", "account": account, "files": files})
}

/// Opens a file with the OS's default app for it (creating it first, so there's something to open).
fn open_in_editor(path: &std::path::Path) -> anyhow::Result<()> {
    if !path.exists() {
        std::fs::create_dir_all(path.parent().unwrap())?;
        std::fs::write(path, if path.extension().is_some_and(|e| e == "toml") { "" } else { "{}\n" })?;
    }
    let opener = if cfg!(windows) { "explorer" } else if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    std::process::Command::new(opener).arg(path).spawn()?;
    Ok(())
}

fn accounts_msg(st: &St) -> serde_json::Value {
    let agents: Vec<_> = agents::agents().into_iter().map(|a| serde_json::json!({"id": a.id, "name": a.name})).collect();
    let accounts: Vec<_> = st
        .accounts
        .list()
        .into_iter()
        .map(|a| serde_json::json!({"id": a.id, "agent": a.agent, "name": a.name, "existing": a.existing, "dir": st.accounts.config_dir(&a)}))
        .collect();
    serde_json::json!({"t": "agents", "agents": agents, "accounts": accounts})
}

fn default_shell() -> Vec<String> {
    if cfg!(windows) {
        let sh = if which::which("pwsh").is_ok() { "pwsh" } else { "powershell" };
        vec![sh.into(), "-NoLogo".into()]
    } else {
        vec![std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())]
    }
}
