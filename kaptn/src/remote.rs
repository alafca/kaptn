//! Remote access: a second door, for paired devices (a phone, through Tailscale's `serve`). It's
//! apart from the windows' door: it never takes the daemon's token (anything in a pane can read
//! that), only a device's, and each request is checked against what that device may do. It serves
//! the phone page too (`app/dist-phone`, built into the daemon: build.rs).
use crate::engine::{dispatch, Answer, Caller, St};
use crate::protocol::{Msg, Req};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

include!(concat!(env!("OUT_DIR"), "/phone.rs"));

/// What a device may do besides watching (what needs you, what runs, a pane's screen as text):
/// answer (allow or deny, message the Captain), drive (start and stop agents), type into terminals.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Perms {
    pub answer: bool,
    pub drive: bool,
    pub typing: bool,
}

/// A paired device, as Settings lists it. `seen`: when it last connected (unix ms).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub perms: Perms,
    pub added: i64,
    #[serde(default)]
    pub seen: i64,
}

/// `<state>/devices.json`: each device with its key.
// ponytail: keys kept as they are, like daemon.json's token (the same user's files); hashed when
// the state dir needs to be safe from that user's other programs.
#[derive(Serialize, Deserialize, Clone)]
struct Stored {
    #[serde(flatten)]
    device: Device,
    token: String,
    /// Where its notifications go, once it asked for them (push.rs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    push: Option<crate::push::Sub>,
}

/// A pairing on offer: its one-time code, what the device will be allowed, until when, and how
/// many wrong codes were tried (a few, and it's gone).
struct Offer {
    code: String,
    perms: Perms,
    until: Instant,
    misses: u8,
}

const OFFER_FOR: Duration = Duration::from_secs(5 * 60);
static OFFER: Mutex<Option<Offer>> = Mutex::new(None);
/// One change at a time to devices.json.
static CHANGING: Mutex<()> = Mutex::new(());

/// Where the devices are kept: the state dir (tests: a folder of their own).
fn dir() -> PathBuf {
    crate::state_dir()
}

/// The devices, to read (one that can't be read: none, logged; nothing is written from this).
fn load(dir: &std::path::Path) -> Vec<Stored> {
    crate::files::read_state(&dir.join("devices.json")).unwrap_or_else(|e| (eprintln!("{e}"), None).1).unwrap_or_default()
}

/// A change to the devices: never written over a file that couldn't be read (`change_list`).
fn change<T>(dir: &std::path::Path, f: impl FnOnce(&mut Vec<Stored>) -> T) -> anyhow::Result<T> {
    crate::files::change_list(&dir.join("devices.json"), &CHANGING, f).map(|(_, out)| out)
}

pub fn devices() -> Vec<Device> {
    load(&dir()).into_iter().map(|s| s.device).collect()
}

/// A device's name or permissions changed; a connection it has open goes by the new ones at its
/// next request.
pub fn set(id: &str, name: Option<String>, perms: Option<Perms>) -> anyhow::Result<()> {
    let found = change(&dir(), |all| {
        let d = all.iter_mut().find(|s| s.device.id == id)?;
        if let Some(n) = name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
            d.device.name = n.into();
        }
        if let Some(p) = perms {
            d.device.perms = p;
        }
        Some(())
    })?;
    found.ok_or_else(|| anyhow::anyhow!("no device {id}"))
}

/// The devices that asked for notifications, and where each one's go.
pub fn subscriptions() -> Vec<(String, crate::push::Sub)> {
    load(&dir()).into_iter().filter_map(|s| Some((s.device.id, s.push?))).collect()
}

/// Device `id`'s notifications: going to `sub`, or (None) not any more.
pub fn set_push(id: &str, sub: Option<crate::push::Sub>) -> anyhow::Result<()> {
    swap_push(&dir(), id, None, sub)
}

/// Device `id`'s notifications off, its subscription `gone` having ended: only if it's still that
/// one (the phone may have subscribed anew while a notification to the old one was on its way).
pub fn drop_push(id: &str, gone: &crate::push::Sub) -> anyhow::Result<()> {
    swap_push(&dir(), id, Some(gone), None)
}

