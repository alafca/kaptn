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
#[derive(Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Store {
    /// None kaptn reads: nothing to resume or browse, no token use.
    #[default]
    Unread,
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
    /// Env var that points the agent at an account's own config dir. None: it has no such thing, so
    /// only its existing login can be an account.
    #[serde(default)]
    pub account_env: Option<String>,
    pub state: StateSource,
    /// Config dir of an account registered with "use my existing login" (`~/` = home).
    pub default_dir: String,
    #[serde(default)]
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
    /// The memory files it reads (`[[memory]]`, memory.rs).
    #[serde(default)]
    pub memory: Vec<crate::memory::Spec>,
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
    /// Screen text meaning it waits mid-turn for the user to approve something (a command, an
    /// edit): the pane needs you while it shows, not "done" because it went quiet.
    #[serde(default)]
    pub approvals: Vec<String>,
    /// Screen text meaning it stopped its turn, said just after a question of its own was answered
    /// no with Enter: it says so nowhere else (no hook).
    #[serde(default)]
    pub interrupted: Option<String>,
    /// Screen text offering a restart that only closes the agent (an update's): ended while it
    /// showed, the agent starts again in its pane, on its conversation (switch.rs).
    #[serde(default)]
    pub restarts: Option<String>,
    /// Screen text near the bottom meaning it still works in the background after its turn (a shell
    /// it left running), `#` for a number: the pane stays working, not done, while it shows.
    #[serde(default)]
    pub background: Vec<String>,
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
    /// A flow node's model and effort: arguments with `{model}` / `{effort}`. Empty: it can't be set.
    #[serde(default)]
    pub model: Vec<String>,
    #[serde(default)]
    pub effort: Vec<String>,
    /// How it's made read-only (a flow node's `access = "read-only"`). None: it can't be.
    #[serde(default)]
    pub read_only: Option<ReadOnly>,
    /// Where its models come from (`[models]`), for the flow editor.
    #[serde(default)]
    pub models: Models,
    /// How it runs as kaptn's Captain (`[headless]`, captain.rs). None: it can't.
    #[serde(default)]
    pub headless: Option<Headless>,
}

/// An agent without its screen: messages in on stdin, its events out as JSON lines (captain.rs).
#[derive(Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Headless {
    /// After its command, before the model and resume arguments; `{settings}`: the settings file's path.
    pub args: Vec<String>,
    /// After the resume arguments (Codex's `-`: the message is its stdin).
    #[serde(default)]
    pub last: Vec<String>,
    /// A message as a line on its stdin (`{text}`: it as a JSON string): one process takes message after
    /// message, a turn ending on its `result`. None: a process a turn, the message its whole stdin.
    pub message: Option<String>,
    /// How its events read: kaptn keeps Claude's stream-json, and turns the others' into it.
    #[serde(default)]
    pub events: Events,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
    /// Where the Captain's instructions go in its folder (a file the agent reads there by itself).
    pub instructions: String,
    /// A settings file written in its folder (its name, its text): what its tools may do. `{state}`:
    /// kaptn's state folder as an absolute glob (`//c/…`).
    #[serde(default)]
    pub settings: Option<(String, String)>,
}

#[derive(Deserialize, Clone, Copy, Default, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Events {
    #[default]
    Claude,
    Codex,
    Opencode,
}

/// Where an agent's models come from: its own list, never kaptn's.
#[derive(Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Models {
    /// Names it takes (Claude's aliases); with these, a full name can be typed too.
    #[serde(default)]
    pub list: Vec<String>,
    /// The effort levels every model takes.
    #[serde(default)]
    pub efforts: Vec<String>,
    /// Its own model cache in the account's config dir (Codex's `models_cache.json`): each model it
    /// lists, with that model's effort levels.
    pub cache: Option<String>,
    /// A command that prints one model per line (`opencode models`), run with the account's env.
    #[serde(default)]
    pub command: Vec<String>,
}

