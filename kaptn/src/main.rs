mod pane;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use pane::Pane;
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

fn state_dir() -> PathBuf {
    dirs::data_local_dir().expect("no local data dir").join("kaptn")
}

fn info_path() -> PathBuf {
    state_dir().join("daemon.json")
}

fn main() -> anyhow::Result<()> {
    match std::env::args().nth(1).as_deref() {
        Some("daemon") => daemon(),
        Some("ensure") => ensure(),
        _ => {
            eprintln!("usage: kaptn daemon | kaptn ensure");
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
    let mut cmd = std::process::Command::new(std::env::current_exe()?);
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
    /// Projects, tabs and split trees. The UI owns the shape; the daemon keeps and shares it.
    layout: Mutex<serde_json::Value>,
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
    });
    let app = axum::Router::new().route("/ws", axum::routing::get(upgrade)).with_state(st);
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
    let origin_ok = headers.get("origin").is_none_or(|o| ORIGINS.iter().any(|a| o == a));
    if !token_ok || !origin_ok {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |s| conn(s, st))
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
// `rid`, when a request carries one, is echoed in its reply.
enum Req {
    List,
    Spawn { cmd: Option<Vec<String>>, cwd: Option<String>, cols: u16, rows: u16 },
    Attach { id: u32, cols: u16, rows: u16 },
    Detach { id: u32 },
    Input { id: u32, data: String },
    Resize { id: u32, cols: u16, rows: u16 },
    Kill { id: u32 },
    Layout,
    SetLayout { layout: serde_json::Value },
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
            let mut panes: Vec<_> = st.panes.lock().unwrap().values().map(|p| serde_json::json!({"id": p.id, "title": p.title, "cwd": *p.cwd.lock().unwrap()})).collect();
            panes.sort_by_key(|p| p["id"].as_u64());
            Some(serde_json::json!({"t": "panes", "panes": panes}))
        }
        Req::Spawn { cmd, cwd, cols, rows } => {
            let id = st.next_id.fetch_add(1, Ordering::Relaxed);
            let cmd = cmd.filter(|c| !c.is_empty()).unwrap_or_else(default_shell);
            let st2 = st.clone();
            let on_exit = move || {
                st2.panes.lock().unwrap().remove(&id);
                let _ = st2.events.send((0, serde_json::json!({"t": "exit", "id": id}).to_string()));
            };
            let st3 = st.clone();
            let on_cwd = move |cwd: &str| {
                let _ = st3.events.send((0, serde_json::json!({"t": "cwd", "id": id, "cwd": cwd}).to_string()));
            };
            Some(match Pane::spawn(id, &cmd, cwd.as_deref(), cols, rows, on_exit, on_cwd) {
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

fn default_shell() -> Vec<String> {
    if cfg!(windows) {
        let sh = if which::which("pwsh").is_ok() { "pwsh" } else { "powershell" };
        vec![sh.into(), "-NoLogo".into()]
    } else {
        vec![std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())]
    }
}
