//! Agent definitions (agents/*.toml, built in, plus the user's own in `<state>/agents/*.toml`) and
//! accounts (one config dir each).
//! Everything that differs between agents lives in their TOML; the code dispatches on its fields.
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
    /// The agent calls `kaptn notify` itself (kaptn's fake agent for tests, or any agent built to).
    SelfReported,
}

/// Where an agent keeps its conversations, token use and limits (read by sessions.rs and usage.rs).
#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum Store {
    ClaudeTranscripts,
    CodexRollouts,
    OpencodeDb,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SessionSource {
    /// The agent says so: in its hooks (Claude) or notifications (Codex).
    #[default]
    Reported,
    /// It doesn't: after each turn, the newest conversation in the pane's folder (opencode).
    Newest,
}

/// One settings file kaptn can edit. `paths`: relative to the account's config dir, or `~/…`;
/// the first that exists is used, else the last.
#[derive(Deserialize, Clone)]
pub struct SettingsFile {
    pub id: String,
    pub paths: Vec<String>,
    pub format: crate::config::Format,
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
    /// Config dir of an account registered with "use my existing login" (`~/` = home).
    pub default_dir: String,
    pub store: Store,
    /// The agent's own setting for continuing after a usage limit resets (on unless set to false).
    #[serde(default)]
    pub continues_itself: Option<String>,
    /// Arguments that open a past conversation; `{id}` is its session id (see sessions.rs).
    #[serde(default)]
    pub resume: Vec<String>,
    /// Arguments that start a new conversation with a first message; `{prompt}` is the message.
    #[serde(default)]
    pub prompt: Vec<String>,
    #[serde(default)]
    pub settings: Vec<SettingsFile>,
    /// What the window's undo / redo keys type into this agent (`[keys]`; none = sent as typed).
    #[serde(default)]
    pub keys: Keys,
    /// Where the agent reads skills: relative to the account's config dir, or `~/…`.
    #[serde(default)]
    pub skills_dir: Option<String>,
    /// Screen text meaning the agent asks something before it starts (e.g. trust this folder?): the
    /// pane needs you until it's answered.
    #[serde(default)]
    pub asks: Vec<String>,
    /// How the agent's notification (Codex's `notify`) starts its first input message when the turn
    /// that ended was the agent's own background work, not the one it was given.
    #[serde(default)]
    pub background_turns: Vec<String>,
    /// How kaptn learns which conversation a pane is in.
    #[serde(default)]
    pub session: SessionSource,
    /// Env vars of this agent's own (by prefix) that never pass from the daemon's env into a pane:
    /// inherited ones mislead it (a leaked CLAUDE_CODE_CHILD_SESSION turns off transcript saving).
    #[serde(default)]
    pub env_prefixes: Vec<String>,
    /// What the usage view says when the agent hasn't reported any limits.
    #[serde(default)]
    pub limits_help: String,
}

/// The agent's own key sequences for the window's Ctrl+Z (undo) and Ctrl+Y (redo).
/// `deny_unknown_fields`: a top-level key written below `[keys]` in a TOML lands in this table;
/// failing to parse beats silently losing it.
#[derive(Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Keys {
    pub undo: Option<String>,
    pub redo: Option<String>,
}

const BUILTIN: &[(&str, &str)] = &[
    ("claude", include_str!("../../agents/claude.toml")),
    ("codex", include_str!("../../agents/codex.toml")),
    ("opencode", include_str!("../../agents/opencode.toml")),
];

/// The built-in agents, then the user's own (`<state>/agents/<id>.toml`; one with a built-in's id
/// replaces it). One that doesn't parse is logged and left out.
static AGENTS: std::sync::LazyLock<Vec<Agent>> = std::sync::LazyLock::new(|| {
    let mut all: Vec<Agent> = BUILTIN.iter().map(|(id, src)| Agent { id: id.to_string(), ..toml::from_str(src).expect("built-in agent toml") }).collect();
    let dir = crate::state_dir().join("agents");
    for f in std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "toml")) {
        let id = f.file_stem().unwrap_or_default().to_string_lossy().to_string();
        match std::fs::read_to_string(&f).map_err(anyhow::Error::from).and_then(|s| Ok(toml::from_str::<Agent>(&s)?)) {
            Ok(a) => {
                all.retain(|x| x.id != id);
                all.push(Agent { id, ..a });
            }
            Err(e) => eprintln!("agent {}: {e}", f.display()),
        }
    }
    all
});

pub fn agents() -> &'static [Agent] {
    &AGENTS
}

pub fn agent(id: &str) -> Option<&'static Agent> {
    agents().iter().find(|a| a.id == id)
}

/// `~/x` → home/x; anything else as is.
pub fn expand(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().unwrap_or_default().join(rest),
        None => PathBuf::from(p),
    }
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
    /// One change at a time: adding and removing read, change and write the whole file.
    changing: std::sync::Mutex<()>,
}