/// An agent's models for an account (`config`: its config dir), and whether other names are taken.
pub fn models(agent: &Agent, config: &Path, env: &[(String, String)]) -> (Vec<crate::protocol::ModelInfo>, bool) {
    use crate::protocol::ModelInfo;
    let m = &agent.models;
    let plain = |id: &str| ModelInfo { id: id.into(), efforts: m.efforts.clone(), default_effort: None };
    let mut out: Vec<ModelInfo> = m.list.iter().map(|id| plain(id)).collect();
    if let Some(file) = &m.cache {
        out.extend(cached_models(&config.join(file)));
    }
    if let Some((cmd, args)) = m.command.split_first() {
        out.extend(listed_models(cmd, args, env).iter().map(|id| plain(id)));
    }
    (out, !m.list.is_empty())
}

/// Codex's model cache: the models it lists (not hidden ones), with their reasoning levels.
fn cached_models(path: &Path) -> Vec<crate::protocol::ModelInfo> {
    let Some(v) = crate::files::read_json::<serde_json::Value>(path) else { return vec![] };
    let models = v["models"].as_array().into_iter().flatten().filter(|m| m["visibility"] == "list");
    models
        .filter_map(|m| {
            Some(crate::protocol::ModelInfo {
                id: m["slug"].as_str()?.into(),
                efforts: m["supported_reasoning_levels"].as_array().into_iter().flatten().filter_map(|l| l["effort"].as_str().map(String::from)).collect(),
                default_effort: m["default_reasoning_level"].as_str().map(String::from),
            })
        })
        .collect()
}

/// A command's output, one model per line (10 seconds at most).
fn listed_models(cmd: &str, args: &[String], env: &[(String, String)]) -> Vec<String> {
    let Ok(program) = which::which(cmd) else { return vec![] };
    let Some((_, text, _)) = crate::output_within(std::process::Command::new(program).args(args).envs(env.iter().cloned()), std::time::Duration::from_secs(10)) else { return vec![] };
    text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.contains(' ')).map(String::from).collect()
}

/// How an agent is made read-only by its own sandbox or permission rules, leaving one folder
/// writable for its result. Placeholders: `{folder}`, the pane's folder as an absolute glob from the
/// filesystem root (`//c/work/repo` on Windows); `{results}`, the result's folder (relative to the
/// pane's folder when it's inside, else absolute; with `/` either way).
#[derive(Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ReadOnly {
    /// Added after its other arguments (its prompt included).
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
    /// Merged into the settings it gets with `--settings` (claude-hooks agents), as JSON.
    pub settings: Option<String>,
    /// Its rules can't leave a folder inside the pane's writable: its result goes in one outside.
    #[serde(default)]
    pub results_outside: bool,
}

/// `C:\work\repo` → `//c/work/repo`; `/home/me` → `//home/me`.
pub fn root_glob(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    match s.split_once(":/") {
        Some((drive, rest)) if drive.len() == 1 => format!("//{}/{rest}", drive.to_lowercase()),
        _ => format!("/{s}"),
    }
}

/// What a flow node's settings add to its agent's launch.
#[derive(Default, Debug)]
pub struct Extra {
    /// After all its other arguments (its prompt included).
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    /// Merged into its `--settings`.
    pub settings: Option<serde_json::Value>,
}

