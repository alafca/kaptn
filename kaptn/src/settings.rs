//! kaptn's own settings (`<state>/settings.json`).
use crate::engine::St;
use crate::protocol::Msg;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Settings {
    /// Type "continue" into an agent that stopped on a usage limit, once the limit resets.
    pub auto_continue: bool,
    /// Desktop notification when an agent needs you or finishes while you're not looking at it.
    pub notifications: bool,
    /// A new agent pane picks up that agent's newest conversation in its folder.
    pub resume_last: bool,
    /// Agents get the kaptn skill (skill/SKILL.md) in their skills folder, so they can drive panes.
    pub kaptn_skill: bool,
    /// A flow node run again in a new pane (a second review round) closes its last round's pane.
    pub flow_close_old_panes: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { auto_continue: false, notifications: true, resume_last: true, kaptn_skill: true, flow_close_old_panes: true }
    }
}

pub fn path() -> PathBuf {
    crate::state_dir().join("settings.json")
}

/// Sets one setting; unknown keys and wrong types are refused (the client is untrusted input).
pub fn set(st: &St, key: &str, value: serde_json::Value) -> Msg {
    let mut s = st.settings.lock().unwrap();
    let mut v = serde_json::to_value(&*s).unwrap();
    if v.get(key).is_none() {
        return Msg::error(format!("unknown setting {key}"));
    }
    v[key] = value;
    let new: Settings = match serde_json::from_value(v) {
        Ok(n) => n,
        Err(e) => return Msg::error(e),
    };
    if let Err(e) = crate::files::write_atomic(&path(), &serde_json::to_vec_pretty(&new).unwrap()) {
        return Msg::error(e);
    }
    *s = new.clone();
    drop(s);
    if !new.auto_continue {
        st.all_panes().iter().for_each(|p| p.set_resume(None));
    }
    // To every window, this one included: the app acts on settings, not only the settings pop-up.
    st.emit(0, &Msg::Settings { settings: new.clone() });
    Msg::Settings { settings: new }
}