/// Device `id`'s subscription set to `to`, if it's `from` (None: whatever it is).
fn swap_push(dir: &std::path::Path, id: &str, from: Option<&crate::push::Sub>, to: Option<crate::push::Sub>) -> anyhow::Result<()> {
    change(dir, |all| {
        if let Some(s) = all.iter_mut().find(|s| s.device.id == id && from.is_none_or(|f| s.push.as_ref() == Some(f))) {
            s.push = to;
        }
    })
}

/// Forgets the device: its key works no more, and its open connection ends at once.
pub fn remove(id: &str) -> anyhow::Result<()> {
    remove_in(&dir(), id)
}

fn remove_in(dir: &std::path::Path, id: &str) -> anyhow::Result<()> {
    change(dir, |all| all.retain(|s| s.device.id != id))?;
    REVOKED.send_modify(|n| *n += 1);
    Ok(())
}

/// Bumped when a device is removed or the door closes: open device connections check theirs may go on.
static REVOKED: std::sync::LazyLock<tokio::sync::watch::Sender<u64>> = std::sync::LazyLock::new(|| tokio::sync::watch::channel(0).0);

/// A one-time code for pairing a device that will be allowed `perms`, good for five minutes (one at
/// a time: a new one replaces the last).
pub fn offer(perms: Perms) -> String {
    let code = crate::lifecycle::secret().chars().filter(char::is_ascii_alphanumeric).take(12).collect::<String>();
    *OFFER.lock().unwrap() = Some(Offer { code: code.clone(), perms, until: Instant::now() + OFFER_FOR, misses: 0 });
    code
}

/// Pairs the device that brings the code on offer: its key (the device keeps it), and it, listed.
fn pair(dir: &std::path::Path, code: &str, name: &str) -> anyhow::Result<(String, Device)> {
    let perms = {
        let mut offer = OFFER.lock().unwrap();
        let o = offer.as_mut().filter(|o| o.until > Instant::now()).ok_or_else(|| anyhow::anyhow!("no pairing on offer: start one in kaptn's Settings → Remote access"))?;
        if !crate::server::same(code, &o.code) {
            o.misses += 1;
            if o.misses >= 5 {
                *offer = None; // guessing: the offer goes
            }
            anyhow::bail!("that pairing code isn't the one on offer");
        }
        offer.take().map(|o| o.perms).unwrap_or_default()
    };
    let now = crate::resume::now_ms();
    let name = Some(name.trim()).filter(|n| !n.is_empty()).unwrap_or("A phone").chars().take(60).collect();
    let device = Device { id: format!("d{now}"), name, perms, added: now, seen: now };
    let token = crate::lifecycle::secret();
    change(dir, |all| all.push(Stored { device: device.clone(), token: token.clone(), push: None }))?;
    Ok((token, device))
}

/// The device whose key `token` is (marked as seen now).
fn by_token(dir: &std::path::Path, token: &str) -> Option<Device> {
    let found = load(dir).into_iter().find(|s| crate::server::same(token, &s.token))?.device;
    let now = crate::resume::now_ms();
    let _ = change(dir, |all| all.iter_mut().filter(|s| s.device.id == found.id).for_each(|s| s.device.seen = now));
    Some(found)
}

/// Whether a device allowed `p` may ask `req`. Watching is always allowed; anything not named here
/// (settings, accounts, files, deleting, merging) stays on the computer. Allowing what the Captain
/// asks is checked further against what it asks (`answer`).
// ponytail: answering includes messaging the Captain, which starts agents on its own (no approval
// needed for those): answer is close to drive. Gate the Captain's own spawns by the device that
// asked, if a watch-and-answer-only phone is ever wanted.
pub fn may(p: &Perms, req: &Req) -> bool {
    use Req::*;
    match req {
        List | Layout | Agents | Read { .. } | Usage { .. } | Alerts | Watches | Notes | CaptainThreads | CaptainThread { .. } | MyIssues | Projects | Settings | Ship { .. } | Finished | Worktrees | FlowRuns | DeviceMe | Offset { .. } | Models { .. } | PushKey | PushSet { .. } => true,
        Approve { .. } | CaptainSend { .. } | CaptainStop { .. } | CaptainRevoke { .. } | AlertClear { .. } | NoteSet { .. } | Seen { .. } => p.answer,
        // An agent, not a shell or a command of its own (that's typing), nor a sign-in.
        Spawn(s) if s.login || s.tracker.is_some() => false,
        Spawn(s) if s.agent.is_some() && s.cmd.is_none() => p.drive || p.typing,
        Spawn(_) => p.typing,
        Kill { .. } => p.drive,
        Input { .. } | Send { .. } => p.typing,
        _ => false,
    }
}