/// What a flow node's settings add to its agent's launch. An error when the agent can't take one.
pub fn opts_launch(agent: &Agent, o: &crate::protocol::AgentOpts, folder: &Path) -> anyhow::Result<Extra> {
    let mut args = vec![];
    for (value, with, key, what) in [(&o.model, &agent.model, "{model}", "a model"), (&o.effort, &agent.effort, "{effort}", "an effort")] {
        let Some(v) = value else { continue };
        // On the agent's command line (through cmd.exe for a .cmd shim, which escapes nothing):
        // plain names only, whoever set them (flow.rs checks a flow's too).
        anyhow::ensure!(!v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric() || "._:/-".contains(c)), "{what} for {}: letters, digits and . _ : / - only", agent.name);
        if with.is_empty() {
            anyhow::bail!("{} can't be given {what}", agent.name);
        }
        args.extend(with.iter().map(|a| a.replace(key, v)));
    }
    let Some(results) = &o.read_only else { return Ok(Extra { args, ..Default::default() }) };
    let ro = agent.read_only.as_ref().ok_or_else(|| anyhow::anyhow!("{} can't be made read-only", agent.name))?;
    let results = Path::new(results);
    // Forward slashes either way: it may go inside a JSON string (`settings`), where a `\` would escape.
    let rel = results.strip_prefix(folder).unwrap_or(results).to_string_lossy().replace('\\', "/");
    let fill = |s: &str| s.replace("{folder}", &root_glob(folder)).replace("{results}", &rel);
    args.extend(ro.args.iter().map(|a| fill(a)));
    let env = ro.env.iter().map(|(k, v)| (k.clone(), fill(v))).collect();
    let settings = ro.settings.as_deref().map(|s| serde_json::from_str(&fill(s))).transpose()?;
    Ok(Extra { args, env, settings })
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
    ("gemini", include_str!("../../agents/gemini.toml")),
    ("antigravity", include_str!("../../agents/antigravity.toml")),
    ("copilot", include_str!("../../agents/copilot.toml")),
    ("cursor", include_str!("../../agents/cursor.toml")),
    ("amp", include_str!("../../agents/amp.toml")),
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
        let ag = self::agent(agent).ok_or_else(|| anyhow::anyhow!("unknown agent {agent}"))?;
        anyhow::ensure!(existing || ag.account_env.is_some(), "{} keeps one login of its own: use your existing login", ag.name);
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

    /// Puts the accounts in the user's order: `ids` first, as given; any not named after, as they were.
    pub fn reorder(&self, ids: &[String]) -> anyhow::Result<()> {
        let _one = self.changing.lock().unwrap();
        let mut all = self.load()?;
        all.sort_by_key(|a| ids.iter().position(|id| id == &a.id).unwrap_or(usize::MAX));
        self.save(&all)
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
    account_dir.zip(agent.account_env.clone()).map(|(d, var)| (var, d.to_string_lossy().into())).into_iter().collect()
}

/// What to run for `agent` with `account` (None = the agent's default config): command line and extra env.
/// The kaptn skill: how an agent drives other panes (`kaptn pane …`), for this edition.
fn skill_text() -> String {
    crate::edition(include_str!("../../skill/SKILL.md"))
}

/// Puts the kaptn skill in the agent's skills folder (`<skills_dir>/kaptn/SKILL.md`), or brings the
/// copy kaptn installed up to date. One the user edited stays as it is: `.installed` beside it holds
/// a hash of what kaptn wrote, and an edited file no longer matches it. `config`: the agent's config dir.
pub fn install_skill(agent: &str, config: &Path) {
    let Some(dir) = agent_skills_dir(agent, config) else { return };
    let (file, record) = (dir.join("kaptn").join("SKILL.md"), dir.join("kaptn").join(".installed"));
    let (skill, current) = (skill_text(), std::fs::read(&file).ok());
    if current.as_deref() == Some(skill.as_bytes()) {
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
    let written = crate::files::write_atomic(&file, skill.as_bytes()).and_then(|_| crate::files::write_atomic(&record, fnv(skill.as_bytes()).as_bytes()));
    if let Err(e) = written {
        eprintln!("installing the kaptn skill in {}: {e}", file.display());
    }
}

/// FNV-1a: a hash that stays the same across Rust versions (std's doesn't promise to).
pub fn fnv(bytes: &[u8]) -> String {
    format!("{:016x}", bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ *b as u64).wrapping_mul(0x100_0000_01b3)))
}

fn agent_skills_dir(agent: &str, config: &Path) -> Option<PathBuf> {
    let d = self::agent(agent)?.skills_dir.clone()?;
    Some(if d.starts_with("~/") { expand(&d) } else { config.join(d) })
}

