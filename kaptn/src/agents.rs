//! Agent definitions (agents/*.toml, built in) and accounts (one config dir each).
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum StateSource {
    /// Claude Code hooks call `kaptn notify` (precise).
    ClaudeHooks,
    /// Codex's `notify` says "done"; output activity says "working".
    CodexNotify,
    /// Output activity only.
    Activity,
}

#[derive(Deserialize, Clone)]
pub struct Agent {
    #[serde(skip)]
    pub id: String,
    pub name: String,
    pub cmd: Vec<String>,
    /// Signs in to an account and exits (run with the account's env).
    pub login: Vec<String>,
    /// Env var that points the agent at an account's own config dir.
    pub account_env: String,
    pub state: StateSource,
}

// ponytail: built-in only; read user overrides from <state dir>/agents/*.toml when someone needs a new agent.
const BUILTIN: &[(&str, &str)] = &[
    ("claude", include_str!("../../agents/claude.toml")),
    ("codex", include_str!("../../agents/codex.toml")),
    ("opencode", include_str!("../../agents/opencode.toml")),
];

pub fn agents() -> Vec<Agent> {
    BUILTIN
        .iter()
        .map(|(id, src)| Agent { id: id.to_string(), ..toml::from_str(src).expect("built-in agent toml") })
        .collect()
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Account {
    pub id: String,
    pub agent: String,
    pub name: String,
    /// The agent's usual config (`~/.claude`, `~/.codex`, …) instead of a kaptn-made dir.
    #[serde(default)]
    pub existing: bool,
}

/// Accounts live in `<state>/accounts.json`; each new login's config dir is `<state>/accounts/<id>`.
/// An agent shows up in the picker only once it has an account.
pub struct Accounts {
    dir: PathBuf,
}

impl Accounts {
    pub fn new(state_dir: &Path) -> Self {
        Accounts { dir: state_dir.to_path_buf() }
    }

    pub fn list(&self) -> Vec<Account> {
        std::fs::read(self.dir.join("accounts.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    /// `existing`: register the agent's current login instead of making a new config dir.
    pub fn add(&self, agent: &str, name: &str, existing: bool) -> anyhow::Result<Account> {
        let name = name.trim();
        anyhow::ensure!(!name.is_empty(), "account name is empty");
        anyhow::ensure!(agents().iter().any(|a| a.id == agent), "unknown agent {agent}");
        let mut all = self.list();
        anyhow::ensure!(!all.iter().any(|a| a.agent == agent && a.name.eq_ignore_ascii_case(name)), "{agent} already has an account named {name}");
        anyhow::ensure!(!existing || !all.iter().any(|a| a.agent == agent && a.existing), "{agent}'s existing login is already registered");
        let slug: String = name.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect();
        let mut id = format!("{agent}-{slug}");
        while all.iter().any(|a| a.id == id) {
            id.push('_');
        }
        let acct = Account { id, agent: agent.into(), name: name.into(), existing };
        if !existing {
            std::fs::create_dir_all(self.account_dir(&acct.id))?;
        }
        all.push(acct.clone());
        std::fs::write(self.dir.join("accounts.json"), serde_json::to_vec_pretty(&all)?)?;
        Ok(acct)
    }

    /// Forgets the account. Its config dir (and login) stays on disk, so re-adding it is harmless.
    pub fn remove(&self, id: &str) -> anyhow::Result<()> {
        let all: Vec<_> = self.list().into_iter().filter(|a| a.id != id).collect();
        std::fs::write(self.dir.join("accounts.json"), serde_json::to_vec_pretty(&all)?)?;
        Ok(())
    }

    pub fn account_dir(&self, id: &str) -> PathBuf {
        self.dir.join("accounts").join(id)
    }

    /// The config dir to point the agent at; None = its usual one.
    pub fn config_dir(&self, a: &Account) -> Option<PathBuf> {
        (!a.existing).then(|| self.account_dir(&a.id))
    }
}

/// Extra env so `agent` uses an account's config dir (None = its usual one).
pub fn account_env(agent: &Agent, account_dir: Option<PathBuf>) -> Vec<(String, String)> {
    account_dir.map(|d| (agent.account_env.clone(), d.to_string_lossy().into())).into_iter().collect()
}

/// What to run for `agent` with `account` (None = the agent's default config): command line and extra env.
pub fn launch(agent: &Agent, account_dir: Option<PathBuf>, state_dir: &Path) -> (Vec<String>, Vec<(String, String)>) {
    let mut cmd = agent.cmd.clone();
    let env = account_env(agent, account_dir);
    let exe = kaptn_exe();
    match agent.state {
        StateSource::ClaudeHooks => {
            cmd.push("--settings".into());
            cmd.push(claude_hooks_file(state_dir).to_string_lossy().into());
        }
        StateSource::CodexNotify => {
            cmd.push("-c".into());
            cmd.push(format!("notify=[\"{exe}\",\"notify\",\"done\"]"));
        }
        StateSource::Activity => {}
    }
    (cmd, env)
}

/// This binary, with forward slashes (Codex's notify is TOML inside a command-line argument).
fn kaptn_exe() -> String {
    std::env::current_exe().map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_else(|_| "kaptn".into())
}

/// Extra settings passed with `claude --settings`: hooks that report state. Claude adds them to the
/// user's own hooks; nothing in the account's config dir is modified.
fn claude_hooks_file(state_dir: &Path) -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_else(|_| "kaptn".into());
    // Exec form (command + args, no shell): nothing to quote, and Windows needs a real .exe here anyway.
    let run = |state: &str| serde_json::json!([{ "type": "command", "command": exe, "args": ["notify", state] }]);
    let on = |state: &str| serde_json::json!([{ "hooks": run(state) }]);
    let settings = serde_json::json!({
        "hooks": {
            "UserPromptSubmit": on("working"),
            // No event fires when a permission prompt is answered; the next tool event means "working again".
            "PreToolUse": on("working"),
            "PostToolUse": on("working"),
            "PostToolUseFailure": on("working"),
            "PermissionRequest": on("needs"),
            // Not idle_prompt: that's the 60-second "still there?" reminder, not a request.
            "Notification": [{ "matcher": "permission_prompt|elicitation_dialog", "hooks": run("needs") }],
            "Stop": on("done"),
            // A turn that ends on an API error (a usage limit, among others) fires this instead of Stop.
            "StopFailure": on("done"),
        },
        // Records the account's 5-hour/weekly limits, then shows the user's own status line unchanged.
        "statusLine": { "type": "command", "command": format!("{} statusline", crate::statusline::shell_safe_exe()) },
    });
    let path = state_dir.join("claude-hooks.json");
    let _ = std::fs::write(&path, serde_json::to_vec_pretty(&settings).unwrap());
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_agents_parse_and_accounts_roundtrip() {
        let ids: Vec<_> = agents().into_iter().map(|a| a.id).collect();
        assert_eq!(ids, ["claude", "codex", "opencode"]);

        let dir = std::env::temp_dir().join(format!("kaptn-test-{}", std::process::id()));
        let accts = Accounts::new(&dir);
        let a = accts.add("claude", "Work Stuff", false).unwrap();
        assert_eq!(a.id, "claude-work-stuff");
        assert!(accts.add("claude", "work stuff", false).is_err(), "duplicate name");
        assert!(accts.add("nope", "x", false).is_err(), "unknown agent");
        assert!(accts.account_dir(&a.id).is_dir());
        let mine = accts.add("claude", "me", true).unwrap();
        assert_eq!(accts.config_dir(&mine), None, "existing login uses the usual config");
        assert!(!accts.account_dir(&mine.id).exists());
        assert!(accts.add("claude", "me again", true).is_err(), "only one existing login per agent");
        accts.remove(&a.id).unwrap();
        accts.remove(&mine.id).unwrap();
        assert!(accts.list().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