// ---- the door ----

type Params = axum::extract::Query<std::collections::HashMap<String, String>>;

fn router(st: Arc<St>) -> axum::Router {
    use axum::routing::{get, post};
    axum::Router::new().route("/ws", get(upgrade)).route("/me", get(me)).route("/pair", post(pair_request)).fallback(get(file)).with_state(st)
}

/// The phone page's files (`/` is its phone.html); a path it lacks gets the page too (a link into it).
async fn file(uri: axum::http::Uri) -> axum::response::Response {
    use axum::response::IntoResponse;
    let path = uri.path().trim_start_matches('/');
    let found = PHONE.iter().find(|(p, _)| *p == path).or_else(|| PHONE.iter().find(|(p, _)| *p == "phone.html"));
    let Some((name, bytes)) = found else {
        return (axum::http::StatusCode::NOT_FOUND, "kaptn was built without its phone page (pnpm build:phone, then build kaptn again)").into_response();
    };
    ([(axum::http::header::CONTENT_TYPE, content_type(name)), (axum::http::header::CACHE_CONTROL, "no-cache")], *bytes).into_response()
}

fn content_type(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or_default() {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript",
        "css" => "text/css",
        "webmanifest" => "application/manifest+json",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        _ => "application/octet-stream",
    }
}

#[derive(Deserialize)]
struct PairAsk {
    code: String,
    #[serde(default)]
    name: String,
}

/// A device pairing with a code: its key and itself, or why not. Said on Home too: a pairing the
/// user didn't make (anything that read the daemon's token could start one) doesn't go unseen.
async fn pair_request(axum::extract::State(st): axum::extract::State<Arc<St>>, axum::Json(ask): axum::Json<PairAsk>) -> axum::response::Response {
    use axum::response::IntoResponse;
    match pair(&dir(), &ask.code, &ask.name) {
        Ok((token, device)) => {
            crate::alerts::add(&st, &format!("{} was paired for remote access ({})", device.name, said(&device.perms)), None, None);
            axum::Json(serde_json::json!({"token": token, "device": device})).into_response()
        }
        Err(e) => (axum::http::StatusCode::FORBIDDEN, axum::Json(serde_json::json!({"error": e.to_string()}))).into_response(),
    }
}

/// Whether the key in `device` is a paired device's (a removed phone learns it is, and pairs again).
async fn me(axum::extract::Query(q): Params) -> axum::http::StatusCode {
    let known = q.get("device").is_some_and(|t| load(&dir()).iter().any(|s| crate::server::same(t, &s.token)));
    if known { axum::http::StatusCode::NO_CONTENT } else { axum::http::StatusCode::FORBIDDEN }
}

/// A device's connection: its key in `device`.
async fn upgrade(ws: axum::extract::ws::WebSocketUpgrade, axum::extract::Query(q): Params, axum::extract::State(st): axum::extract::State<Arc<St>>) -> axum::response::Response {
    use axum::response::IntoResponse;
    let Some(device) = q.get("device").and_then(|t| by_token(&dir(), t)) else { return axum::http::StatusCode::FORBIDDEN.into_response() };
    ws.on_upgrade(move |s| crate::server::conn(s, st, Some(device)))
}

/// What a device may do, in words: "watch, answer, start agents, type".
pub fn said(p: &Perms) -> String {
    let mut can = vec!["watch"];
    can.extend([(p.answer, "answer"), (p.drive, "start agents"), (p.typing, "type into terminals")].into_iter().filter(|(on, _)| *on).map(|(_, w)| w));
    can.join(", ")
}

