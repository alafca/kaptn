//! A pane: one PTY child, mirrored into a VT grid so a client that attaches late
//! gets the exact screen, then the live byte stream.
use alacritty_terminal::event::{Event, EventListener, WindowSize};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{test::TermSize, Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor, Rgb};
use crate::protocol::{Msg, PaneInfo, PaneState};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::fmt::Write as _;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

/// How far back `shows` looks.
const SHOWN_LINES: usize = 1000;

/// The terminal a pane keeps: as many lines back as the user's scrollback setting (what a window
/// attaching again gets back), and never fewer than `shows` reads. Each line kept costs a row of
/// cells, about 24 bytes a column.
fn term_config(scrollback: usize) -> Config {
    Config { scrolling_history: scrollback.max(SHOWN_LINES), ..Config::default() }
}

pub const FG: Rgb = Rgb { r: 0xc7, g: 0xbb, b: 0xb2 };
pub const BG: Rgb = Rgb { r: 0x07, g: 0x13, b: 0x24 };

type Writer = Arc<Mutex<Box<dyn Write + Send>>>;

#[derive(Clone)]
struct Listener {
    writer: Writer,
    size: Arc<Mutex<(u16, u16)>>,
}

impl EventListener for Listener {
    // The daemon is the one terminal that answers queries (cursor position,
    // device attributes, colors): ConPTY and TUIs block on them even with no
    // window attached. The UI swallows the same queries so nobody answers twice.
    fn send_event(&self, event: Event) {
        let reply = match event {
            Event::PtyWrite(s) => s,
            Event::ColorRequest(i, f) => f(match i {
                i if i == NamedColor::Background as usize => BG,
                _ => FG, // ponytail: palette indices answer fg; add a real palette if an agent cares
            }),
            Event::TextAreaSizeRequest(f) => {
                let (cols, rows) = *self.size.lock().unwrap();
                f(WindowSize { num_lines: rows, num_cols: cols, cell_width: 8, cell_height: 16 })
            }
            _ => return,
        };
        let mut w = self.writer.lock().unwrap();
        let _ = w.write_all(reply.as_bytes());
        let _ = w.flush();
    }
}

pub struct Pane {
    pub id: u32,
    pub title: String,
    term: Mutex<Term<Listener>>,
    writer: Writer,
    /// Taken on exit: dropping it closes the pseudoconsole, which ends the reader on Windows.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    size: Arc<Mutex<(u16, u16)>>,
    /// Dropped when the child exits, which ends every attached stream.
    tx: Mutex<Option<broadcast::Sender<Arc<[u8]>>>>,
    /// Working directory as last reported by the shell (OSC 7 or the PowerShell prompt).
    pub cwd: Mutex<String>,
    /// What the pane is doing, for anyone to watch (`watch`) instead of polling.
    status: tokio::sync::watch::Sender<Status>,
    /// Infer "working"/"done" from output (agents without precise signals).
    activity: bool,
    /// Activity counts only after the user typed something: startup redraws aren't work.
    armed: AtomicBool,
    last_input: Mutex<Instant>,
    last_output: Mutex<Instant>,
    /// Sends an event (cwd, state, resume) to every window.
    emit: Box<dyn Fn(Msg) + Send + Sync>,
    pub agent: Option<(String, PathBuf)>,
    /// When kaptn will type "continue" (unix seconds): the agent stopped on a usage limit.
    pub resume_at: Mutex<Option<i64>>,
    /// The account it offers to go on in, having stopped on a usage limit (switch.rs).
    switch_to: Mutex<Option<String>>,
    pub login: bool,
    /// The account it runs as (an agent's), for bringing it back after a restart.
    pub account: Option<String>,
    /// The agent's conversation, as it reports it (Claude's hooks, Codex's notification) or as kaptn
    /// finds it (opencode): what it resumes after a restart.
    session: Mutex<Option<String>>,
    /// When it started (unix ms): opencode's conversation is the newest one in its folder since then.
    pub started_ms: i64,
    /// The user closed it (`kill`), as opposed to its program ending on its own or being killed by the OS.
    killed: AtomicBool,
    /// The user typed into it (`input`), not kaptn or an agent (`send_text`).
    typed: AtomicBool,
    /// Who started it: an agent's pane (`kaptn pane spawn`) or a Captain thread (wake.rs); None: the user.
    pub parent: Option<crate::wake::Parent>,
    /// Its own secret, in its env (`KAPTN_PANE_TOKEN`): `kaptn pane` and hooks inside it sign with it,
    /// so the daemon knows which pane asks.
    pub token: String,
    /// Counts the times it finished a turn or started asking the user something (wake.rs).
    seq: std::sync::atomic::AtomicU64,
    /// What it asks the user, while it needs them (`PaneInfo::asking`).
    asking: Mutex<Option<String>>,
    /// While it's working: since when (`PaneInfo::since`).
    since: Mutex<Option<i64>>,
    /// The user answered its question yes or no with Enter: working, unless the screen soon says
    /// the turn was interrupted (`Agent::interrupted`).
    answered: AtomicBool,
    /// It needs you for a question of its own (Claude's AskUserQuestion): Enter may answer one of
    /// several, so it's working again only when a hook says so (Claude's PostToolUse or
    /// PostToolUseFailure for it; without one it stays at needs until its next hook). Cleared once it
    /// no longer needs you.
    question: AtomicBool,
    /// Its turn ended while it still worked in the background: done once that's off the screen.
    done_behind: AtomicBool,
    /// It needs you for an approval on its screen (`Agent::approvals`), until that goes.
    approving: AtomicBool,
    /// The user last pressed or clicked while its screen offered a restart (`Agent::restarts`).
    restart: AtomicBool,
    /// What `send_text` last typed (its first line) and the screen just before: `shows` counts only
    /// what came after.
    sent: Mutex<Option<(String, String)>>,
    /// A flow node's model, effort and read-only access: it comes back with them.
    pub opts: crate::protocol::AgentOpts,
    /// Its own worktree (a pane started in one), kept when it comes back after a restart.
    pub tree: Option<crate::worktrees::Tree>,
    /// An agent in a folder it shares: the folder as it was when it started there
    /// (`worktrees::start_snapshot`), what its changes are told against.
    pub start: Option<String>,
    /// A terminal the user picked (not the default shell): it comes back running it.
    pub cmd: Option<Vec<String>>,
}

