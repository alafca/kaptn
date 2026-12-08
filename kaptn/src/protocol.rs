//! What windows, `kaptn pane` and `kaptn notify` say to the daemon (`Req`), and what it says back
//! (`Msg`: replies and events alike). JSON, tagged by `t`. A request that carries a `rid` gets
//! exactly one reply, with the same `rid`. `app/src/protocol.ts` mirrors these types.
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Req {
    List,
    Spawn(Box<SpawnReq>),
    /// What an agent (a pane) or a flow run changed, for its Changes pane (changes.rs).
    Changes { of: Of },
    /// The last commits where `of` works, to compare its changes with one (changes.rs).
    Commits { of: Of },
    /// Its folder's files (files_pane.rs): the repository's paths, or the folder's outside git.
    Files { of: Of },
    /// One of them, to edit.
    FileRead { of: Of, path: String },
    /// One of them written: refused while something works in the folder, or when it isn't what
    /// was read any more (`was`: its hash then) unless `force`.
    FileWrite {
        of: Of,
        path: String,
        text: String,
        was: String,
        #[serde(default)]
        force: bool,
    },
    /// What its agent changed in a file undone: all of it, or one hunk (`hunk`: its diff, with
    /// the file's header). Refused while something works in the folder.
    Undo { of: Of, path: String, hunk: Option<String> },
    /// One of them opened in the user's editor (Zed, else the system's), at `line`.
    OpenIn { of: Of, path: String, line: u32 },
    /// Types `text` into a pane as a paste, then Enter (unless `enter` is false).
    Send {
        id: u32,
        text: String,
        #[serde(default = "yes")]
        enter: bool,
    },
    /// The pane's screen as plain text, scrollback included: its last `lines` lines (default 200).
    Read { id: u32, lines: Option<usize> },
    /// Answers once the pane's agent finished what it was last given (or needs you, or exited); with
    /// `text`, once that text shows after what was last sent. `timeout` in seconds (default 20 minutes).
    Wait { id: u32, text: Option<String>, timeout: Option<u64> },
    /// What a helper agent wrote to `.kaptn/out/<id>.md` in its folder (asked for when it got its prompt).
    Result { id: u32 },
    /// Streams the pane to this window (windows only: terminal bytes need the WebSocket).
    Attach { id: u32, cols: u16, rows: u16 },
    Input { id: u32, data: String },
    Resize { id: u32, cols: u16, rows: u16 },
    Kill { id: u32 },
    Layout,
    /// A window's edit of the layout, made on revision `rev` (layout.rs).
    SetLayout { layout: crate::layout::Layout, rev: u64 },
    Agents,
    AddAccount {
        agent: String,
        name: String,
        #[serde(default)]
        existing: bool,
    },
    RemoveAccount { id: String },
    /// The user's order: of the agents (by id), and of the accounts (by id), as dragged in Usage.
    Reorder { agents: Vec<String>, accounts: Vec<String> },
    /// Issue trackers' accounts and the folders linked to one; `users`: with who each is signed in
    /// as (each account's tool asks its server).
    Trackers {
        #[serde(default)]
        users: bool,
    },
    TrackerAdd {
        kind: crate::trackers::Kind,
        name: String,
        #[serde(default)]
        host: String,
        #[serde(default)]
        existing: bool,
    },
    TrackerRemove { id: String },
    /// The repository `path` is in takes its issues from `account` (none: whichever is on its host).
    TrackerLink { path: String, account: Option<String> },
    /// The open issues of `cwd`'s repository; `mine`: assigned to the account.
    Issues {
        cwd: String,
        #[serde(default)]
        mine: bool,
        #[serde(default)]
        search: String,
        /// Only those with this label.
        #[serde(default)]
        label: String,
    },
    /// Remote access (remote.rs): the door, Tailscale, the paired devices. A window's, never a pane's
    /// or a device's.
    RemoteStatus,
    /// Tailscale's `serve` set (or undone) to bring this computer's private address to the door.
    RemoteServe { on: bool },
    /// A one-time code to pair a device that will be allowed `perms`: as a link and a QR code.
    PairStart { perms: crate::remote::Perms },
    DeviceSet { id: String, name: Option<String>, perms: Option<crate::remote::Perms> },
    DeviceRemove { id: String },
    /// A device asking what it is and may do (remote.rs answers it).
    DeviceMe,
    /// The key a phone subscribes to notifications with (push.rs).
    PushKey,
    /// The terminals installed, for a new pane (shells.rs).
    Shells,
    /// The GitHub or GitLab repository each folder is in (the sidebar's workspaces).
    Repos { paths: Vec<String> },
    /// A device's own notifications: where they go, or (None) off (remote.rs answers it).
    PushSet { sub: Option<crate::push::Sub> },
    /// The open issues assigned to each tracker account, in every repository, with the workspace
    /// folder on each one's repository (trackers.rs `mine`).
    MyIssues,
    /// One issue of `cwd`'s repository with its comments; no number: the one the asking pane's
    /// worktree was started for.
    Issue { cwd: Option<String>, number: Option<u64> },
    /// The user looked at the pane: "done" becomes "idle".
    Seen { id: u32 },
    /// Token use and limits per account, from the agents' own local files. `offset`: the asker's
    /// minutes east of UTC, so its days are local ones (none: UTC's).
    Usage {
        #[serde(default)]
        offset: i32,
    },
    /// Every account's recent conversations, to resume one (sessions.rs `browse`).
    Sessions,
    /// Deletes an account's conversation (its files: sessions.rs `delete`).
    SessionDelete { account: String, id: String },
    /// The models an agent offers (for an account: its own list), with their effort levels.
    Models {
        agent: String,
        #[serde(default)]
        account: Option<String>,
    },
    /// The roles flow nodes can have in a folder: the user's own (roles.rs); the built-in ones are
    /// coder, reviewer and planner.
    Roles { cwd: String },
    /// Saves a role of the user's own: in the folder's .kaptn/roles, or theirs.
    RoleSave { name: String, role: crate::roles::RoleFile, to_folder: bool, cwd: String },
    /// An account's settings files and their current values.
    Config { account: String },
    /// Sets (or with a null value, removes) one setting in one of the account's files.
    SetConfig { account: String, file: String, key: String, value: serde_json::Value },
    /// Opens one of the account's settings files in the system's default editor.
    OpenConfig { account: String, file: String },
    /// Shows a folder (a workspace's; "" is home) in the system's file manager.
    OpenFolder { path: String },
    /// Home's projects and their groups (projects.rs).
    Projects,
    /// A workspace for a folder: the one there is, else a new one (not switched to).
    WorkspaceOpen { path: String, name: Option<String> },
    /// The user's message to the Captain (captain.rs): to thread `thread`, or a new one.
    CaptainSend { thread: Option<u64>, text: String },
    CaptainStop { thread: u64 },
    CaptainThreads,
    /// A thread's events.
    CaptainThread { id: u64 },
    /// Renames a thread, or pins it to the top of the window's list (or unpins it).
    CaptainEdit {
        id: u64,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        pinned: Option<bool>,
    },
    /// Deletes a thread: its agent stopped, its chat gone.
    CaptainDelete { id: u64 },
    /// The user's answer to a Captain's request that waits for it (`always`: requests of its kind
    /// pass without asking for the rest of the thread).
    Approve {
        id: u64,
        allow: bool,
        #[serde(default)]
        always: bool,
        /// Not allowed, with what the user wants instead (a plan's Edit).
        #[serde(default)]
        note: Option<String>,
    },
    /// The Captain's plan, a step a line (`kaptn plan`): the user allows it before its agents start.
    Plan { steps: Vec<String> },
    /// Home's alerts (alerts.rs); a new one (`kaptn alert`); one cleared, or (no id) all.
    Alerts,
    Alert { text: String, pane: Option<u32> },
    AlertClear { id: Option<u64> },
    /// The Captain's watches (watches.rs); a new one, every `every` minutes or daily `at` (a minute
    /// of the user's day);
    /// one paused, resumed or deleted.
    Watches,
    WatchAdd { text: String, every: Option<u32>, at: Option<u32> },
    WatchSet {
        id: u64,
        paused: Option<bool>,
        #[serde(default)]
        remove: bool,
    },
    /// The notepads (notes.rs); one (`note`: "home", "captain", a workspace; none: the caller's),
    /// set or added to (a line under it). `pane`: the caller's pane, when the request isn't signed
    /// as one (`KAPTN_PANE_ID`).
    Notes,
    Note { note: Option<String>, pane: Option<u32> },
    NoteSet {
        note: Option<String>,
        pane: Option<u32>,
        text: String,
        #[serde(default)]
        add: bool,
    },
    /// The window's clock: minutes east of UTC (a watch's `at` is the user's time).
    Offset { offset: i32 },
    /// Thread `thread`'s Captain asks again before requests of kind `kind`.
    CaptainRevoke { thread: u64, kind: crate::captain::Kind },
    /// Saves the groups (and hidden folders); the reply is the projects again.
    ProjectsSave { groups: crate::projects::Groups },
    /// Opens what pane `id` shows as a link (links.rs): a web address, or a path in its folder.
    OpenLink { id: Option<u32>, target: String },
    /// Which of `paths`, as pane `id` shows them, are there: those it shows as links.
    LinkPaths { id: u32, paths: Vec<String> },
    /// The memory files of every account and of the folder (memory.rs), with their text.
    Memory { cwd: String },
    /// Saves one of them (named by its path, as listed), unless it changed since it was read (`was`).
    MemorySave { path: PathBuf, was: String, text: String, cwd: String },
    /// What a pane changed, to review (worktrees.rs `changes`), or a worktree left behind.
    Diff {
        #[serde(flatten)]
        of: Target,
    },
    /// Merges a worktree's branch into the repository's (or deletes it, `merge: false`), closing its
    /// pane if it has one: its folder and branch go either way, unless the merge fails.
    WorktreeEnd {
        #[serde(flatten)]
        of: Target,
        merge: bool,
    },
    /// The panes' worktrees left behind: their pane closed, or never came back (worktrees.rs `left`).
    Worktrees,
    /// A pane's own worktree, or one left behind (ship.rs): commits all it changed on its branch, as
    /// the user.
    Commit {
        #[serde(flatten)]
        of: Target,
        message: String,
    },
    /// Pushes its branch to origin.
    Push {
        #[serde(flatten)]
        of: Target,
    },
    /// Opens a pull request of its branch; no title: gh fills it in. The reply: its address.
    PrCreate {
        #[serde(flatten)]
        of: Target,
        #[serde(default)]
        title: String,
        #[serde(default)]
        body: String,
    },
    /// Its branch on GitHub: its pull request, its latest CI run.
    Ship {
        #[serde(flatten)]
        of: Target,
    },
    /// The worktrees whose pull request is merged or closed, that wait for the user (archive.rs).
    Finished,
    /// Archives a worktree now: its pane closed, its folder and branch removed, a record kept.
    Archive {
        #[serde(flatten)]
        of: Target,
    },
    /// The worktrees archived, newest first.
    Archives,
    /// Makes archived worktree `at` again, and opens its agent on its conversation.
    Restore { at: i64 },
    /// Takes archived worktree `at` off the list.
    ArchivedRemove { at: i64 },
    /// The user keeps the worktree of pull request `pr`: kaptn neither asks about it nor archives it.
    PrKeep { pr: String },
    /// Goes on with pane `id`'s conversation in another account of its agent, in its place (switch.rs).
    SwitchAccount { id: u32, account: String },
    /// Starts pane `id` again in its place, on the same conversation (switch.rs `reload`).
    Reload { id: u32 },
    /// Ends the daemon so a newer build starts (a window, after an update): panes come back.
    Restart,
    /// kaptn's own settings.
    Settings,
    SetSetting { key: String, value: serde_json::Value },
    /// Starts a run of a flow (a name or a path, see runner::find) in `cwd`, on `input`.
    FlowRun {
        flow: String,
        /// Where the flow named is from ("folder", "kaptn", "builtin"); none: the first there is.
        #[serde(default)]
        from: Option<String>,
        #[serde(default)]
        input: String,
        /// A file (relative to `cwd`) whose text is the input, with `input` added; else the flow's own
        /// `input_file`, if it has one.
        #[serde(default)]
        input_file: Option<String>,
        cwd: String,
        /// Values for the flow's vars.
        #[serde(default)]
        set: std::collections::BTreeMap<String, String>,
        /// A run whose result this one goes on from (the user's review comments, `input`): it keeps
        /// that run's start, and its task carries that run's task and summary.
        #[serde(default)]
        follows: Option<String>,
    },
    /// The runs going now.
    FlowRuns,
    /// One run, going or ended (it's read from its folder).
    FlowShow { run: String, cwd: String },
    /// The user raises the run's budget (no `node`) or a node's, to `tokens`: a paused run goes on.
    FlowBudget {
        run: String,
        #[serde(default)]
        node: Option<String>,
        tokens: u64,
    },
    /// An id for a view of the window's own in the layout (an orchestrator: the flow editor), from
    /// the panes' counter; the window places it, with what it shows.
    NewView,
    /// The flows there are for a folder (flowfile.rs), one as the editor edits it, the checker's
    /// problems with a draft, and saving one (in the folder's .kaptn/flows, or the user's own).
    FlowFiles { cwd: String },
    FlowGet {
        name: String,
        #[serde(default)]
        from: Option<String>,
        cwd: String,
    },
    FlowCheck { flow: serde_json::Value, cwd: String },
    /// `replace`: over a flow of that name there (the one being edited).
    FlowSave {
        name: String,
        to_folder: bool,
        #[serde(default)]
        replace: bool,
        flow: serde_json::Value,
        cwd: String,
    },
    /// A flow of the user's (`from`: "folder", "kaptn") renamed or deleted.
    FlowRename { name: String, from: String, to: String, cwd: String },
    FlowDelete { name: String, from: String, cwd: String },
    /// The user's answer to a merge conflict: resolved in its merge folder (`merged`), or left on
    /// the node's branch.
    FlowMerge { run: String, merged: bool },
    /// The user's answer at a checkpoint.
    FlowDecide {
        run: String,
        node: String,
        approve: bool,
        #[serde(default)]
        note: String,
    },
    /// Ends a run now.
    FlowStop { run: String },
    /// An agent's hook or notification (`kaptn notify`): the pane's state, the conversation it's in,
    /// and when it needs the user, what for.
    Notify {
        pane: u32,
        state: PaneState,
        session: Option<String>,
        #[serde(default)]
        reason: Option<String>,
        /// It needs the user for a question of its own (Claude's AskUserQuestion), not a
        /// permission: a hook says when it's all answered, not the first Enter.
        #[serde(default)]
        question: bool,
    },
}