/// What a device asks: answered as a window's request is, if its permissions (read again: they can
/// change while it's connected) allow it.
pub fn answer(st: &Arc<St>, device: &str, req: Req, by: Caller) -> Answer {
    // Remote access turned off: an open connection gets nothing more (it's being closed).
    if !st.settings.lock().unwrap().remote {
        return Answer::Now(Msg::error("remote access is off on the computer"));
    }
    let Some(d) = devices().into_iter().find(|d| d.id == device) else { return Answer::Now(Msg::error("this device was removed")) };
    if !may(&d.perms, &req) || !may_allow(st, &d.perms, &req) {
        return Answer::Now(Msg::error("this device isn't allowed that (Settings → Remote access on the computer)"));
    }
    match req {
        Req::DeviceMe => Answer::Now(Msg::Device { device: d }),
        // Its own notifications, on or off (the phone asks; nothing else may for it).
        Req::PushSet { sub } => Answer::Now(sub.as_ref().map_or(Ok(()), crate::push::check).and_then(|()| set_push(&d.id, sub)).map_or_else(Msg::error, |()| Msg::Ok)),
        // As from outside a window: kaptn places a pane it starts, and closes a pane's own tab with it
        // (the phone has no layout of its own to place them in).
        Req::Spawn(_) | Req::Kill { .. } => dispatch(st, req, Caller { conn: 0, ..by }),
        _ => dispatch(st, req, by),
    }
}

/// Allowing what the Captain waits on needs the power it uses: a shell's, typing; anything else it
/// asks for (closing, committing, running a flow…), starting and stopping agents. Denying never does.
fn may_allow(st: &St, p: &Perms, req: &Req) -> bool {
    let Req::Approve { id, allow: true, .. } = req else { return true };
    match crate::captain::waiting_kind(st, *id) {
        Some(crate::captain::Kind::OpenShell | crate::captain::Kind::TypeIntoShell) => p.typing,
        Some(_) => p.drive,
        None => true, // not waiting any more: the Captain says so
    }
}

/// Ends when device `id` is removed, or the door it came through closes or moves (its connection
/// would outlive the listener: axum runs each in a task of its own).
pub async fn removed(id: String) {
    let mut bumps = REVOKED.subscribe();
    let port = OPEN.lock().unwrap().as_ref().map(|(p, _)| *p);
    while bumps.changed().await.is_ok() {
        let still = OPEN.lock().unwrap().as_ref().map(|(p, _)| *p) == port && port.is_some();
        if !still || !devices().iter().any(|d| d.id == id) {
            return;
        }
    }
    std::future::pending::<()>().await;
}

/// The door, while it's open: on or off as the `remote` setting says (and on its port).
static OPEN: Mutex<Option<(u16, tokio::task::JoinHandle<()>)>> = Mutex::new(None);

/// Opens or closes the door as the settings say: at start, and whenever they change.
pub fn apply(st: &Arc<St>) {
    let (on, port) = {
        let s = st.settings.lock().unwrap();
        (s.remote, s.remote_port)
    };
    let mut open = OPEN.lock().unwrap();
    if open.as_ref().is_some_and(|(p, _)| *p == port) == on {
        return; // as it should be
    }
    if let Some((_, task)) = open.take() {
        task.abort();
    }
    let closed = open.is_none();
    drop(open);
    if closed {
        REVOKED.send_modify(|n| *n += 1); // its open connections end too
    }
    let mut open = OPEN.lock().unwrap();
    if on {
        let st = st.clone();
        // Only on this computer: Tailscale's `serve` brings the phone's requests here.
        *open = Some((
            port,
            tokio::spawn(async move {
                match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
                    Ok(l) => {
                        let _ = axum::serve(l, router(st)).await;
                    }
                    Err(e) => eprintln!("remote access: can't listen on port {port}: {e}"),
                }
            }),
        ));
    }
}