/// A pane's state as `Pane::watch` sees it change.
#[derive(Clone, Copy, Debug)]
pub struct Status {
    /// Agents only; shells stay idle.
    pub state: PaneState,
    /// The agent finished what it was last given: "done" since the last input. Stays true after the
    /// user looks at it (done → idle), so `kaptn pane wait` can't miss it.
    pub finished: bool,
    /// Counts output chunks: it changes whenever something new is on screen.
    pub output: u64,
    pub exited: bool,
}

/// How a pane is started.
pub struct Spawn<'a> {
    pub id: u32,
    pub title: Option<String>,
    pub cmd: &'a [String],
    pub env: &'a [(String, String)],
    pub cwd: Option<&'a str>,
    pub cols: u16,
    pub rows: u16,
    pub activity: bool,
    /// Agent id and the config dir it runs with (for limits); None for shells and sign-ins.
    pub agent: Option<(String, PathBuf)>,
    /// A sign-in pane (settings → accounts), not part of any layout.
    pub login: bool,
    pub account: Option<String>,
    pub parent: Option<crate::wake::Parent>,
    pub token: String,
    pub opts: crate::protocol::AgentOpts,
    pub tree: Option<crate::worktrees::Tree>,
    pub start: Option<String>,
    pub cmd_kept: Option<Vec<String>>,
    /// Lines of history its terminal keeps (the scrollback setting).
    pub scrollback: usize,
}

/// The pane's program: PATHEXT-aware lookup (npm installs agents as `.cmd` shims on Windows),
/// started in `cwd` with a clean environment plus `env`.
fn command(id: u32, token: &str, cmd: &[String], cwd: &Path, env: &[(String, String)]) -> anyhow::Result<(CommandBuilder, PathBuf)> {
    let program = which::which(&cmd[0]).map_err(|_| anyhow::anyhow!("it isn't installed, or isn't on PATH. Install it, then open the pane again."))?;
    let mut cb = CommandBuilder::new(&program);
    cb.args(&cmd[1..]);
    cb.cwd(cwd);
    let (drop, set) = child_env();
    drop.iter().for_each(|k| cb.env_remove(k));
    set.into_iter().for_each(|(k, v)| cb.env(k, v));
    cb.env("TERM", "xterm-256color");
    cb.env("COLORTERM", "truecolor");
    cb.env("KAPTN_PANE_ID", id.to_string());
    cb.env("KAPTN_PANE_TOKEN", token);
    // Whose token it is: a test in the pane that starts its own daemon (KAPTN_STATE_DIR) mustn't use it.
    cb.env("KAPTN_PANE_DAEMON", crate::state_dir());
    for (k, v) in env {
        cb.env(k, v);
    }
    Ok((cb, program))
}

/// The daemon's env as a program kaptn starts (a pane's, the Captain) gets it: what to drop, what to
/// set. Agents' own env from whoever started the daemon (their TOML's `env_prefixes`) and kaptn's
/// (each gets its own) don't pass on; commands aren't looked up in the current folder first on
/// Windows (a planted git.exe); and `kaptn` is on PATH, so agents can drive kaptn without a global install.
pub fn child_env() -> (Vec<String>, Vec<(&'static str, std::ffi::OsString)>) {
    let ours: Vec<&str> = crate::agents::agents().iter().flat_map(|a| a.env_prefixes.iter().map(String::as_str)).chain(["KAPTN_"]).collect();
    let drop = std::env::vars_os().map(|(k, _)| k.to_string_lossy().into_owned()).filter(|k| ours.iter().any(|p| k.starts_with(p))).collect();
    let mut set = vec![("NoDefaultCurrentDirectoryInExePath", "1".into())];
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        let path = std::env::var_os("PATH").unwrap_or_default();
        if let Ok(p) = std::env::join_paths(std::iter::once(dir).chain(std::env::split_paths(&path))) {
            set.push(("PATH", p));
        }
    }
    (drop, set)
}

/// Mirrors the child's output into the grid and out to attached clients, and notices cwd changes
/// and activity on the way. Runs on its own thread until the output ends.
fn read_loop(p: Arc<Pane>, mut reader: Box<dyn Read + Send>, scrape_prompt: bool) {
    let mut parser: Processor = Processor::new();
    let mut buf = [0u8; 16384];
    while let Ok(n @ 1..) = reader.read(&mut buf) {
        // Parse and broadcast under one lock, so `attach` sees no gap or duplicate.
        let mut term = p.term.lock().unwrap();
        parser.advance(&mut *term, &buf[..n]);
        // A synchronized update (DECSET 2026) left open ends at its timeout, as in a terminal: else the
        // grid (what an attach is sent, `kaptn pane read`) stays as it was until the program closes it.
        if parser.sync_timeout().sync_timeout().is_some_and(|t| Instant::now() >= t) {
            parser.stop_sync(&mut *term);
        }
        if let Some(tx) = &*p.tx.lock().unwrap() {
            let _ = tx.send(buf[..n].into());
        }
        let found = osc7_cwd(&buf[..n]).or_else(|| scrape_prompt.then(|| prompt_cwd(&cursor_line(&term))).flatten());
        drop(term);
        p.status.send_modify(|s| s.output += 1);
        if let Some(dir) = found {
            p.set_cwd(dir);
        }
        // Output that isn't just the echo of what the user typed means the agent is busy; not while it
        // asks the user something (a question redraws too).
        if p.activity && p.armed.load(Ordering::Relaxed) && n > 16 && p.last_input().elapsed() > Duration::from_millis(500) && p.state() != PaneState::Needs {
            *p.last_output.lock().unwrap() = Instant::now();
            p.set_state(PaneState::Working);
        }
        // Just after the user answered its question by Enter: a no shows as the turn interrupted.
        // ponytail: its marker in the last lines, for 3 s; an older one that close by would count.
        if p.answered.load(Ordering::Relaxed) {
            if p.last_input().elapsed() > Duration::from_secs(3) {
                p.answered.store(false, Ordering::Relaxed);
            } else if p.interrupted() {
                p.set_state(PaneState::Idle);
            }
        }
    }
}

