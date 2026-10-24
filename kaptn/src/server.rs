//! How requests reach the engine: windows over a WebSocket (`/ws`), `kaptn pane` and `kaptn notify`
//! one request per HTTP POST (`/cli`). Both need the daemon's token.
use crate::engine::{dispatch, Answer, Caller, St};
use crate::pane::Pane;
use crate::protocol::{Msg, Req};
use crate::wake::Parent;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc};

/// Origins allowed to open the WebSocket. A missing Origin means a non-browser client (the CLI).
const ORIGINS: &[&str] = &["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost", "http://localhost:1420"];

pub fn router(st: Arc<St>) -> axum::Router {
    axum::Router::new().route("/ws", axum::routing::get(upgrade)).route("/cli", axum::routing::post(cli_request)).with_state(st)
}

type Params = Query<HashMap<String, String>>;

/// The request carries the daemon's token (`token`, compared in constant time).
fn authed(st: &St, q: &HashMap<String, String>) -> bool {
    q.get("token").is_some_and(|t| same(t, &st.token))
}

/// Who signed a `/cli` request: the daemon's token (a terminal), a pane's (`pane_token`: that pane),
/// or a Captain's (the same parameter: its thread, the second). Neither: refused.
fn signer(st: &St, q: &HashMap<String, String>) -> Option<(Caller, Option<u64>)> {
    let by = |pane: Option<u32>| Caller { conn: 0, pane, parent: pane.map(Parent::Pane) };
    if authed(st, q) {
        return Some((by(None), None));
    }
    let t = q.get("pane_token")?;
    let pane = st.all_panes().iter().find(|p| same(t, &p.token)).map(|p| (by(Some(p.id)), None));
    pane.or_else(|| crate::captain::thread_of(st, t).map(|thread| (Caller { parent: Some(Parent::Thread(thread)), ..by(None) }, Some(thread))))
}

pub fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// What `kaptn pane` and agents' hooks may ask: the pane verbs, and reading the accounts and their
/// usage; and `kaptn restart` (not from a pane: see engine.rs). Changing settings or accounts, the
/// layout and raw keystrokes belong to windows.
fn cli_may(req: &Req) -> bool {
    matches!(req, Req::List | Req::Spawn(_) | Req::Send { .. } | Req::Read { .. } | Req::Wait { .. } | Req::Result { .. } | Req::Kill { .. } | Req::Notify { .. } | Req::Agents | Req::Usage { .. } | Req::Models { .. } | Req::Roles { .. } | Req::RoleSave { .. } | Req::FlowFiles { .. } | Req::FlowGet { .. } | Req::FlowCheck { .. } | Req::FlowSave { .. } | Req::FlowRun { .. } | Req::FlowRuns | Req::FlowShow { .. } | Req::FlowDecide { .. } | Req::FlowBudget { .. } | Req::FlowMerge { .. } | Req::FlowStop { .. } | Req::Restart | Req::Projects | Req::ProjectsSave { .. } | Req::Layout | Req::WorkspaceOpen { .. } | Req::Sessions | Req::Diff { .. } | Req::WorktreeEnd { .. } | Req::Worktrees | Req::Commit { .. } | Req::Push { .. } | Req::PrCreate { .. } | Req::Ship { .. } | Req::Plan { .. } | Req::Alert { .. } | Req::Watches | Req::WatchAdd { .. } | Req::WatchSet { .. } | Req::Issues { .. } | Req::Issue { .. } | Req::MyIssues)
}

async fn upgrade(ws: WebSocketUpgrade, Query(q): Params, headers: HeaderMap, State(st): State<Arc<St>>) -> Response {
    let origin_ok = headers.get("origin").is_none_or(|o| {
        let o = o.to_str().unwrap_or_default();
        // Debug builds also accept any localhost dev server (a second dev instance runs on another port).
        ORIGINS.contains(&o) || (cfg!(debug_assertions) && o.starts_with("http://localhost:"))
    });
    if !authed(&st, &q) || !origin_ok {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |s| conn(s, st))
}

/// `kaptn pane …` (cli.rs) and `kaptn notify`: one request per HTTP call, one reply.
async fn cli_request(Query(q): Params, State(st): State<Arc<St>>, body: String) -> Response {
    let Some((by, captain)) = signer(&st, &q) else { return StatusCode::FORBIDDEN.into_response() };
    let reply = match serde_json::from_str::<Req>(&body) {
        Err(e) => Msg::error(e),
        Ok(req) if !cli_may(&req) => Msg::error("not something kaptn pane can do"),
        // The Captain's: some wait for the user's say-so (captain.rs).
        Ok(req) if let Some(thread) = captain => crate::captain::request(&st, thread, req, by).await,
        Ok(req) => match dispatch(&st, req, by) {
            Answer::Now(m) => m,
            Answer::Later(f) => f.await,
        },
    };
    reply.to_json(None).into_response()
}

type Out = mpsc::Sender<Message>;

/// One window. Control is JSON text; terminal bytes are binary frames: u32 LE pane id + bytes.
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
    tasks.push(tokio::spawn(events(st.clone(), me, out.clone())));

    let mut attached: HashMap<u32, tokio::task::JoinHandle<()>> = HashMap::new();
    while let Some(Ok(msg)) = stream.next().await {
        let Message::Text(text) = msg else { continue };
        let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
        let rid = v.get("rid").cloned();
        let answer = match serde_json::from_value::<Req>(v) {
            Err(e) => Answer::Now(Msg::error(e)),
            // Terminal bytes travel on this connection: the one request the engine can't answer.
            Ok(Req::Attach { id, cols, rows }) => Answer::Now(match st.pane(id) {
                Some(p) => {
                    p.resize(cols, rows);
                    if let Some(old) = attached.insert(id, forward(p, out.clone())) {
                        old.abort();
                    }
                    Msg::Ok
                }
                None => Msg::error(format!("no pane {id}")),
            }),
            Ok(req) => dispatch(&st, req, Caller { conn: me, pane: None, parent: None }),
        };
        match answer {
            Answer::Now(m) => reply(&out, m, rid).await,
            Answer::Later(f) => {
                let out = out.clone();
                tasks.retain(|t| !t.is_finished());
                tasks.push(tokio::spawn(async move { reply(&out, f.await, rid).await }));
            }
        }
    }
    // A window's waits and streams end with its connection.
    tasks.into_iter().chain(attached.into_values()).for_each(|t| t.abort());
}

/// Every request with a `rid` gets exactly one reply, so the window never waits forever. One without
/// gets it too, unless it's a bare "ok".
async fn reply(out: &Out, m: Msg, rid: Option<serde_json::Value>) {
    if rid.is_some() || !matches!(m, Msg::Ok) {
        let _ = out.send(Message::Text(m.to_json(rid.as_ref()).into())).await;
    }
}

/// Passes the daemon's events to the window, except its own (it has them as replies).
async fn events(st: Arc<St>, me: u64, out: Out) {
    let mut events = st.events.subscribe();
    loop {
        let e = match events.recv().await {
            Ok((from, _)) if from == me => continue,
            Ok((_, e)) => e,
            Err(broadcast::error::RecvError::Lagged(_)) => Msg::Resync.to_json(None),
            Err(broadcast::error::RecvError::Closed) => break,
        };
        if out.send(Message::Text(e.into())).await.is_err() {
            break;
        }
    }
}

/// Streams a pane to one window: snapshot, then live bytes; re-snapshots if the window falls behind.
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