/// Whether the door is open (the setting on, and listening).
pub fn is_open() -> bool {
    OPEN.lock().unwrap().as_ref().is_some_and(|(_, t)| !t.is_finished())
}

// ---- Tailscale ----

/// How Tailscale is on this computer: installed, connected, this computer's private name
/// (`pc.tailnet.ts.net`), and whether it serves kaptn's door on `port`.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Tailscale {
    pub installed: bool,
    pub running: bool,
    pub name: Option<String>,
    /// The tailnet gives this computer HTTPS certificates (its admin's DNS page turns them on);
    /// `serve` needs them.
    pub https: bool,
    pub serving: bool,
}

fn tailscale() -> Option<std::process::Command> {
    // Not always on PATH: where its installers put it on Windows and macOS.
    let known = [r"C:\Program Files\Tailscale\tailscale.exe", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
    let path = which::which("tailscale").ok().or_else(|| known.iter().map(PathBuf::from).find(|p| p.is_file()))?;
    let mut c = std::process::Command::new(path);
    c.stdin(std::process::Stdio::null());
    Some(c)
}

pub fn tailscale_status(port: u16) -> Tailscale {
    let Some(mut status) = tailscale() else { return Tailscale::default() };
    let json = |c: &mut std::process::Command| c.output().ok().filter(|o| o.status.success()).and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok());
    let s = json(status.args(["status", "--json"])).unwrap_or_default();
    let running = s["BackendState"] == "Running";
    let name = s["Self"]["DNSName"].as_str().map(|n| n.trim_end_matches('.').to_string()).filter(|n| !n.is_empty());
    let https = s["CertDomains"].as_array().is_some_and(|d| !d.is_empty());
    let serve = tailscale().and_then(|mut c| json(c.args(["serve", "status", "--json"]))).unwrap_or_default();
    Tailscale { installed: true, running, name, https, serving: serves(&serve, port) }
}

/// `tailscale serve status --json` proxies something to kaptn's door.
fn serves(status: &serde_json::Value, port: u16) -> bool {
    // The address whole: port 4825 isn't 48250.
    status.to_string().contains(&format!("127.0.0.1:{port}\""))
}

/// Tailscale's `serve` set to bring `https://<this computer's name>:<port>` (on the user's private
/// network only, never Funnel's public internet) to kaptn's door, or that undone.
pub fn tailscale_serve(on: bool, port: u16) -> anyhow::Result<()> {
    let mut c = tailscale().ok_or_else(|| anyhow::anyhow!("Tailscale isn't installed: get it from https://tailscale.com/download and sign in, then try again"))?;
    // Without certificates, `serve` stops to ask for them in a browser, and this would wait on it.
    anyhow::ensure!(!on || tailscale_status(port).https, "turn on HTTPS certificates for your Tailscale network first (its admin page, DNS), then try again");
    let https = format!("--https={port}");
    let target = format!("http://127.0.0.1:{port}");
    let args: Vec<&str> = if on { vec!["serve", "--bg", &https, &target] } else { vec!["serve", &https, "off"] };
    let o = c.args(&args).output()?;
    anyhow::ensure!(o.status.success(), "tailscale: {}", String::from_utf8_lossy(&o.stderr).trim());
    Ok(())
}