impl Pane {
    /// Spawns a PTY child. `on_exit` runs once the child has exited; `emit` carries cwd/state events.
    pub fn spawn(
        s: Spawn,
        on_exit: impl FnOnce(bool) + Send + 'static,
        emit: impl Fn(Msg) + Send + Sync + 'static,
    ) -> anyhow::Result<Arc<Pane>> {
        let Spawn { id, title, cmd, env, cwd, cols, rows, activity, agent, login, account, parent, token, opts, tree, start, cmd_kept, scrollback } = s;
        let pair = native_pty_system().openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })?;
        let start_dir: PathBuf = cwd.map(Into::into).or_else(dirs::home_dir).unwrap_or_else(|| ".".into());
        let (cb, program) = command(id, &token, cmd, &start_dir, env)?;
        let mut child = pair.slave.spawn_command(cb)?;
        drop(pair.slave);

        let writer: Writer = Arc::new(Mutex::new(pair.master.take_writer()?));
        let size = Arc::new(Mutex::new((cols, rows)));
        let term = Term::new(
            term_config(scrollback),
            &TermSize::new(cols as usize, rows as usize),
            Listener { writer: writer.clone(), size: size.clone() },
        );
        let (tx, _) = broadcast::channel(1024);
        let pane = Arc::new(Pane {
            id,
            title: title.unwrap_or_else(|| program.file_stem().unwrap_or_default().to_string_lossy().into()),
            term: Mutex::new(term),
            writer,
            killer: Mutex::new(child.clone_killer()),
            master: Mutex::new(Some(pair.master)),
            size,
            tx: Mutex::new(Some(tx)),
            cwd: Mutex::new(start_dir.to_string_lossy().into()),
            status: tokio::sync::watch::channel(Status { state: PaneState::Idle, finished: false, output: 0, exited: false }).0,
            activity,
            armed: AtomicBool::new(false),
            last_input: Mutex::new(Instant::now()),
            last_output: Mutex::new(Instant::now()),
            emit: Box::new(emit),
            agent,
            resume_at: Mutex::new(None),
            switch_to: Mutex::new(None),
            login,
            account,
            session: Mutex::new(None),
            started_ms: crate::resume::now_ms(),
            killed: AtomicBool::new(false),
            typed: AtomicBool::new(false),
            parent,
            token,
            seq: Default::default(),
            asking: Mutex::new(None),
            since: Mutex::new(None),
            answered: AtomicBool::new(false),
            question: AtomicBool::new(false),
            done_behind: AtomicBool::new(false),
            approving: AtomicBool::new(false),
            restart: AtomicBool::new(false),
            sent: Mutex::new(None),
            opts,
            tree,
            start,
            cmd: cmd_kept,
        });
        // PowerShell doesn't report its folder (OSC 7) by default; read it off its prompt instead.
        let stem = program.file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
        let scrape_prompt = matches!(stem.as_str(), "pwsh" | "powershell" | "cmd");
        let reader = pane.master.lock().unwrap().as_ref().unwrap().try_clone_reader()?;
        let p = pane.clone();
        std::thread::spawn(move || read_loop(p, reader, scrape_prompt));
        // ConPTY keeps the output pipe open after the child dies, so exit comes from wait(), not EOF.
        let p = pane.clone();
        std::thread::spawn(move || {
            let ok = child.wait().map(|s| s.success()).unwrap_or(false);
            std::thread::sleep(std::time::Duration::from_millis(100)); // let the last output drain
            p.master.lock().unwrap().take();
            p.tx.lock().unwrap().take();
            p.status.send_modify(|s| s.exited = true);
            on_exit(ok);
        });
        Ok(pane)
    }

    /// What windows know about the pane (list and spawned replies).
    pub fn info(&self) -> PaneInfo {
        PaneInfo {
            id: self.id,
            title: self.title.clone(),
            cwd: self.cwd.lock().unwrap().clone(),
            state: self.state(),
            resume_at: *self.resume_at.lock().unwrap(),
            switch_to: self.switch_to.lock().unwrap().clone(),
            login: self.login,
            agent: self.agent.as_ref().map(|(id, _)| id.clone()),
            parent: self.parent_pane(),
            thread: self.parent_thread(),
            asking: self.asking(),
            worktree: self.tree.as_ref().map(|t| t.branch.clone()),
            issue: self.tree.as_ref().and_then(|t| t.issue.clone()),
            since: *self.since.lock().unwrap(),
        }
    }

    /// Its program has ended.
    pub fn exited(&self) -> bool {
        self.status.borrow().exited
    }

    pub fn state(&self) -> PaneState {
        self.status.borrow().state
    }

    /// Its status now, and every change after.
    pub fn watch(&self) -> tokio::sync::watch::Receiver<Status> {
        self.status.subscribe()
    }

    /// A folder the same one spelled otherwise (`C:/x`, `C:\x`) is no move.
    fn set_cwd(&self, dir: String) {
        let old = std::mem::replace(&mut *self.cwd.lock().unwrap(), dir.clone());
        if !crate::sessions::same_dir(old.as_ref(), dir.as_ref()) {
            (self.emit)(Msg::Cwd { id: self.id, cwd: dir });
        }
    }

    pub fn seq(&self) -> u64 {
        self.seq.load(Ordering::Relaxed)
    }

    /// What it asks the user; kept only while it needs them.
    pub fn asking(&self) -> Option<String> {
        self.asking.lock().unwrap().clone()
    }

    /// It needs the user, for `why` (if the agent said).
    /// Needs the user, for `why` as the agent says it: one line, short, so a pane's own words can't
    /// pass for kaptn's (`[kaptn]` news, the Captain's view of the panes).
    /// `question`: a question of its own (`Pane::question`).
    pub fn set_needs(&self, why: Option<String>, question: bool) {
        // Its first line, off a box's border.
        let line = |w: String| w.lines().next().unwrap_or_default().trim_matches(|c: char| c.is_whitespace() || "│┃║|[".contains(c)).chars().take(200).collect::<String>();
        // Asked already: what it said first stays (Claude's notification after its question only
        // says it needs input), and so does whether it's a question of its own.
        // ponytail: a second question while still asking keeps the first's words; clear it when an
        // agent chains them.
        let mut asking = self.asking.lock().unwrap();
        let already = self.state() == PaneState::Needs;
        if !already || asking.is_none() {
            *asking = why.map(line).filter(|w| !w.is_empty());
        }
        self.question.store(question || already && self.question.load(Ordering::Relaxed), Ordering::Relaxed);
        drop(asking);
        self.set_state(PaneState::Needs);
    }

    pub fn set_state(&self, s: PaneState) {
        // Done while the screen says it still works in the background (a shell it left running):
        // working until that goes (`tick`). Any other state is news of its own.
        let behind = s == PaneState::Done && self.behind();
        self.done_behind.store(behind, Ordering::Relaxed);
        let s = if behind { PaneState::Working } else { s };
        if s != PaneState::Needs {
            self.asking.lock().unwrap().take();
            self.question.store(false, Ordering::Relaxed);
        }
        if s != PaneState::Working {
            self.answered.store(false, Ordering::Relaxed);
        }
        if s == PaneState::Done {
            // Redraws after a finished turn aren't new work; only the next input starts some.
            self.armed.store(false, Ordering::Relaxed);
        }
        let mut changed = false;
        self.status.send_if_modified(|st| {
            changed = st.state != s;
            // Asking the user something is never finished; a "done" after it is.
            let finished = s == PaneState::Done || (st.finished && s != PaneState::Needs);
            let modified = changed || finished != st.finished;
            (st.state, st.finished) = (s, finished);
            modified
        });
        if changed && matches!(s, PaneState::Done | PaneState::Needs) {
            self.seq.fetch_add(1, Ordering::Relaxed);
        }
        // Working: since it started (kept while it works on); otherwise none.
        let since = {
            let mut since = self.since.lock().unwrap();
            *since = (s == PaneState::Working).then(|| since.unwrap_or_else(crate::resume::now_ms));
            *since
        };
        // After the watch's lock is released (see ARCHITECTURE.md, locks).
        if changed {
            (self.emit)(Msg::State { id: self.id, state: s, asking: self.asking(), since });
        }
    }

    /// Called every second: activity-watched panes that went quiet are done.
    // ponytail: 4 s of silence = done (but while an approval of its own shows, `approval`); a
    // pattern per agent if a TUI pauses mid-turn otherwise.
    pub fn tick(&self) {
        if self.approval() {
            return;
        }
        let quiet = self.activity && self.state() == PaneState::Working && self.last_output.lock().unwrap().elapsed() > Duration::from_secs(4);
        if quiet || (self.done_behind.load(Ordering::Relaxed) && !self.behind()) {
            self.set_state(PaneState::Done);
        }
    }

    /// Whether it waits on an approval (`Agent::approvals`): one shown while it works needs you
    /// (what it asks, its line); gone unanswered (it carried on by itself), it works again. Just
    /// after a key, the old one may still be on screen: that's not a new one.
    fn approval(&self) -> bool {
        const APPROVAL_LINES: usize = 15;
        let Some(marks) = self.def().map(|a| &a.approvals).filter(|m| !m.is_empty()) else { return false };
        let state = self.state();
        if self.approving.load(Ordering::Relaxed) && state != PaneState::Needs {
            self.approving.store(false, Ordering::Relaxed); // answered
        }
        let watching = self.approving.load(Ordering::Relaxed) || (state == PaneState::Working && self.last_input().elapsed() > Duration::from_secs(2));
        if !watching {
            return false;
        }
        // Its last lines only: a dialog sits at the bottom; the same words in what it wrote above
        // (a file it read, a diff) aren't one.
        let screen = self.text(APPROVAL_LINES);
        match (marks.iter().find(|m| screen.contains(m.as_str())), self.approving.load(Ordering::Relaxed)) {
            (Some(m), false) => {
                self.approving.store(true, Ordering::Relaxed);
                self.set_needs(Some(crate::prompt::question(&screen, m)), false);
                true
            }
            (Some(_), true) => true,
            (None, true) => {
                self.approving.store(false, Ordering::Relaxed);
                *self.last_output.lock().unwrap() = Instant::now();
                self.set_state(PaneState::Working);
                true
            }
            (None, false) => false,
        }
    }

    /// The bottom of the screen says its agent still works in the background (`Agent::background`).
    fn behind(&self) -> bool {
        let Some(marks) = self.def().map(|a| &a.background).filter(|m| !m.is_empty()) else { return false };
        self.text(3).lines().any(|l| marks.iter().any(|m| shows_mark(l, m)))
    }

    /// Schedules (or with None cancels) an automatic "continue".
    pub fn set_resume(&self, at: Option<i64>) {
        let changed = std::mem::replace(&mut *self.resume_at.lock().unwrap(), at) != at;
        if changed {
            (self.emit)(Msg::Resume { id: self.id, at });
        }
    }

    /// Offers (or with None stops offering) to go on in another account.
    pub fn set_switch(&self, to: Option<String>) {
        let changed = std::mem::replace(&mut *self.switch_to.lock().unwrap(), to.clone()) != to;
        if changed {
            (self.emit)(Msg::Pane(self.info()));
        }
    }

    /// Records the agent's conversation; true when it changed (then the saved panes need writing).
    pub fn set_session(&self, id: &str) -> bool {
        let mut cur = self.session.lock().unwrap();
        let changed = cur.as_deref() != Some(id);
        *cur = Some(id.to_string());
        changed
    }

    pub fn session(&self) -> Option<String> {
        self.session.lock().unwrap().clone()
    }

    /// What `saved.rs` keeps of the pane to bring it back after a restart.
    pub fn saved(&self) -> crate::saved::Saved {
        let (cols, rows) = *self.size.lock().unwrap();
        crate::saved::Saved {
            id: self.id,
            agent: self.agent.as_ref().map(|(a, _)| a.clone()),
            account: self.account.clone(),
            cwd: self.cwd.lock().unwrap().clone(),
            session: self.session.lock().unwrap().clone(),
            cols,
            rows,
            parent: self.parent_pane(),
            thread: self.parent_thread(),
            opts: self.opts.clone(),
            tree: self.tree.clone(),
            start: self.start.clone(),
            cmd: self.cmd.clone(),
        }
    }

    /// The Captain chat that started it, if one did.
    pub fn parent_thread(&self) -> Option<u64> {
        self.parent.and_then(crate::wake::Parent::thread)
    }

    /// Its agent's definition (agents/*.toml), if it runs one.
    fn def(&self) -> Option<&'static crate::agents::Agent> {
        self.agent.as_ref().and_then(|(a, _)| crate::agents::agent(a))
    }

    /// Whether the user typed into it (in a window): they took it over.
    pub fn typed_into(&self) -> bool {
        self.typed.load(Ordering::Relaxed)
    }

    /// Whether kaptn reads its agent as done only by its going quiet (no hooks report it).
    pub fn watched_by_activity(&self) -> bool {
        self.activity
    }

    /// The pane whose agent started it, if one did: it's a helper.
    pub fn parent_pane(&self) -> Option<u32> {
        match self.parent {
            Some(crate::wake::Parent::Pane(p)) => Some(p),
            _ => None,
        }
    }

    /// When the user last typed into the pane.
    pub fn last_input(&self) -> Instant {
        *self.last_input.lock().unwrap()
    }

    /// Types `text` as the user would paste it (bracketed when the program asked for that, so a
    /// multi-line message stays one message), then Enter on its own: TUIs ignore an Enter that
    /// arrives inside a paste.
    pub fn send_text(self: &Arc<Self>, text: &str, enter: bool) {
        let text = &plain(text);
        let first = text.lines().next().unwrap_or_default().trim().to_string();
        *self.sent.lock().unwrap() = Some((first, self.text(SHOWN_LINES)));
        let bracketed = self.term.lock().unwrap().mode().contains(TermMode::BRACKETED_PASTE);
        let pasted = if bracketed { format!("\x1b[200~{text}\x1b[201~") } else { text.to_string() };
        self.write(pasted.as_bytes(), false);
        if enter {
            let p = self.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(150));
                p.write(b"\r", false);
            });
        }
    }

    /// Whether `t` showed up on screen after what `send_text` last typed (anywhere, if nothing was
    /// typed yet). The line echoing what was typed (a shell's command line) doesn't count.
    // ponytail: counts occurrences in the last SHOWN_LINES lines; over that much output in between,
    // older ones scroll out and a new one can go unseen. An output counter per line if that bites.
    pub fn shows(&self, t: &str) -> bool {
        let sent = self.sent.lock().unwrap().clone();
        let echo = sent.as_ref().map(|(s, _)| s.as_str()).filter(|s| !s.is_empty());
        let count = |screen: &str| screen.lines().filter(|l| l.contains(t) && !echo.is_some_and(|e| l.contains(e))).count();
        count(&self.text(SHOWN_LINES)) > sent.as_ref().map_or(0, |(_, before)| count(before))
    }

    /// The screen as plain text, scrollback included: its last `lines` lines, not counting empty ones
    /// at the bottom. Read from the bottom up, so it costs the lines asked for, not the scrollback.
    pub fn text(&self, lines: usize) -> String {
        let term = self.term.lock().unwrap();
        let grid = term.grid();
        let row_text = |l: i32| {
            let row = &grid[Line(l)];
            let s: String = (0..grid.columns()).filter(|&c| !row[Column(c)].flags.contains(Flags::WIDE_CHAR_SPACER)).map(|c| row[Column(c)].c).collect();
            s.trim_end().to_string()
        };
        let top = -(grid.history_size() as i32);
        let mut out: Vec<String> = (top..grid.screen_lines() as i32).rev().map(row_text).skip_while(String::is_empty).take(lines).collect();
        out.reverse();
        out.join("\n")
    }

    /// The bottom of the screen says its agent's turn was interrupted (`Agent::interrupted`).
    fn interrupted(&self) -> bool {
        let mark = self.def().and_then(|a| a.interrupted.as_deref());
        mark.is_some_and(|m| self.text(8).contains(m))
    }

    /// A turn began without anything typed: the agent got its first prompt on the command line.
    pub fn began(&self) {
        *self.last_input.lock().unwrap() = Instant::now();
        self.armed.store(true, Ordering::Relaxed);
    }

    pub fn input(&self, bytes: &[u8]) {
        // A click counts too (a mouse report): the restart is a button.
        let mark = self.def().and_then(|a| a.restarts.as_deref());
        let rows = self.size.lock().unwrap().1 as usize;
        self.restart.store(mark.is_some_and(|m| self.text(rows).contains(m)), Ordering::Relaxed);
        self.write(bytes, true);
    }

    /// It ends to be started again: the user's last key or click was on its restart.
    pub fn restarting(&self) -> bool {
        self.restart.load(Ordering::Relaxed) && !self.was_killed()
    }

    /// Bytes into the program: the user's (`input`), or kaptn's (`send_text`: a message, a helper's
    /// news). Only the user's take the pane over: they mark it typed into, and replace a pending
    /// automatic "continue" or switch.
    fn write(&self, bytes: &[u8], user: bool) {
        // Focus and mouse reports the terminal sends on its own (clicking between panes) aren't input:
        // they neither start work nor undo a finished turn (`Status::finished`).
        if !is_terminal_report(bytes) {
            if user {
                self.set_resume(None);
                self.set_switch(None);
                self.typed.store(true, Ordering::Relaxed);
            }
            *self.last_input.lock().unwrap() = Instant::now();
            self.armed.store(true, Ordering::Relaxed);
            self.status.send_if_modified(|s| std::mem::replace(&mut s.finished, false));
            // Answering what it asked: Escape interrupts the turn (and Claude says nothing: no Stop
            // hook); Enter or an option's number goes on with it, the tool it allowed running before
            // any hook says so. A no by Enter is read off the screen (`read_loop`). A question of its
            // own may have more tabs after the one Enter answered: its PostToolUse says when it goes on.
            if self.state() == PaneState::Needs
                && let Some(s) = answer(bytes)
                && !(s == PaneState::Working && self.question.load(Ordering::Relaxed))
            {
                self.answered.store(s == PaneState::Working, Ordering::Relaxed);
                // Quiet counts from the answer (its output stopped while it asked); a no ends the
                // turn, and the redraw after it isn't work.
                *self.last_output.lock().unwrap() = Instant::now();
                if s == PaneState::Idle {
                    self.armed.store(false, Ordering::Relaxed);
                }
                self.set_state(s);
            }
        }
        let mut w = self.writer.lock().unwrap();
        let _ = w.write_all(bytes);
        let _ = w.flush();
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        if cols == 0 || rows == 0 || *self.size.lock().unwrap() == (cols, rows) {
            return;
        }
        *self.size.lock().unwrap() = (cols, rows);
        let mut term = self.term.lock().unwrap();
        term.resize(TermSize::new(cols as usize, rows as usize));
        if let Some(m) = &*self.master.lock().unwrap() {
            let _ = m.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
        }
    }

    /// The scrollback setting changed: the terminal keeps that many lines back from now on (fewer:
    /// the oldest go now).
    pub fn set_scrollback(&self, scrollback: usize) {
        self.term.lock().unwrap().set_options(term_config(scrollback));
    }

    /// The user closes the pane.
    pub fn kill(&self) {
        self.killed.store(true, Ordering::Relaxed);
        let _ = self.killer.lock().unwrap().kill();
    }

    pub fn was_killed(&self) -> bool {
        self.killed.load(Ordering::Relaxed)
    }

    /// Screen snapshot as escape sequences plus a receiver for everything after it.
    pub fn attach(&self) -> (Vec<u8>, broadcast::Receiver<Arc<[u8]>>) {
        let term = self.term.lock().unwrap();
        let rx = match &*self.tx.lock().unwrap() {
            Some(tx) => tx.subscribe(),
            None => broadcast::channel(1).1,
        };
        (snapshot(&term).into_bytes(), rx)
    }
}