impl Accounts {
    pub fn new(state_dir: &Path) -> Self {
        Accounts { dir: state_dir.to_path_buf(), changing: Default::default() }
    }

    /// The accounts; none when `accounts.json` can't be read (logged).
    pub fn list(&self) -> Vec<Account> {
        self.load().unwrap_or_else(|e| {
            eprintln!("{e}");
            vec![]
        })
    }

    /// Err when the file is there but can't be read: then it must not be written over.
    fn load(&self) -> anyhow::Result<Vec<Account>> {
        Ok(crate::files::read_state(&self.dir.join("accounts.json"))?.unwrap_or_default())
    }

    pub fn get(&self, id: &str) -> Option<Account> {
        self.list().into_iter().find(|a| a.id == id)
    }

    fn save(&self, all: &[Account]) -> anyhow::Result<()> {
        crate::files::write_atomic(&self.dir.join("accounts.json"), &serde_json::to_vec_pretty(all)?)?;
        Ok(())
    }

    /// `existing`: register the agent's current login instead of making a new config dir.
    pub fn add(&self, agent: &str, name: &str, existing: bool) -> anyhow::Result<Account> {
        let name = name.trim();
        anyhow::ensure!(!name.is_empty(), "account name is empty");
        anyhow::ensure!(self::agent(agent).is_some(), "unknown agent {agent}");
        let _one = self.changing.lock().unwrap();
        let mut all = self.load()?;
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
        self.save(&all)?;
        Ok(acct)
    }

    /// Forgets the account. Its config dir (and login) stays on disk, so re-adding it is harmless.
    pub fn remove(&self, id: &str) -> anyhow::Result<()> {
        let _one = self.changing.lock().unwrap();
        self.save(&self.load()?.into_iter().filter(|a| a.id != id).collect::<Vec<_>>())
    }

    pub fn account_dir(&self, id: &str) -> PathBuf {
        self.dir.join("accounts").join(id)
    }

    /// The config dir kaptn must point the agent at; None = it uses its usual one unaided.
    pub fn config_dir(&self, a: &Account) -> Option<PathBuf> {
        (!a.existing).then(|| self.account_dir(&a.id))
    }

    /// The config dir the account actually uses (its own, or the agent's usual one).
    pub fn resolved_dir(&self, agent: &Agent, a: &Account) -> PathBuf {
        self.config_dir(a).unwrap_or_else(|| expand(&agent.default_dir))
    }
}

/// Extra env so `agent` uses an account's config dir (None = its usual one).
pub fn account_env(agent: &Agent, account_dir: Option<PathBuf>) -> Vec<(String, String)> {
    account_dir.map(|d| (agent.account_env.clone(), d.to_string_lossy().into())).into_iter().collect()
}

/// What to run for `agent` with `account` (None = the agent's default config): command line and extra env.
/// The kaptn skill: how an agent drives other panes (`kaptn pane …`).
const SKILL: &str = include_str!("../../skill/SKILL.md");

/// Puts the kaptn skill in the agent's skills folder (`<skills_dir>/kaptn/SKILL.md`), or brings the
/// copy kaptn installed up to date. One the user edited stays as it is: `.installed` beside it holds
/// a hash of what kaptn wrote, and an edited file no longer matches it. `config`: the agent's config dir.
pub fn install_skill(agent: &str, config: &Path) {
    let Some(dir) = agent_skills_dir(agent, config) else { return };
    let (file, record) = (dir.join("kaptn").join("SKILL.md"), dir.join("kaptn").join(".installed"));
    let current = std::fs::read(&file).ok();
    if current.as_deref() == Some(SKILL.as_bytes()) {
        return;
    }
    // No record yet: a copy from before records were kept, kaptn's own.
    let ours = match (&current, std::fs::read_to_string(&record)) {
        (None, _) | (Some(_), Err(_)) => true,
        (Some(c), Ok(h)) => h.trim() == fnv(c),
    };
    if !ours {
        return eprintln!("not updating {}: it was edited", file.display());
    }
    let written = crate::files::write_atomic(&file, SKILL.as_bytes()).and_then(|_| crate::files::write_atomic(&record, fnv(SKILL.as_bytes()).as_bytes()));
    if let Err(e) = written {
        eprintln!("installing the kaptn skill in {}: {e}", file.display());
    }
}

/// FNV-1a: a hash that stays the same across Rust versions (std's doesn't promise to).
fn fnv(bytes: &[u8]) -> String {
    format!("{:016x}", bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ *b as u64).wrapping_mul(0x100_0000_01b3)))
}

fn agent_skills_dir(agent: &str, config: &Path) -> Option<PathBuf> {
    let d = self::agent(agent)?.skills_dir.clone()?;
    Some(if d.starts_with("~/") { expand(&d) } else { config.join(d) })
}