/// The pairing link for `code`, and it as a QR code (SVG): on this computer's private Tailscale
/// name, else (none) on this computer only.
pub fn pairing_link(name: Option<&str>, port: u16, code: &str) -> (String, String) {
    let link = name.map_or_else(|| format!("http://127.0.0.1:{port}/?pair={code}"), |n| format!("https://{n}:{port}/?pair={code}"));
    let svg = qrcode::QrCode::new(link.as_bytes()).map(|q| q.render::<qrcode::render::svg::Color>().min_dimensions(220, 220).quiet_zone(true).build()).unwrap_or_default();
    (link, svg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn devices_may_what_they_were_allowed() {
        let req = |j: serde_json::Value| serde_json::from_value::<Req>(j).unwrap();
        let none = Perms::default();
        let all = Perms { answer: true, drive: true, typing: true };
        let read = req(serde_json::json!({"t": "read", "id": 1}));
        let approve = req(serde_json::json!({"t": "approve", "id": 1, "allow": true}));
        let agent = req(serde_json::json!({"t": "spawn", "agent": "claude"}));
        let shell = req(serde_json::json!({"t": "spawn"}));
        let input = req(serde_json::json!({"t": "input", "id": 1, "data": "y"}));
        let settings = req(serde_json::json!({"t": "setsetting", "key": "remote", "value": false}));
        let login = req(serde_json::json!({"t": "spawn", "agent": "claude", "login": true}));
        assert!(may(&none, &read), "watching, always");
        assert!(!may(&none, &approve) && may(&Perms { answer: true, ..none }, &approve));
        assert!(may(&Perms { drive: true, ..none }, &agent) && !may(&Perms { drive: true, ..none }, &shell), "an agent, not a shell");
        assert!(may(&Perms { typing: true, ..none }, &shell), "a shell is typing");
        assert!(!may(&Perms { drive: true, ..none }, &input) && may(&Perms { typing: true, ..none }, &input));
        assert!(!may(&all, &settings) && !may(&all, &login), "settings and sign-ins stay on the computer");
    }

    #[test]
    fn a_pairing_code_works_once_and_not_for_guessing() {
        let dir = std::env::temp_dir().join(format!("kaptn-remote-{}", std::process::id()));
        let code = offer(Perms { answer: true, ..Default::default() });
        assert!(pair(&dir, "wrong", "x").is_err());
        let (token, d) = pair(&dir, &code, " Pixel ").unwrap();
        assert_eq!((d.name.as_str(), d.perms.answer, d.perms.typing), ("Pixel", true, false));
        assert!(pair(&dir, &code, "again").is_err(), "once");
        assert_eq!(by_token(&dir, &token).map(|d| d.id), Some(d.id.clone()));
        let code = offer(Perms::default());
        for _ in 0..5 {
            assert!(pair(&dir, "guess", "x").is_err());
        }
        assert!(pair(&dir, &code, "x").is_err(), "gone after five wrong codes");
        remove_in(&dir, &d.id).unwrap();
        assert!(by_token(&dir, &token).is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_late_gone_subscription_leaves_a_new_one_alone() {
        let dir = std::env::temp_dir().join(format!("kaptn-push-{}", std::process::id()));
        // Added as pairing would (not through the one offer, which another test uses at the same time).
        let d = Device { id: "d1".into(), name: "x".into(), perms: Perms::default(), added: 0, seen: 0 };
        change(&dir, |all| all.push(Stored { device: d.clone(), token: "t".into(), push: None })).unwrap();
        let sub = |e: &str| crate::push::Sub { endpoint: e.into(), keys: crate::push::SubKeys { p256dh: "k".into(), auth: "a".into() } };
        let push = || load(&dir).into_iter().find(|s| s.device.id == d.id).unwrap().push;
        swap_push(&dir, &d.id, None, Some(sub("https://a"))).unwrap();
        swap_push(&dir, &d.id, None, Some(sub("https://b"))).unwrap();
        swap_push(&dir, &d.id, Some(&sub("https://a")), None).unwrap();
        assert_eq!(push(), Some(sub("https://b")), "a's 410 came after b was set");
        swap_push(&dir, &d.id, Some(&sub("https://b")), None).unwrap();
        assert_eq!(push(), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn tailscale_serving_kaptn() {
        let s = serde_json::json!({"TCP": {"48250": {"HTTPS": true}}, "Web": {"pc.tail1.ts.net:48250": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:48250"}}}}});
        assert!(serves(&s, 48250) && !serves(&s, 48251) && !serves(&s, 4825));
        let (link, svg) = pairing_link(Some("pc.tail1.ts.net"), 48250, "abc");
        assert_eq!(pairing_link(None, 48250, "abc").0, "http://127.0.0.1:48250/?pair=abc");
        assert_eq!(link, "https://pc.tail1.ts.net:48250/?pair=abc");
        assert!(svg.starts_with("<?xml") || svg.starts_with("<svg"));
    }
}