/// Re-draws the grid (scrollback included) on a freshly reset xterm of the same size.
fn snapshot<T>(term: &Term<T>) -> String {
    let grid = term.grid();
    let mode = *term.mode();
    let mut out = String::from("\x1bc");
    if mode.contains(TermMode::ALT_SCREEN) {
        out.push_str("\x1b[?1049h");
    }
    let mut style = String::new();
    let mut last: Option<(Color, Color, Flags)> = None;
    let top = -(grid.history_size() as i32);
    for l in top..grid.screen_lines() as i32 {
        if l > top {
            out.push_str("\r\n");
        }
        let row = &grid[Line(l)];
        let end = (0..grid.columns()).rposition(|c| !is_blank(&row[Column(c)])).map_or(0, |c| c + 1);
        for c in 0..end {
            let cell = &row[Column(c)];
            if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
                continue;
            }
            if last != Some((cell.fg, cell.bg, cell.flags)) {
                last = Some((cell.fg, cell.bg, cell.flags));
                let s = sgr(cell);
                if s != style {
                    out.push_str(&s);
                    style = s;
                }
            }
            out.push(cell.c);
            out.extend(cell.zerowidth().into_iter().flatten());
        }
        if !style.is_empty() {
            out.push_str("\x1b[0m");
            style.clear();
        }
        last = None;
    }
    for (flag, code) in [
        (TermMode::APP_CURSOR, "?1"),
        (TermMode::MOUSE_REPORT_CLICK, "?1000"),
        (TermMode::MOUSE_DRAG, "?1002"),
        (TermMode::MOUSE_MOTION, "?1003"),
        (TermMode::FOCUS_IN_OUT, "?1004"),
        (TermMode::SGR_MOUSE, "?1006"),
        (TermMode::BRACKETED_PASTE, "?2004"),
    ] {
        if mode.contains(flag) {
            let _ = write!(out, "\x1b[{code}h");
        }
    }
    if mode.contains(TermMode::APP_KEYPAD) {
        out.push_str("\x1b=");
    }
    // ponytail: scroll region and SGR-at-cursor aren't restored; TUIs redraw them on the next frame.
    let p = grid.cursor.point;
    let _ = write!(out, "\x1b[{};{}H", p.line.0 + 1, p.column.0 + 1);
    out.push_str(if mode.contains(TermMode::SHOW_CURSOR) { "\x1b[?25h" } else { "\x1b[?25l" });
    out
}