pub fn launch(agent: &Agent, account_dir: Option<PathBuf>, state_dir: &Path) -> (Vec<String>, Vec<(String, String)>) {
    let mut cmd = agent.cmd.clone();
    let env = account_env(agent, account_dir);
    match agent.state {
        StateSource::ClaudeHooks => {
            cmd.push("--settings".into());
            cmd.push(claude_hooks_file(state_dir).to_string_lossy().into());
        }
        StateSource::CodexNotify => {
            // TOML inside a command-line argument: a quote-free, forward-slash path.
            cmd.push("-c".into());
            cmd.push(format!("notify=[\"{}\",\"notify\",\"done\"]", crate::statusline::shell_safe_exe()));
        }
        StateSource::Activity | StateSource::SelfReported => {}
    }
    (cmd, env)
}

/// Extra settings passed with `claude --settings`: hooks that report state. Claude adds them to the
/// user's own hooks; nothing in the account's config dir is modified.
fn claude_hooks_file(state_dir: &Path) -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_else(|_| "kaptn".into());
    // Exec form (command + args, no shell): nothing to quote, and Windows needs a real .exe here anyway.
    // `--hook`: `kaptn notify` reads the hook's input (stdin) for the session id.
    let run = |state: &str| serde_json::json!([{ "type": "command", "command": exe, "args": ["notify", state, "--hook"] }]);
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
    // Rewritten only when it changes (Claudes already running read it), and whole.
    let bytes = serde_json::to_vec_pretty(&settings).unwrap();
    if std::fs::read(&path).ok().as_deref() != Some(&bytes[..])
        && let Err(e) = crate::files::write_atomic(&path, &bytes)
    {
        eprintln!("writing {}: {e}", path.display());
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_agents_say_what_they_mean() {
        let ids: Vec<_> = agents().iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, ["claude", "codex", "opencode"]);
        let claude = agent("claude").unwrap();
        assert_eq!(claude.store, Store::ClaudeTranscripts);
        assert!(expand(&claude.default_dir).ends_with(".claude"));
        assert_eq!(claude.keys, Keys { undo: Some("\u{1f}".into()), redo: None }, "Ctrl+_ undoes; no redo");
        // Top-level keys must come before any [table] in the TOML, or they land inside it.
        assert_eq!(claude.continues_itself.as_deref(), Some("autoContinueAtUsageLimit"));
        assert_eq!(claude.skills_dir.as_deref(), Some("skills"));
        assert!(!claude.asks.is_empty(), "Claude's trust question");
        assert!(agents().iter().all(|a| a.prompt.iter().any(|p| p.contains("{prompt}"))), "every agent takes a first prompt");
        assert!(agents().iter().all(|a| !a.limits_help.is_empty()), "every agent says where its limits come from");
        assert_eq!(agent("opencode").unwrap().session, SessionSource::Newest, "opencode doesn't report its conversation");
        assert_eq!(agent("opencode").unwrap().keys.redo.as_deref(), Some("\u{1b}[46;5u"));
        assert_eq!(agent("codex").unwrap().keys, Keys::default());
        let cfg = std::env::temp_dir().join(format!("kaptn-skill-{}", std::process::id()));
        let skill = cfg.join("skills/kaptn/SKILL.md");
        install_skill("claude", &cfg);
        assert_eq!(std::fs::read_to_string(&skill).unwrap(), SKILL, "skill in the account's skills dir");
        std::fs::write(&skill, "an older kaptn's").unwrap();
        std::fs::write(cfg.join("skills/kaptn/.installed"), fnv(b"an older kaptn's")).unwrap();
        install_skill("claude", &cfg);
        assert_eq!(std::fs::read_to_string(&skill).unwrap(), SKILL, "kaptn's own copy is brought up to date");
        std::fs::write(&skill, "my edits").unwrap();
        install_skill("claude", &cfg);
        assert_eq!(std::fs::read_to_string(&skill).unwrap(), "my edits", "the user's edits stay");
        std::fs::remove_dir_all(&cfg).unwrap();
    }

    #[test]
    fn accounts_roundtrip() {
        let claude = agent("claude").unwrap();
        let dir = std::env::temp_dir().join(format!("kaptn-test-{}", std::process::id()));
        let accts = Accounts::new(&dir);
        let a = accts.add("claude", "Work Stuff", false).unwrap();
        assert_eq!(a.id, "claude-work-stuff");
        assert!(accts.add("claude", "work stuff", false).is_err(), "duplicate name");
        assert!(accts.add("nope", "x", false).is_err(), "unknown agent");
        assert!(accts.account_dir(&a.id).is_dir());
        let mine = accts.add("claude", "me", true).unwrap();
        assert_eq!(accts.config_dir(&mine), None, "existing login uses the usual config");
        assert!(accts.resolved_dir(claude, &mine).ends_with(".claude"));
        assert!(!accts.account_dir(&mine.id).exists());
        assert!(accts.add("claude", "me again", true).is_err(), "only one existing login per agent");
        assert_eq!(accts.get(&a.id).map(|x| x.name), Some("Work Stuff".into()));
        accts.remove(&a.id).unwrap();
        accts.remove(&mine.id).unwrap();
        assert!(accts.list().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
