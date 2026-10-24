//! kaptn's own settings (`<state>/settings.json`).
use crate::engine::St;
use crate::protocol::Msg;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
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
    /// The Captain (Home): which agent, and each agent's picks for when it's the Captain.
    pub captain_agent: String,
    pub captain: BTreeMap<String, CaptainPick>,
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
    /// Paired devices (a phone) can reach kaptn: its second door is open, on this computer's
    /// `remote_port`, where Tailscale's `serve` brings them (remote.rs).
    pub remote: bool,
    pub remote_port: u16,
    /// The agents in the user's order (Usage, the pickers); one not named comes after, as built in.
    pub agent_order: Vec<String>,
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
            captain: BTreeMap::from([("claude".into(), CaptainPick { account: String::new(), model: "sonnet".into() })]),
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
            remote: false,
            remote_port: 48250,
            agent_order: vec![],
        }
    }
}

/// An agent's account ("": its only one, or its usual login) and model ("": its own) as the Captain.
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(default)]
pub struct CaptainPick {
    pub account: String,
    pub model: String,
}

impl Settings {
    /// What's picked for `agent` as the Captain.
    pub fn captain(&self, agent: &str) -> CaptainPick {
        self.captain.get(agent).cloned().unwrap_or_default()
    }
}

pub fn path() -> PathBuf {
    crate::state_dir().join("settings.json")
}

/// The settings as saved. A file from before each agent had its own Captain picks has its one
/// account and model moved to its Captain agent's.
pub fn load() -> Settings {
    let saved: Option<Value> = crate::files::read_state(&path()).unwrap_or_else(|e| {
        eprintln!("{e}");
        None
    });
    let read = |mut v: Value| {
        migrate(&mut v);
        serde_json::from_value(v).inspect_err(|e| eprintln!("{}: {e}", path().display())).ok()
    };
    saved.and_then(read).unwrap_or_default()
}

fn migrate(v: &mut Value) {
    let Some(o) = v.as_object_mut().filter(|o| !o.contains_key("captain")) else { return };
    let (account, model) = (o.remove("captain_account"), o.remove("captain_model"));
    if account.is_none() && model.is_none() {
        return;
    }
    let agent = o.get("captain_agent").and_then(Value::as_str).unwrap_or("claude").to_string();
    let text = |s: Option<Value>| s.and_then(|s| s.as_str().map(String::from)).unwrap_or_default();
    o.insert("captain".into(), json!({ agent: { "account": text(account), "model": text(model) } }));
}

/// Sets one setting; unknown keys and wrong types are refused (the client is untrusted input).
impl Settings {
    /// Sizes and lengths a window could only send by mistake (or worse) are refused.
    fn in_range(&self) -> bool {
        let short = |s: &String| s.len() <= 200;
        (6..=40).contains(&self.font_size) && self.scrollback <= 100_000 && short(&self.font_family) && self.switch_accounts.len() <= 100 && self.switch_accounts.iter().all(short) && short(&self.captain_agent) && self.captain.len() <= 100 && self.captain.iter().all(|(a, p)| [a, &p.account, &p.model].into_iter().all(short))
    }
}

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
    if !new.in_range() {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_captain_account_and_model_become_its_agents() {
        let mut v = json!({"captain_agent": "codex", "captain_account": "work", "captain_model": "gpt-5", "font_size": 14});
        migrate(&mut v);
        let s: Settings = serde_json::from_value(v).unwrap();
        assert_eq!(s.captain, BTreeMap::from([("codex".into(), CaptainPick { account: "work".into(), model: "gpt-5".into() })]));
        assert_eq!((s.captain("claude"), s.font_size), (CaptainPick::default(), 14), "another agent: its own (none yet)");
        // A file from now is left as it is.
        let mut now = serde_json::to_value(Settings::default()).unwrap();
        let was = now.clone();
        migrate(&mut now);
        assert_eq!(now, was);
        assert_eq!(Settings::default().captain("claude").model, "sonnet");
    }
}