fn is_blank(cell: &Cell) -> bool {
    cell.c == ' '
        && cell.bg == Color::Named(NamedColor::Background)
        && !cell.flags.intersects(Flags::INVERSE | Flags::ALL_UNDERLINES | Flags::STRIKEOUT)
}

fn sgr(cell: &Cell) -> String {
    let mut s = String::new();
    for (flag, code) in [
        (Flags::BOLD, "1"),
        (Flags::DIM, "2"),
        (Flags::ITALIC, "3"),
        (Flags::UNDERLINE, "4"),
        (Flags::DOUBLE_UNDERLINE, "21"),
        (Flags::INVERSE, "7"),
        (Flags::HIDDEN, "8"),
        (Flags::STRIKEOUT, "9"),
    ] {
        if cell.flags.contains(flag) {
            s.push(';');
            s.push_str(code);
        }
    }
    color(&mut s, cell.fg, 30);
    color(&mut s, cell.bg, 40);
    if s.is_empty() { s } else { format!("\x1b[0{s}m") }
}

/// `base` is 30 for foreground, 40 for background.
fn color(s: &mut String, c: Color, base: u8) {
    let _ = match c {
        Color::Spec(Rgb { r, g, b }) => write!(s, ";{};2;{r};{g};{b}", base + 8),
        Color::Indexed(i) => write!(s, ";{};5;{i}", base + 8),
        Color::Named(n) => match n as usize {
            n @ 0..8 => write!(s, ";{}", base as usize + n),
            n @ 8..16 => write!(s, ";{}", base as usize + 60 + n - 8),
            // Dim variants of the eight base colors.
            n @ 259..267 => write!(s, ";{}", base as usize + n - 259),
            _ => Ok(()),
        },
    };
}