/// The worktree a request is about: a pane's own (`"pane": 4`), or one left behind (`"path": …`).
#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Target {
    Pane(u32),
    Path(PathBuf),
}

/// A new pane:`agent` (+ `account`) launches an agent, else `cmd`, else the default shell.
#[derive(Deserialize, Default)]
pub struct SpawnReq {
    pub cmd: Option<Vec<String>>,
    /// `cmd` is a terminal the user picked (the window's "Terminal…"): the pane comes back running
    /// it after a restart. Any other command (one the Captain was allowed to run) isn't run again.
    #[serde(default)]
    pub terminal: bool,
    pub agent: Option<String>,
    /// Account id or name. None: the agent's only account, or else its default config.
    pub account: Option<String>,
    /// Run the agent's sign-in command for `account` instead of the agent itself.
    #[serde(default)]
    pub login: bool,
    pub cwd: Option<String>,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    /// The agent's first instructions: handed over in `.kaptn/in/<pane>.md` (prompt.rs), with the
    /// answer asked for in `.kaptn/out/<pane>.md`. Implies a fresh conversation.
    pub prompt: Option<String>,
    /// The pane that asked (`kaptn pane spawn` inside a pane): windows put the new pane beside it.
    pub near: Option<u32>,
    /// A new conversation even where `resume_last` would continue one.
    #[serde(default)]
    pub fresh: bool,
    /// Its name in the layout (`kaptn pane spawn --name`).
    pub name: Option<String>,
    /// In a new tab rather than beside `near` (`--tab`).
    #[serde(default)]
    pub tab: bool,
    /// In a new worktree of the folder's repository, on a branch of its own (worktrees.rs).
    #[serde(default)]
    pub worktree: bool,
    /// Work on this issue of the folder's repository (trackers.rs): in a worktree of its own, the
    /// issue for its first prompt.
    pub issue: Option<u64>,
    /// With `login`: a tracker account's sign-in (trackers.rs) instead of an agent's.
    pub tracker: Option<String>,
    /// Can't change files (its agent's own sandbox), but for its answer (`.kaptn/out`).
    #[serde(default)]
    pub read_only: bool,
    /// Bringing back a pane that had one: it, as it was.
    #[serde(skip)]
    pub tree: Option<Box<crate::worktrees::Tree>>,
    /// Bringing back an agent pane: its folder as it was when the agent started there
    /// (`worktrees::start_snapshot`).
    #[serde(skip)]
    pub start: Option<String>,
    /// Bringing back a pane after a restart (saved.rs): its old id, its conversation, the pane that
    /// started it.
    #[serde(skip)]
    pub id: Option<u32>,
    /// The conversation to continue (a window resuming one, a pane brought back): if it's still
    /// there, else a new one starts.
    pub session: Option<String>,
    /// A flow's node: its task already says where its result goes (runner.rs), so the hand-off
    /// doesn't ask for `.kaptn/out/<pane>.md`.
    #[serde(skip)]
    pub answer: Option<String>,
    #[serde(skip)]
    pub parent: Option<crate::wake::Parent>,
    /// Takes this pane's place in the layout (the same conversation, in another account).
    #[serde(skip)]
    pub instead: Option<u32>,
    /// Tells the agent to "continue" (it stopped on a usage limit mid-task).
    #[serde(skip)]
    pub go_on: bool,
    /// A flow node's settings for its agent (runner.rs).
    #[serde(skip)]
    pub opts: AgentOpts,
}

