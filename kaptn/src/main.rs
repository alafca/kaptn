mod agents;
mod config;
mod pane;
mod resume;
mod statusline;
mod usage;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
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
        Some("notify") => notify(std::env::args().nth(2).unwrap_or_default()),
        Some("statusline") => statusline::run(&state_dir()),
        _ => {
            eprintln!("usage: kaptn daemon | kaptn ensure | kaptn notify <working|needs|done|idle>");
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
/// updating kaptn never hits "file in use" on Windows. Copies from earlier daemons are removed when no
/// longer running (a running one is locked, so its delete just fails).
fn daemon_copy() -> anyhow::Result<PathBuf> {
    let bin = state_dir().join("bin");
    if let Ok(old) = std::fs::read_dir(&bin) {
        old.flatten().for_each(|d| drop(std::fs::remove_dir_all(d.path())));
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis();
    let dir = bin.join(stamp.to_string());
    std::fs::create_dir_all(&dir)?;
    let exe = std::env::current_exe()?;
    let copy = dir.join(exe.file_name().unwrap()); // keeps the name `kaptn`, so panes can run `kaptn …`
    std::fs::copy(&exe, &copy)?;
    Ok(copy)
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
fn notify(state: String) -> anyhow::Result<()> {
    use std::io::{Read, Write};
    let (Ok(pane), Some(info)) = (std::env::var("KAPTN_PANE_ID"), running()) else { return Ok(()) };
    if let Ok(mut s) = std::net::TcpStream::connect(("127.0.0.1", info.port)) {
        let _ = write!(s, "POST /notify?token={}&pane={pane}&state={state} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", info.token);
        let _ = s.read_to_end(&mut Vec::new());
    }
    Ok(())
}

fn running() -> Option<DaemonInfo> {
    let info: DaemonInfo = serde_json::from_slice(&std::fs::read(info_path()).ok()?).ok()?;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], info.port));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)).ok()?;
    Some(info)
}

struct St {
    token: String,
    panes: Mutex<HashMap<u32, Arc<Pane>>>,
    next_id: AtomicU32,
    /// JSON events for every connected client, tagged with the sending connection (0 = daemon).
    events: broadcast::Sender<(u64, String)>,
    next_conn: AtomicU64,
    /// Workspaces, tabs and split trees. The UI owns the shape; the daemon keeps and shares it.
    layout: Mutex<serde_json::Value>,
    accounts: agents::Accounts,
    /// kaptn's own settings (`<state>/settings.json`), e.g. `auto_continue`.
    settings: Mutex<serde_json::Value>,
}

fn settings_path() -> PathBuf {
    state_dir().join("settings.json")
}

impl St {
    fn auto_continue(&self) -> bool {
        self.settings.lock().unwrap()["auto_continue"].as_bool().unwrap_or(false)
    }

    fn emit(&self, from: u64, v: serde_json::Value) {
        let _ = self.events.send((from, v.to_string()));
    }
}

fn layout_path() -> PathBuf {
    state_dir().join("layout.json")
}

#[tokio::main]
async fn daemon() -> anyhow::Result<()> {
    if running().is_some() {
        anyhow::bail!("a daemon is already running");
    }
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).map_err(|e| anyhow::anyhow!("{e}"))?;
    let token: String = raw.iter().map(|b| format!("{b:02x}")).collect();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let info = DaemonInfo { port: listener.local_addr()?.port(), token: token.clone(), pid: std::process::id() };
    write_private(&info_path(), &serde_json::to_vec(&info)?)?;
    eprintln!("kaptn daemon on 127.0.0.1:{}", info.port);

    let layout = std::fs::read(layout_path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(serde_json::Value::Null);
    let st = Arc::new(St {
        token,
        panes: Default::default(),
        next_id: AtomicU32::new(1),
        events: broadcast::channel(64).0,
        next_conn: AtomicU64::new(1),
        layout: Mutex::new(layout),
        accounts: agents::Accounts::new(&state_dir()),
        settings: Mutex::new(std::fs::read(settings_path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_else(|| serde_json::json!({}))),
    });
    let ticking = st.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let panes: Vec<_> = ticking.panes.lock().unwrap().values().cloned().collect();
            panes.iter().for_each(|p| p.tick());
            // Due automatic "continue"s (the setting may have been turned off meanwhile).
            for p in panes.iter().filter(|p| p.resume_at.lock().unwrap().is_some_and(|at| at <= resume::now())) {
                p.set_resume(None);
                if ticking.auto_continue() && *p.state.lock().unwrap() != "working" {
                    p.input(b"\x1b[200~continue\x1b[201~");
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    p.input(b"\r");
                }
            }
        }
    });
    let app = axum::Router::new()
        .route("/ws", axum::routing::get(upgrade))
        .route("/notify", axum::routing::post(notified))
        .with_state(st);
    axum::serve(listener, app).await?;
    Ok(())
}