/// Text without control characters (but tabs and newlines; `\r\n` becomes `\n`): what `send_text`
/// types can't end the paste early (`ESC [201~`) or press keys.
fn plain(text: &str) -> String {
    text.replace("\r\n", "\n").chars().filter(|&c| c == '\n' || c == '\t' || !c.is_control()).collect()
}

/// Whether `line` has `pattern` in it, `#` in the pattern standing for a number ("· # shell" is in
/// "auto mode on · 2 shells").
fn shows_mark(line: &str, pattern: &str) -> bool {
    let Some((head, tail)) = pattern.split_once('#') else { return line.contains(pattern) };
    line.match_indices(head).any(|(i, _)| {
        let rest = &line[i + head.len()..];
        let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        digits > 0 && rest[digits..].starts_with(tail)
    })
}

/// Focus in/out (`ESC [ I` / `ESC [ O`) and SGR mouse reports (`ESC [ <`): sent by the terminal, not typed.
fn is_terminal_report(b: &[u8]) -> bool {
    b == b"\x1b[I" || b == b"\x1b[O" || b.starts_with(b"\x1b[<")
}

/// What a key answering a question on screen does to the turn, by the last one typed (a paste or
/// keys that came together end with it): Escape or Ctrl+C interrupt it; Enter or an option's number
/// go on with it. Arrows only move between options.
fn answer(b: &[u8]) -> Option<PaneState> {
    match b.last()? {
        0x1b | 0x03 => Some(PaneState::Idle),
        b'\r' | b'1'..=b'9' => Some(PaneState::Working),
        _ => None,
    }
}