/// One of an agent's models, and the effort levels it takes (empty: none can be set).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ModelInfo {
    pub id: String,
    pub efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
}

/// A flow node's settings for its agent, given through the agent's own arguments (agents/*.toml).
/// Kept with the pane, so it comes back with them after a restart.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct AgentOpts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Read-only, enforced by the agent's own sandbox: the one folder it may still write in (its
    /// result's), inside or outside the pane's folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<String>,
}

impl AgentOpts {
    pub fn is_default(&self) -> bool {
        *self == AgentOpts::default()
    }
}

fn yes() -> bool {
    true
}
pub(crate) fn default_cols() -> u16 {
    120
}
pub(crate) fn default_rows() -> u16 {
    32
}

/// A commit, as a Changes pane offers it to compare with.
#[derive(Serialize, Debug)]
pub struct Commit {
    pub hash: String,
    pub subject: String,
    /// How long ago, as git says it ("2 hours ago").
    pub when: String,
}

/// What a Changes or Files pane is tied to: a program's pane (`since`: its changes told against
/// that commit, not where it started), or a flow run (in its folder).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(untagged)]
pub enum Of {
    Pane {
        pane: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        since: Option<String>,
    },
    Run { run: String, cwd: String },
}

/// What an agent pane is doing. Shells stay idle.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum PaneState {
    Idle,
    Working,
    /// Asking the user something (a permission, a question).
    Needs,
    /// Finished a turn the user hasn't looked at yet.
    Done,
}