/// Writes a file only the current user can read. On Windows the per-user app-data dir already is.
fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(path.parent().unwrap())?;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    std::io::Write::write_all(&mut opts.open(path)?, bytes)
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
    let pane = q.get("pane").and_then(|p| p.parse().ok()).and_then(|id: u32| st.panes.lock().unwrap().get(&id).cloned());
    match pane {
        Some(p) => {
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
    /// `agent` (+ optional `account`) launches an agent; otherwise `cmd`, or the default shell.
    /// `login`: run the agent's sign-in command for `account` instead of the agent itself.
    Spawn {
        cmd: Option<Vec<String>>,
        agent: Option<String>,
        account: Option<String>,
        #[serde(default)]
        login: bool,
        cwd: Option<String>,
        cols: u16,
        rows: u16,
    },
    Attach { id: u32, cols: u16, rows: u16 },
    Detach { id: u32 },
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

type Out = mpsc::UnboundedSender<Message>;

/// One client. Control is JSON text; terminal bytes are binary frames: u32 LE pane id + bytes.
async fn conn(socket: WebSocket, st: Arc<St>) {
    let me = st.next_conn.fetch_add(1, Ordering::Relaxed);
    let (mut sink, mut stream) = socket.split();
    // ponytail: unbounded queue per client; add backpressure if a slow remote client ever matters.
    let (out, mut rx) = mpsc::unbounded_channel::<Message>();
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
        while let Ok((from, e)) = events.recv().await {
            if from != me && o.send(Message::Text(e.into())).is_err() {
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
            Err(e) => Some(serde_json::json!({"t": "error", "error": e.to_string()})),
            Ok(req) => handle(req, me, &st, &out, &mut attached),
        };
        if let Some(mut r) = reply {
            if let Some(rid) = rid {
                r["rid"] = rid;
            }
            let _ = out.send(Message::Text(r.to_string().into()));
        }
    }
    tasks.into_iter().chain(attached.into_values()).for_each(|t| t.abort());
}

fn handle(
    req: Req,
    me: u64,
    st: &Arc<St>,
    out: &Out,
    attached: &mut HashMap<u32, tokio::task::JoinHandle<()>>,
) -> Option<serde_json::Value> {
    let pane = |id| st.panes.lock().unwrap().get(&id).cloned();
    match req {
        Req::List => {
            let mut panes: Vec<_> = st.panes.lock().unwrap().values().map(|p| serde_json::json!({"id": p.id, "title": p.title, "cwd": *p.cwd.lock().unwrap(), "state": *p.state.lock().unwrap(), "resume_at": *p.resume_at.lock().unwrap()})).collect();
            panes.sort_by_key(|p| p["id"].as_u64());
            Some(serde_json::json!({"t": "panes", "panes": panes}))
        }
        Req::Spawn { cmd, agent, account, login, cwd, cols, rows } => {
            let id = st.next_id.fetch_add(1, Ordering::Relaxed);
            let mut agent_info = None;
            let (cmd, env, title, activity) = match agent {
                Some(agent) => {
                    let Some(a) = agents::agents().into_iter().find(|a| a.id == agent) else {
                        return Some(serde_json::json!({"t": "error", "error": format!("unknown agent {agent}")}));
                    };
                    let acct = account.and_then(|id| st.accounts.list().into_iter().find(|x| x.id == id && x.agent == a.id));
                    let title = match &acct {
                        // "Claude Code · work": the agent and the name the user gave the account.
                        Some(x) => format!("{} · {}", a.name, x.name),
                        None => a.name.clone(),
                    };
                    let dir = acct.as_ref().and_then(|x| st.accounts.config_dir(x));
                    // Where this agent's limits are recorded: its config dir, or its usual one.
                    let home = dirs::home_dir().unwrap_or_default();
                    let usual = match a.id.as_str() {
                        "claude" => home.join(".claude"),
                        "codex" => home.join(".codex"),
                        _ => home.join(".local").join("share"),
                    };
                    agent_info = (!login).then(|| (a.id.clone(), dir.clone().unwrap_or(usual)));
                    if login {
                        (a.login.clone(), agents::account_env(&a, dir), Some(format!("login · {title}")), false)
                    } else {
                        let (cmd, env) = agents::launch(&a, dir, &state_dir());
                        (cmd, env, Some(title), a.state != agents::StateSource::ClaudeHooks)
                    }
                }
                None => (cmd.filter(|c| !c.is_empty()).unwrap_or_else(default_shell), vec![], None, false),
            };
            let st2 = st.clone();
            let on_exit = move |ok: bool| {
                st2.panes.lock().unwrap().remove(&id);
                st2.emit(0, serde_json::json!({"t": "exit", "id": id, "ok": ok}));
            };
            let st3 = st.clone();
            let emit = move |v: serde_json::Value| {
                // An agent that finished may have stopped on a usage limit: schedule its "continue".
                if v["t"] == "state" && v["state"] == "done" && st3.auto_continue() {
                    let st4 = st3.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(500)); // let the limit message and status line land
                        if let Some(p) = st4.panes.lock().unwrap().get(&id).cloned() {
                            if let Some(at) = resume::limited_until(&p, &state_dir()) {
                                p.set_resume(Some(at));
                            }
                        }
                    });
                }
                st3.emit(0, v)
            };
            let spawn = Spawn { id, title, cmd: &cmd, env: &env, cwd: cwd.as_deref(), cols, rows, activity, agent: agent_info };
            Some(match Pane::spawn(spawn, on_exit, emit) {
                Ok(p) => {
                    let reply = serde_json::json!({"t": "spawned", "id": id, "title": p.title, "cwd": *p.cwd.lock().unwrap()});
                    st.panes.lock().unwrap().insert(id, p);
                    reply
                }
                Err(e) => serde_json::json!({"t": "error", "error": format!("{}: {e}", cmd[0])}),
            })
        }
        Req::Attach { id, cols, rows } => {
            let Some(p) = pane(id) else { return Some(serde_json::json!({"t": "error", "error": format!("no pane {id}")})) };
            p.resize(cols, rows);
            if let Some(old) = attached.insert(id, forward(p, out.clone())) {
                old.abort();
            }
            None
        }
        Req::Detach { id } => {
            attached.remove(&id).map(|t| t.abort());
            None
        }
        Req::Input { id, data } => pane(id).map(|p| p.input(data.as_bytes())).and(None),
        Req::Resize { id, cols, rows } => pane(id).map(|p| p.resize(cols, rows)).and(None),
        Req::Kill { id } => pane(id).map(|p| p.kill()).and(None),
        Req::Agents => Some(accounts_msg(st)),
        Req::Config { account } => Some(config_msg(st, &account)),
        Req::Settings => Some(serde_json::json!({"t": "settings", "settings": *st.settings.lock().unwrap()})),
        Req::SetSetting { key, value } => {
            let msg = {
                // Released before anything below reads the settings again (the lock isn't reentrant).
                let mut s = st.settings.lock().unwrap();
                s[key.as_str()] = value;
                if let Err(e) = write_private(&settings_path(), &serde_json::to_vec_pretty(&*s).unwrap()) {
                    return Some(serde_json::json!({"t": "error", "error": e.to_string()}));
                }
                serde_json::json!({"t": "settings", "settings": *s})
            };
            st.emit(me, msg.clone());
            if !st.auto_continue() {
                st.panes.lock().unwrap().values().for_each(|p| p.set_resume(None));
            }
            Some(msg)
        }
        Req::SetConfig { account, file, key, value } => Some(
            match config_file(st, &account, &file).and_then(|f| config::write(&f, &key, &value)) {
                Ok(()) => config_msg(st, &account),
                Err(e) => serde_json::json!({"t": "error", "error": e.to_string()}),
            },
        ),
        Req::OpenConfig { account, file } => match config_file(st, &account, &file).and_then(|f| open_in_editor(&f.path)) {
            Ok(()) => None,
            Err(e) => Some(serde_json::json!({"t": "error", "error": e.to_string()})),
        },
        // Scanning transcripts takes a moment; don't hold up this worker's other tasks.
        Req::Usage => Some(tokio::task::block_in_place(|| usage_msg(st))),
        Req::AddAccount { agent, name, existing } => Some(match st.accounts.add(&agent, &name, existing) {
            Ok(acct) => {
                st.emit(me, accounts_msg(st));
                serde_json::json!({"t": "account", "account": acct})
            }
            Err(e) => serde_json::json!({"t": "error", "error": e.to_string()}),
        }),
        Req::RemoveAccount { id } => {
            if let Err(e) = st.accounts.remove(&id) {
                return Some(serde_json::json!({"t": "error", "error": e.to_string()}));
            }
            st.emit(me, accounts_msg(st));
            Some(accounts_msg(st))
        }
        Req::Seen { id } => {
            if let Some(p) = pane(id).filter(|p| *p.state.lock().unwrap() == "done") {
                p.set_state("idle");
            }
            None
        }
        Req::Layout => Some(serde_json::json!({"t": "layout", "layout": st.layout.lock().unwrap().clone()})),
        Req::SetLayout { layout } => {
            if let Err(e) = std::fs::write(layout_path(), layout.to_string()) {
                eprintln!("saving layout: {e}");
            }
            let msg = serde_json::json!({"t": "layout", "layout": layout}).to_string();
            *st.layout.lock().unwrap() = layout;
            let _ = st.events.send((me, msg));
            None
        }
    }
}

