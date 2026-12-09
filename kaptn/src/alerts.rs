//! What happened that the user should know: a flow run at a checkpoint or ended, an account out of
//! usage, and what the Captain found on a watch (`kaptn alert`). The dev edition's windows show them
//! on Home under Needs you, the public one's in its status line as one comes; with a desktop
//! notification too (and one on the phones that asked for them: push.rs), until the user clears it.
use crate::engine::St;
use crate::protocol::Msg;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Alert {
    /// Never one a cleared alert had: a window tells a new one by it.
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

// ponytail: only the newest 50 are kept; a history of them would want its own log.
const KEEP: usize = 50;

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
    change(st, |all| {
        all.push(Alert { id: crate::files::fresh_id(all.last().map(|a| a.id)), at: crate::resume::now_ms(), text: text.into(), thread, pane });
        let over = all.len().saturating_sub(KEEP);
        all.drain(..over);
    });
    let open = match (thread, pane) {
        (Some(t), _) => crate::push::Open::Thread(t),
        (None, Some(p)) => crate::push::Open::Pane(p),
        _ => crate::push::Open::Now,
    };
    crate::push::tell(st, "kaptn", text, open);
}

/// Clears alert `id`, or (None) all of them.
pub fn clear(st: &St, id: Option<u64>) {
    change(st, |all| all.retain(|a| id.is_some_and(|id| a.id != id)));
}

fn change(st: &St, f: impl FnOnce(&mut Vec<Alert>)) {
    match crate::files::change_list(&file(), &CHANGING, f) {
        Ok((alerts, ())) => st.emit(0, &Msg::Alerts { alerts }),
        Err(e) => eprintln!("alerts: {e}"),
    }
}

/// What a pane is called in an alert: the name the user (or the Captain) gave it, else its title.
pub fn pane_called(st: &St, p: &crate::pane::Pane) -> String {
    crate::layout::name_of(st, p.id).unwrap_or_else(|| p.title.clone())
}
