//! Home's feed of what happened that the user should know: a flow run at a checkpoint or done, an
//! account out of usage, and what the Captain found on a watch (`kaptn alert`). Each window shows
//! them under Needs you, with a desktop notification as one comes, until the user clears it.
use crate::engine::St;
use crate::protocol::Msg;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Alert {
    pub id: u64,
    /// Unix ms.
    pub at: i64,
    pub text: String,
    /// The Captain chat that said it (a watch's), to open from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<u64>,
    /// The pane it's about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<u32>,
}

// ponytail: the newest 50 are kept, cleared or not; a history view would want its own log.
const KEEP: usize = 50;

/// One change to `alerts.json` at a time.
static CHANGING: Mutex<()> = Mutex::new(());

fn file() -> PathBuf {
    crate::state_dir().join("alerts.json")
}

pub fn list() -> Vec<Alert> {
    crate::files::read_json(&file()).unwrap_or_default()
}

/// A new alert, to every window.
pub fn add(st: &St, text: &str, thread: Option<u64>, pane: Option<u32>) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    let at = crate::resume::now_ms();
    change(st, |all| {
        let id = all.last().map_or(0, |a| a.id) + 1;
        all.push(Alert { id, at, text: text.into(), thread, pane });
        let over = all.len().saturating_sub(KEEP);
        all.drain(..over);
    });
}

/// Clears alert `id`, or (None) all of them.
pub fn clear(st: &St, id: Option<u64>) {
    change(st, |all| all.retain(|a| id.is_some_and(|id| a.id != id)));
}

fn change(st: &St, f: impl FnOnce(&mut Vec<Alert>)) {
    let _one = CHANGING.lock().unwrap();
    let mut all = list();
    f(&mut all);
    crate::files::write_json(&file(), &all, "alerts");
    st.emit(0, &Msg::Alerts { alerts: all });
}