fn cursor_line<T>(term: &Term<T>) -> String {
    let g = term.grid();
    let row = &g[g.cursor.point.line];
    (0..g.columns()).map(|c| row[Column(c)].c).collect()
}

/// `ESC ] 7 ; file://host/path BEL` → the path, when it's a folder on this machine: the folder
/// becomes the pane's (saved, resumed in, written to by `kaptn pane result`), and any program in the
/// pane can print this. Only looks inside one read chunk.
// ponytail: a sequence split across two reads is missed; the next prompt reports again.
fn osc7_cwd(chunk: &[u8]) -> Option<String> {
    let path = osc7_path(chunk)?;
    std::path::Path::new(&path).is_dir().then_some(path)
}

/// The path of an OSC 7 `file://` URI, never a network (UNC) path: Windows would connect to it.
/// The host isn't checked (shells name it in different ways); another machine's path is almost never
/// a folder here (`osc7_cwd`).
fn osc7_path(chunk: &[u8]) -> Option<String> {
    let start = chunk.windows(4).rposition(|w| w == b"\x1b]7;")? + 4;
    let rest = &chunk[start..];
    let end = rest.iter().position(|&b| b == 0x07 || b == 0x1b)?;
    let uri = std::str::from_utf8(&rest[..end]).ok()?.strip_prefix("file://")?;
    let path = percent_decode(&uri[uri.find('/')?..])?; // drop the host
    // file:///C:/Users → C:/Users on Windows; Git Bash's /c/Users and WSL's /mnt/c/Users too.
    let path = match path.as_bytes() {
        [b'/', d, b':', ..] if d.is_ascii_alphabetic() => path[1..].to_string(),
        // A Unix path on no drive (Git Bash's `/`, WSL's home) isn't one here: Windows would take it
        // on the current drive.
        _ if cfg!(windows) => drive_path(&path)?,
        _ => path,
    };
    let unc = path.starts_with("//") || path.starts_with("\\\\");
    (!path.is_empty() && !unc).then_some(path)
}