/// How a `wait` ended.
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum WaitEnd {
    Done,
    Text,
    Needs,
    Exited,
    Timeout,
}

/// What windows and `kaptn pane list` know about a pane.
#[derive(Serialize, Clone, Debug)]
pub struct PaneInfo {
    pub id: u32,
    pub title: String,
    pub cwd: String,
    pub state: PaneState,
    /// When kaptn will type "continue" (unix seconds).
    pub resume_at: Option<i64>,
    /// Stopped on a usage limit: the account it offers to go on in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub switch_to: Option<String>,
    /// A sign-in pane (settings → accounts), not part of any layout.
    pub login: bool,
    /// Which agent runs here (none: a shell); closing an agent pane asks first.
    pub agent: Option<String>,
    /// The pane whose agent started it (`kaptn pane spawn`); none: the user did.
    pub parent: Option<u32>,
    /// The Captain chat that started it, if one did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread: Option<u64>,
    /// While it needs the user: what for, when the agent said ("permission to use Bash").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asking: Option<String>,
    /// The branch of its own worktree, if it has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    /// While it's working: since when (unix ms).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    /// The issue its worktree was started for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue: Option<crate::trackers::IssueRef>,
}

#[derive(Serialize, Clone)]
pub struct TrackerInfo {
    #[serde(flatten)]
    pub account: crate::trackers::Account,
    /// Who it's signed in as; None: not signed in, or its tool isn't installed.
    pub user: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct AgentName {
    pub id: String,
    pub name: String,
    /// It can be the Captain (it has a `[headless]` way to run).
    pub captain: bool,
    /// It can have accounts of kaptn's (a config dir each), not only its existing login.
    pub accounts: bool,
    /// What the usage view says when the agent hasn't reported limits.
    pub limits_help: String,
}

#[derive(Serialize, Clone)]
pub struct AccountInfo {
    #[serde(flatten)]
    pub account: crate::agents::Account,
    /// Its config dir; None: the agent's usual one.
    pub dir: Option<PathBuf>,
}

#[derive(Serialize, Clone)]
pub struct ConfigFile {
    pub id: String,
    pub path: PathBuf,
    pub values: serde_json::Value,
    pub editable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A conversation of an account's, to resume.
#[derive(Serialize)]
pub struct Conversation {
    pub agent: String,
    pub account: String,
    #[serde(flatten)]
    pub found: crate::sessions::Found,
}

#[derive(Serialize)]
pub struct AccountUsage {
    pub id: String,
    pub agent: String,
    pub name: String,
    pub usage: Option<crate::usage::Usage>,
}

/// From the daemon: a reply, or an event every window gets (pane, exit, state, cwd, resume, layout,
/// agents, settings, resync).
#[derive(Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Msg {
    Ok,
    Error { error: String },
    Panes { panes: Vec<PaneInfo> },
    /// The reply to a spawn.
    Spawned(PaneInfo),
    /// A pane started.
    Pane(PaneInfo),
    /// A pane ended: its program exited well (`ok`) or not; `closed`: someone closed it (the user,
    /// an agent, the Captain), not on its own.
    Exit { id: u32, ok: bool, closed: bool },
    /// `asking` and `since` as in `PaneInfo`.
    State {
        id: u32,
        state: PaneState,
        #[serde(skip_serializing_if = "Option::is_none")]
        asking: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        since: Option<i64>,
    },
    Cwd { id: u32, cwd: String },
    Resume { id: u32, at: Option<i64> },
    Text { text: String },
    Waited {
        state: WaitEnd,
        /// When it needs the user: what for, if the agent said.
        #[serde(skip_serializing_if = "Option::is_none")]
        asking: Option<String>,
    },
    Result { text: String, path: PathBuf },
    Account { account: crate::agents::Account },
    Trackers { accounts: Vec<TrackerInfo>, links: std::collections::BTreeMap<String, String> },
    TrackerAccount { account: crate::trackers::Account },
    Issues { source: crate::trackers::Source, issues: Vec<crate::trackers::Issue> },
    Issue { source: crate::trackers::Source, issue: crate::trackers::Detail },
    /// `accounts`: how many tracker accounts there are (none: nothing to show).
    MyIssues { issues: Vec<crate::trackers::Mine>, accounts: usize },
    /// The asking device itself: its name and what it may do.
    Device { device: crate::remote::Device },
    PushKey { key: String },
    Shells { shells: Vec<crate::shells::Shell> },
    /// By folder; one in none isn't there.
    Repos { repos: std::collections::BTreeMap<String, crate::trackers::Repo> },
    /// `open`: the door listens; `port`: where.
    Remote { open: bool, port: u16, tailscale: crate::remote::Tailscale, devices: Vec<crate::remote::Device> },
    /// A pairing on offer: the link a device opens (as a QR code too), good for `minutes`;
    /// `private`: on the Tailscale address (else this computer's only).
    Pairing { link: String, svg: String, minutes: u64, private: bool },
    Agents { agents: Vec<AgentName>, accounts: Vec<AccountInfo> },
    Config { account: String, files: Vec<ConfigFile> },
    Settings { settings: crate::settings::Settings },
    Usage { days: u64, accounts: Vec<AccountUsage> },
    /// Newest first.
    Sessions { sessions: Vec<Conversation> },
    Memory { files: Vec<crate::memory::File> },
    /// A unified diff, and what it's against ("kaptn/claude-3 since it branched from main").
    Diff { text: String, against: String },
    /// `Req::Changes`: the diff, what it's against, the folder, whether something works there now
    /// (`locked`: no editing or undoing), and whether it's a git repository.
    Changes { text: String, against: String, dir: String, locked: bool, git: bool },
    /// A folder's files (`Req::Files`), from `dir`.
    Files { dir: String, files: Vec<String> },
    /// The last commits (`Req::Commits`), newest first.
    Commits { commits: Vec<Commit> },
    /// A file read (its text, and its hash for writing it back), or why it isn't edited here; after
    /// a write, its new hash.
    /// `before`: the file where its changes are told from (its Changes pane's diff beside it; empty:
    /// not there then; none: outside git).
    File { path: String, text: Option<String>, hash: String, why: Option<String>, before: Option<String> },
    Projects { projects: Vec<crate::projects::Project>, groups: crate::projects::Groups },
    Worktrees { worktrees: Vec<crate::worktrees::Leftover> },
    Ship(crate::ship::Status),
    Finished { worktrees: Vec<crate::archive::Finished> },
    Archives { archived: Vec<crate::archive::Archived> },
    /// A worktree archived: the reply to `archive`, and an event (kaptn archived one by itself).
    Archived(Box<crate::archive::Archived>),
    /// A workspace's id.
    Workspace { id: String },
    /// One event of a Captain thread, as it happens.
    Captain { thread: u64, event: serde_json::Value },
    CaptainThreads { threads: Vec<crate::captain::Listed> },
    Thread { thread: crate::captain::Thread },
    /// A thread read back: its events, and the kinds of request it may make without asking now.
    CaptainLog { thread: u64, events: Vec<serde_json::Value>, allowed: std::collections::BTreeSet<crate::captain::Kind> },
    /// What thread `thread` may do without asking changed.
    CaptainAllowed { thread: u64, allowed: std::collections::BTreeSet<crate::captain::Kind> },
    Alerts { alerts: Vec<crate::alerts::Alert> },
    Watches { watches: Vec<crate::watches::Watch> },
    /// Every notepad: the reply to `notes`, and an event as one changes.
    Notes { notes: crate::notes::Notes },
    /// The paths of a `LinkPaths` that are there.
    Found { paths: Vec<String> },
    /// `free`: other names are taken too (Claude's full model names).
    Models { agent: String, models: Vec<ModelInfo>, free: bool },
    Roles { roles: Vec<crate::roles::RoleDef> },
    /// The new view's id.
    Viewed { id: u32 },
    FlowFiles { flows: Vec<crate::flowfile::FlowFile> },
    FlowSource { file: crate::flowfile::FlowFile, flow: serde_json::Value },
    Checked { problems: Vec<String> },
    FlowSaved { path: PathBuf, problems: Vec<String> },
    /// The layout as of revision `rev`: an event when it changes, the reply to `layout`, and the reply
    /// to an edit made on an older revision (redo it on this one).
    Layout { layout: crate::layout::Layout, rev: u64 },
    /// The edit was taken: the layout is now at `rev`.
    Laid { rev: u64 },
    /// The window fell behind the events and missed some: it fetches everything again.
    Resync,
    /// A flow run, as it is now: the reply to `flowrun` and `flowshow`, and an event as it moves on.
    Run(Box<crate::runner::RunInfo>),
    Runs { runs: Vec<crate::runner::RunInfo> },
}

impl Msg {
    pub fn error(e: impl std::fmt::Display) -> Msg {
        Msg::Error { error: e.to_string() }
    }

