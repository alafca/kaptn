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
    /// An agent that stopped on a usage limit offers to go on in another account of the agent.
    pub switch_ask: bool,
    /// ... or goes on in one by itself (switch.rs): one of `switch_accounts` (account ids, best first).
    pub switch_auto: bool,
    pub switch_accounts: Vec<String>,
    /// Always the best of `switch_accounts` that has usage left: back to a better one once it resets.
    /// Off: the next one in turn, staying there until that one runs out too.
    pub switch_prefer_first: bool,
    /// The Captain (Home): which agent, account ("": its only one, or its usual login) and model.
    pub captain_agent: String,
    pub captain_account: String,
    pub captain_model: String,
    /// Desktop notification when an agent needs you or finishes while you're not looking at it.
    pub notifications: bool,
    /// A new agent pane picks up that agent's newest conversation in its folder.
    pub resume_last: bool,
    /// Agents get the kaptn skill (skill/SKILL.md) in their skills folder, so they can drive panes.
    pub kaptn_skill: bool,
    /// A flow node run again in a new pane (a second review round) closes its last round's pane.
    pub flow_close_old_panes: bool,
    /// Closing an agent's pane (or a tab or workspace with one) asks first.
    pub confirm_close: bool,
    /// A short sound when an agent needs you or finishes while you're not looking at it.
    pub sound: bool,
    /// Terminals keep their text where screen readers read it (xterm's screen reader mode).
    pub screen_reader: bool,
    /// The terminals' font family ("" = the built-in one), size, and lines kept above the screen.
    pub font_family: String,
    pub font_size: u16,
    pub scrollback: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            auto_continue: false,
            switch_ask: false,
            switch_auto: false,
            switch_accounts: vec![],
            switch_prefer_first: false,
            captain_agent: "claude".into(),
            captain_account: String::new(),
            captain_model: "sonnet".into(),
            notifications: true,
            resume_last: true,
            kaptn_skill: true,
            flow_close_old_panes: true,
            confirm_close: true,
            sound: false,
            screen_reader: false,
            font_family: String::new(),
            font_size: 13,
            scrollback: 10_000,
        }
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
    // Another Captain agent: the last one's account and model aren't its own.
    if key == "captain_agent" && v[key] != value {
        (v["captain_account"], v["captain_model"]) = ("".into(), "".into());
    }
    v[key] = value;
    let new: Settings = match serde_json::from_value(v) {
        Ok(n) => n,
        Err(e) => return Msg::error(e),
    };
    if !(6..=40).contains(&new.font_size) || new.scrollback > 100_000 || new.font_family.len() > 200 || new.switch_accounts.len() > 100 || new.switch_accounts.iter().any(|a| a.len() > 200) || [&new.captain_agent, &new.captain_account, &new.captain_model].iter().any(|s| s.len() > 200) {
        return Msg::error(format!("{key}: out of range"));
    }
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