/// The agent's command and env for an account. `extra`: settings merged into its `--settings`
/// (a read-only flow node's permission rules).
pub fn launch(agent: &Agent, account_dir: Option<PathBuf>, state_dir: &Path, extra: Option<&serde_json::Value>) -> (Vec<String>, Vec<(String, String)>) {
    let mut cmd = agent.cmd.clone();
    let env = account_env(agent, account_dir);
    match agent.state {
        StateSource::ClaudeHooks => {
            cmd.push("--settings".into());
            cmd.push(claude_hooks_file(state_dir, extra).to_string_lossy().into());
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
fn claude_hooks_file(state_dir: &Path, extra: Option<&serde_json::Value>) -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_else(|_| "kaptn".into());
    // Exec form (command + args, no shell): nothing to quote, and Windows needs a real .exe here anyway.
    // `--hook`: `kaptn notify` reads the hook's input (stdin) for the session id.
    let run = |state: &str| serde_json::json!([{ "type": "command", "command": exe, "args": ["notify", state, "--hook"] }]);
    let on = |state: &str| serde_json::json!([{ "hooks": run(state) }]);
    let mut settings = serde_json::json!({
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
    // With extra settings, a file of their own (named by them): a Claude already running reads its file.
    // ponytail: one small file per read-only folder (a flow's: per run), never removed; prune if they
    // pile up.
    let path = match extra.and_then(|e| e.as_object()) {
        Some(e) => {
            settings.as_object_mut().unwrap().extend(e.clone());
            state_dir.join(format!("claude-hooks-{}.json", fnv(serde_json::to_string(e).unwrap_or_default().as_bytes())))
        }
        None => state_dir.join("claude-hooks.json"),
    };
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
        assert_eq!(ids, ["claude", "codex", "opencode", "gemini", "antigravity", "copilot", "cursor", "amp"]);
        let claude = agent("claude").unwrap();
        assert_eq!(claude.store, Store::ClaudeTranscripts);
        assert!(expand(&claude.default_dir).ends_with(".claude"));
        assert_eq!(claude.keys, Keys { undo: Some("\u{1f}".into()), redo: None }, "Ctrl+_ undoes; no redo");
        // Top-level keys must come before any [table] in the TOML, or they land inside it.
        assert_eq!(claude.continues_itself.as_deref(), Some("autoContinueAtUsageLimit"));
        assert_eq!(claude.skills_dir.as_deref(), Some("skills"));
        assert!(!claude.asks.is_empty(), "Claude's trust question");
        assert!(agents().iter().all(|a| a.prompt.is_empty() || a.prompt.iter().any(|p| p.contains("{prompt}"))), "a first prompt, where an agent takes one, goes where {{prompt}} is");
        assert_eq!(agent("gemini").unwrap().store, Store::Unread, "a store kaptn doesn't read is left out");
        assert!(agents().iter().all(|a| !a.limits_help.is_empty()), "every agent says where its limits come from");
        assert_eq!(agent("opencode").unwrap().session, SessionSource::Newest, "opencode doesn't report its conversation");
        assert_eq!(agent("opencode").unwrap().keys.redo.as_deref(), Some("\u{1b}[46;5u"));
        assert_eq!(agent("codex").unwrap().keys, Keys::default());
        let cfg = std::env::temp_dir().join(format!("kaptn-skill-{}", std::process::id()));
        let skill = cfg.join("skills/kaptn/SKILL.md");
        install_skill("claude", &cfg);
        assert_eq!(std::fs::read_to_string(&skill).unwrap(), skill_text(), "skill in the account's skills dir");
        std::fs::write(&skill, "an older kaptn's").unwrap();
        std::fs::write(cfg.join("skills/kaptn/.installed"), fnv(b"an older kaptn's")).unwrap();
        install_skill("claude", &cfg);
        assert_eq!(std::fs::read_to_string(&skill).unwrap(), skill_text(), "kaptn's own copy is brought up to date");
        std::fs::write(&skill, "my edits").unwrap();
        install_skill("claude", &cfg);
        assert_eq!(std::fs::read_to_string(&skill).unwrap(), "my edits", "the user's edits stay");
        std::fs::remove_dir_all(&cfg).unwrap();
    }

    #[test]
    fn a_flow_nodes_settings_become_its_agents_own_arguments() {
        use crate::protocol::AgentOpts;
        let folder = Path::new(if cfg!(windows) { r"C:\work\repo" } else { "/work/repo" });
        let glob = if cfg!(windows) { "//c/work/repo" } else { "//work/repo" };
        let inside = folder.join(".kaptn").join("runs").join("r1");
        let outside = std::env::temp_dir().join("kaptn-results-r1");
        let o = |model: Option<&str>, effort: Option<&str>, ro: Option<&Path>| AgentOpts { model: model.map(String::from), effort: effort.map(String::from), read_only: ro.map(|p| p.to_string_lossy().into()) };

        let claude = opts_launch(agent("claude").unwrap(), &o(Some("opus"), Some("max"), Some(&outside)), folder).unwrap();
        assert_eq!(claude.args, ["--model", "opus", "--effort", "max"], "no --add-dir: Claude asks to trust a folder added that way");
        let results = outside.to_string_lossy().replace('\\', "/");
        assert_eq!(claude.settings.unwrap(), serde_json::json!({"permissions": {"deny": [format!("Edit({glob}/**)")], "additionalDirectories": [results]}}), "its file tools can't touch the folder; its results folder is added");

        let codex = opts_launch(agent("codex").unwrap(), &o(None, Some("high"), Some(&inside)), folder).unwrap();
        assert!(codex.args.contains(&"model_reasoning_effort=high".to_string()));
        assert!(codex.args.iter().any(|a| a.contains(r#""."="read",".kaptn/runs/r1"="write""#)), "the folder read-only, the run's results folder writable: {:?}", codex.args);

        let opencode = opts_launch(agent("opencode").unwrap(), &o(None, None, Some(&inside)), folder).unwrap();
        assert_eq!(opencode.env, [("OPENCODE_CONFIG_CONTENT".to_string(), r#"{"permission":{"edit":{"*":"deny",".kaptn/runs/r1/**":"allow"}}}"#.to_string())]);
        assert!(opts_launch(agent("opencode").unwrap(), &o(None, Some("high"), None), folder).is_err(), "opencode takes no effort");
        assert!(opts_launch(agent("claude").unwrap(), &AgentOpts::default(), folder).unwrap().args.is_empty());
    }

    #[test]
    fn models_come_from_each_agents_own_list() {
        let (claude, free) = models(agent("claude").unwrap(), Path::new("."), &[]);
        assert!(free && claude.iter().any(|m| m.id == "opus" && m.efforts.contains(&"max".to_string())), "aliases, any full name too: {claude:?}");
        let dir = std::env::temp_dir().join(format!("kaptn-models-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let cache = r#"{"models": [
            {"slug": "gpt-a", "visibility": "list", "default_reasoning_level": "medium", "supported_reasoning_levels": [{"effort": "low"}, {"effort": "medium"}]},
            {"slug": "gpt-hidden", "visibility": "hide", "supported_reasoning_levels": []}]}"#;
        std::fs::write(dir.join("models_cache.json"), cache).unwrap();
        let (codex, free) = models(agent("codex").unwrap(), &dir, &[]);
        assert_eq!(codex, [crate::protocol::ModelInfo { id: "gpt-a".into(), efforts: vec!["low".into(), "medium".into()], default_effort: Some("medium".into()) }], "listed ones, with their levels");
        assert!(!free);
        std::fs::remove_dir_all(&dir).unwrap();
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
        assert!(accts.add("amp", "x", false).is_err(), "Amp has no config dir of an account's own");
        assert!(account_env(agent("amp").unwrap(), Some(dir.clone())).is_empty());
        assert!(accts.account_dir(&a.id).is_dir());
        let mine = accts.add("claude", "me", true).unwrap();
        assert_eq!(accts.config_dir(&mine), None, "existing login uses the usual config");
        assert!(accts.resolved_dir(claude, &mine).ends_with(".claude"));
        assert!(!accts.account_dir(&mine.id).exists());
        assert!(accts.add("claude", "me again", true).is_err(), "only one existing login per agent");
        // The user's order: those named first, as given; the rest after, as they were.
        let c = accts.add("codex", "c", true).unwrap();
        accts.reorder(&[c.id.clone(), mine.id.clone()]).unwrap();
        assert_eq!(accts.list().iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), [c.id.as_str(), mine.id.as_str(), a.id.as_str()]);
        assert_eq!(accts.get(&a.id).map(|x| x.name), Some("Work Stuff".into()));
        accts.remove(&a.id).unwrap();
        accts.remove(&mine.id).unwrap();
        accts.remove(&c.id).unwrap();
        assert!(accts.list().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