    /// As JSON text, with the request's `rid` when it had one.
    pub fn to_json(&self, rid: Option<&serde_json::Value>) -> String {
        // Written once, straight to text (not through a Value: a chat's log is thousands of events),
        // `rid` put in first: every message is an object (tagged by `t`).
        let text = serde_json::to_string(self).expect("Msg serializes");
        match rid {
            Some(rid) => format!("{{\"rid\":{rid},{}", &text[1..]),
            None => text,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wire_format() {
        let info = PaneInfo { id: 3, title: "pwsh".into(), cwd: "C:\\".into(), state: PaneState::Done, resume_at: None, switch_to: None, login: false, agent: None, parent: None, thread: None, asking: None, worktree: None, since: None, issue: None };
        let v: serde_json::Value = serde_json::from_str(&Msg::Pane(info.clone()).to_json(None)).unwrap();
        assert_eq!(v, serde_json::json!({"t": "pane", "id": 3, "title": "pwsh", "cwd": "C:\\", "state": "done", "resume_at": null, "login": false, "agent": null, "parent": null}));
        let v: serde_json::Value = serde_json::from_str(&Msg::Spawned(info).to_json(Some(&7.into()))).unwrap();
        assert_eq!((v["t"].as_str(), v["id"].as_u64(), v["rid"].as_u64()), (Some("spawned"), Some(3), Some(7)));
        assert_eq!(Msg::Ok.to_json(None), r#"{"t":"ok"}"#);
        let r: Req = serde_json::from_str(r#"{"t":"notify","pane":2,"state":"needs","session":"s1"}"#).unwrap();
        assert!(matches!(r, Req::Notify { pane: 2, state: PaneState::Needs, session: Some(_), reason: None, question: false }));
        // A worktree by its pane or, left behind, by its folder; a request with a `rid` too.
        let r: Req = serde_json::from_str(r#"{"t":"worktreeend","pane":4,"merge":true,"rid":9}"#).unwrap();
        assert!(matches!(r, Req::WorktreeEnd { of: Target::Pane(4), merge: true }));
        let r: Req = serde_json::from_str(r#"{"t":"diff","path":"C:\\w\\api-claude-1"}"#).unwrap();
        assert!(matches!(r, Req::Diff { of: Target::Path(p) } if p.as_os_str() == "C:\\w\\api-claude-1"));
        assert!(serde_json::from_str::<Req>(r#"{"t":"push"}"#).is_err(), "it names one");
        assert!(serde_json::from_str::<Req>(r#"{"t":"notify","pane":2,"state":"sleeping"}"#).is_err(), "only real states");
        assert!(matches!(serde_json::from_str(r#"{"t":"send","id":1,"text":"x"}"#).unwrap(), Req::Send { enter: true, .. }));
    }
}