/// A Unix-style path to a Windows drive as Windows writes it: `/c/Users` (Git Bash's) or
/// `/mnt/c/Users` (WSL's) → `C:/Users`.
fn drive_path(p: &str) -> Option<String> {
    let rest = p.strip_prefix("/mnt/").unwrap_or(p.strip_prefix('/')?);
    let mut chars = rest.chars();
    let d = chars.next().filter(char::is_ascii_alphabetic)?;
    let after = chars.as_str();
    (after.is_empty() || after.starts_with('/')).then(|| format!("{}:{}", d.to_ascii_uppercase(), if after.is_empty() { "/" } else { after }))
}

/// `%20` → space, etc. None on a malformed escape or invalid UTF-8.
pub(crate) fn percent_decode(s: &str) -> Option<String> {
    let mut bytes = Vec::new();
    let mut it = s.bytes();
    while let Some(b) = it.next() {
        if b != b'%' {
            bytes.push(b);
            continue;
        }
        let hex = [it.next()?, it.next()?];
        bytes.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
    }
    String::from_utf8(bytes).ok()
}

/// PowerShell's default prompt, `PS C:\path> `, possibly after a prefix like `(base) `; cmd's,
/// `C:\path>`.
fn prompt_cwd(line: &str) -> Option<String> {
    let i = line.rfind("PS ").map_or(0, |i| i + 3);
    let rest = &line[i..];
    let b = rest.as_bytes();
    if b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' || b[2] != b'\\' {
        return None;
    }
    Some(rest[..rest.find('>')?].to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_paths_to_a_drive() {
        assert_eq!(drive_path("/c/Users/me").as_deref(), Some("C:/Users/me"), "Git Bash's");
        assert_eq!(drive_path("/mnt/d").as_deref(), Some("D:/"), "WSL's");
        assert_eq!(drive_path("/home/me"), None, "not a drive");
        assert_eq!(drive_path("/usr/bin"), None);
        // Bash's `/` on Windows is no folder there (not the current drive's root).
        assert_eq!(osc7_path(b"\x1b]7;file://localhost/\x07").is_none(), cfg!(windows));
    }

    #[test]
    fn cwd_detection() {
        let repo = if cfg!(windows) { "C:/my repo" } else { "/c/my repo" };
        assert_eq!(osc7_path(b"x\x1b]7;file://localhost/c/my%20repo\x07y").as_deref(), Some(repo));
        assert_eq!(osc7_path(b"\x1b]7;file:///C:/Users/me\x1b\\").as_deref(), Some("C:/Users/me"));
        assert_eq!(osc7_path(b"no osc here"), None);
        assert_eq!(osc7_path(b"\x1b]7;file:////server/share\x07"), None, "a network path");
        assert_eq!(osc7_path(b"\x1b]7;/tmp\x07"), None, "not a file:// URI");
        let here = std::env::temp_dir().to_string_lossy().replace('\\', "/");
        let here = if here.starts_with('/') { here } else { format!("/{here}") };
        assert!(osc7_cwd(format!("\x1b]7;file://{here}\x07").as_bytes()).is_some(), "a folder that exists");
        assert_eq!(osc7_cwd(b"\x1b]7;file:///no/such/folder/kaptn\x07"), None, "one that doesn't");
        assert_eq!(plain("a\x1b[201~\rb\r\nc\td\u{9b}"), "a[201~b\nc\td", "no escapes, no stray CR");
        assert_eq!(prompt_cwd(r"(base) PS C:\Users\me\kaptn> git status").as_deref(), Some(r"C:\Users\me\kaptn"));
        assert_eq!(prompt_cwd(r"PS D:\> ").as_deref(), Some(r"D:\"));
        assert_eq!(prompt_cwd("echo PS hello"), None);
        assert_eq!(prompt_cwd(r"C:\Users\me>dir").as_deref(), Some(r"C:\Users\me"), "cmd's");
        assert_eq!(prompt_cwd("Microsoft Windows [Version 10.0]"), None);
        assert_eq!(percent_decode("a%20b%2Fc").as_deref(), Some("a b/c"));
        assert_eq!(percent_decode("bad%2"), None);
    }

    #[test]
    fn terminal_reports_are_not_typing() {
        assert!(is_terminal_report(b"\x1b[I") && is_terminal_report(b"\x1b[O"), "focus in/out");
        assert!(is_terminal_report(b"\x1b[<0;10;5M"), "mouse");
        assert!(!is_terminal_report(b"continue\r") && !is_terminal_report(b"\x1b[A"), "text and arrow keys are typing");
        assert!([&b"\x1b"[..], b"\x03"].iter().all(|b| answer(b) == Some(PaneState::Idle)), "Escape, Ctrl+C: interrupted");
        assert!(shows_mark("▸▸ auto mode on · 2 shells", "· # shell") && shows_mark("· 1 shell", "· # shell"), "a number where # is");
        assert!(!shows_mark("· shell", "· # shell") && !shows_mark("a shell", "· # shell") && shows_mark("1 shell still running", "still running"));
        assert!([&b"\r"[..], b"2", b"2\r", b"\x1b[B\r"].iter().all(|b| answer(b) == Some(PaneState::Working)), "Enter, an option, keys that came together");
        assert!(answer(b"\x1b[B").is_none() && answer(b"x").is_none() && answer(b"\x1b[200~2\x1b[201~").is_none() && answer(b"").is_none(), "moving between options, typing, a paste");
    }
}