/// Streams a pane to one client: snapshot, then live bytes; re-snapshots if the client falls behind.
fn forward(p: Arc<Pane>, out: Out) -> tokio::task::JoinHandle<()> {
    let id = p.id.to_le_bytes();
    let frame = move |b: &[u8]| Message::Binary([&id[..], b].concat().into());
    tokio::spawn(async move {
        loop {
            let (snap, mut rx) = p.attach();
            if out.send(frame(&snap)).is_err() {
                return;
            }
            loop {
                match rx.recv().await {
                    Ok(b) => {
                        if out.send(frame(&b)).is_err() {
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
    let home = dirs::home_dir().unwrap_or_default();
    let accounts: Vec<_> = st
        .accounts
        .list()
        .into_iter()
        .map(|a| {
            let dir = st.accounts.config_dir(&a);
            let usage = match a.agent.as_str() {
                "claude" => {
                    let config = dir.unwrap_or_else(|| home.join(".claude"));
                    serde_json::to_value(usage::claude(&config, &statusline::limits_file(&state_dir(), &config)))
                }
                "codex" => serde_json::to_value(usage::codex(&dir.unwrap_or_else(|| home.join(".codex")))),
                "opencode" => {
                    let data = dir.unwrap_or_else(|| home.join(".local").join("share"));
                    serde_json::to_value(usage::opencode(&data.join("opencode").join("opencode.db")))
                }
                _ => Ok(serde_json::Value::Null),
            };
            serde_json::json!({"id": a.id, "agent": a.agent, "name": a.name, "usage": usage.unwrap_or_default()})
        })
        .collect();
    serde_json::json!({"t": "usage", "days": usage::DAYS, "accounts": accounts})
}

/// The settings file `file` of `account`; the path always comes from the account, never the client.
fn config_file(st: &St, account: &str, file: &str) -> anyhow::Result<config::File> {
    let a = st.accounts.list().into_iter().find(|a| a.id == account).ok_or_else(|| anyhow::anyhow!("no account {account}"))?;
    let dir = st.accounts.config_dir(&a);
    config::files(&a.agent, dir.as_deref()).into_iter().find(|f| f.id == file).ok_or_else(|| anyhow::anyhow!("no settings file {file}"))
}

fn config_msg(st: &St, account: &str) -> serde_json::Value {
    let Some(a) = st.accounts.list().into_iter().find(|a| a.id == account) else {
        return serde_json::json!({"t": "error", "error": format!("no account {account}")});
    };
    let dir = st.accounts.config_dir(&a);
    let files: Vec<_> = config::files(&a.agent, dir.as_deref())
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
    let mut cmd = if cfg!(windows) {
        let mut c = std::process::Command::new("explorer");
        c.arg(path);
        c
    } else if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("open");
        c.arg(path);
        c
    } else {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(path);
        c
    };
    cmd.spawn()?;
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
