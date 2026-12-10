//! The open panes, kept in `<state>/panes.json`, so a daemon that stops (a restart, a reboot, a
//! crash) brings them back when it starts: agents resume their own conversation, shells reopen in
//! their folder, each with its old id so it lands back in its place in the layout. A pane the user
//! closes leaves the file at once; one whose program ends on its own leaves it a few seconds later
//! (a reboot ends programs before the daemon: `EXIT_GRACE`), and never while the session is ending
//! (`lifecycle::ending`). Sign-in panes are never in it.
use crate::engine::{spawn_pane, St};
use crate::protocol::{Msg, SpawnReq};
use crate::wake::Parent;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Saved {
    pub id: u32,
    /// None: a shell.
    pub agent: Option<String>,
    pub account: Option<String>,
    /// Where it was: a shell's folder follows `cd`.
    pub cwd: String,
    /// The agent's conversation, once kaptn has learned it (see `Pane::set_session`).
    pub session: Option<String>,
    pub cols: u16,
    pub rows: u16,
    /// The pane whose agent started it: a helper comes back a helper.
    #[serde(default)]
    pub parent: Option<u32>,
    /// Or the Captain thread that did: it still hears of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<u64>,
    /// A flow node's model, effort and read-only access.
    #[serde(default, skip_serializing_if = "crate::protocol::AgentOpts::is_default")]
    pub opts: crate::protocol::AgentOpts,
    /// Its own worktree, if it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<crate::worktrees::Tree>,
    /// Its agent's folder as it was when it started there, not in a worktree of its own
    /// (`Pane::start`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
    /// A terminal the user picked, when it isn't the default shell (`Pane::cmd`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cmd: Option<Vec<String>>,
}

fn path() -> PathBuf {
    crate::state_dir().join("panes.json")
}

/// The saved panes. A conversation id that isn't one (`sessions::valid_id`) is dropped: the pane
/// comes back as a new conversation.
pub fn load(path: &Path) -> Vec<Saved> {
    let mut panes: Vec<Saved> = crate::files::read_state(path).unwrap_or_else(|e| {
        eprintln!("{e}");
        None
    }).unwrap_or_default();
    for p in &mut panes {
        p.session = p.session.take().filter(|s| crate::sessions::valid_id(s));
    }
    panes
}

/// Written whole (`write_atomic`), so a daemon killed mid-write leaves the old list.
pub fn store(path: &Path, panes: &[Saved]) {
    if let Err(e) = crate::files::write_atomic(path, &serde_json::to_vec_pretty(panes).unwrap()) {
        eprintln!("saving the open panes: {e}");
    }
}

/// Has the open panes written: after a pane starts or ends, a shell moves, or an agent's
/// conversation is learned. Returns at once: the saver thread writes, so callers (pane events, async
/// handlers) never wait on the disk. Requests made while one is pending fold into it.
pub fn save(st: &St) {
    let _ = st.save.try_send(());
}

/// The saver thread: writes the panes as they are when it gets to it.
pub fn saver(st: Arc<St>, asks: std::sync::mpsc::Receiver<()>) {
    while asks.recv().is_ok() {
        write(&st);
    }
}

/// Writes `panes.json` now: the running panes, and the held ones. Blocks: only from threads of our
/// own (the saver, a pane's exit) and from startup.
fn write(st: &St) {
    let _one = st.writing.lock().unwrap();
    let mut panes: BTreeMap<u32, Saved> = st.held.lock().unwrap().clone().into_iter().collect();
    panes.extend(st.all_panes().iter().filter(|p| !p.login).map(|p| (p.id, p.saved())));
    store(&path(), &panes.into_values().collect::<Vec<_>>());
}

/// How long a pane that ended on its own stays in `panes.json`. A reboot or a logoff kills the
/// panes' programs before it gets to the daemon; then they're still in the file when it starts again.
// ponytail: a fixed grace period, for where kaptn hears no session end (Windows does: lifecycle.rs).
const EXIT_GRACE: Duration = Duration::from_secs(10);

/// A pane ended: the user closed it (it leaves `panes.json` now), or it ended on its own (after
/// `EXIT_GRACE`, unless the daemon is gone by then).
pub fn ended(st: &Arc<St>, id: u32) {
    let Some(p) = st.panes.lock().unwrap().remove(&id) else { return };
    if p.login {
        return;
    }
    crate::layout::drop_pane(st, id, p.was_killed());
    if p.was_killed() {
        unpin(st, &p);
    } else {
        st.held.lock().unwrap().insert(id, p.saved());
        let st = st.clone();
        std::thread::spawn(move || {
            std::thread::sleep(EXIT_GRACE);
            // The session is ending: it was killed with it, and comes back with the others.
            if crate::lifecycle::ending() {
                return;
            }
            st.held.lock().unwrap().remove(&id);
            save(&st);
            crate::layout::persist(&st);
            unpin(&st, &p);
        });
    }
    // Written before anyone hears of the exit: a pane closed stays closed.
    write(st);
}

/// Pane `p` is gone for good: where it started may go (`git gc`), unless another pane open or held
/// is told against it (one started again in its place).
// ponytail: in the folder it's in now; one that cd'd into another repository leaves its pin behind
// (disk only). Keep the start's repository beside it if that bites.
fn unpin(st: &St, p: &crate::pane::Pane) {
    let Some(start) = &p.start else { return };
    let open = st.panes.lock().unwrap().values().any(|q| q.start.as_ref() == Some(start));
    if !open && !st.held.lock().unwrap().values().any(|h| h.start.as_ref() == Some(start)) {
        crate::worktrees::unpin_start(Path::new(&*p.cwd.lock().unwrap()), start);
    }
}

/// Brings back the panes that were open when the last daemon stopped, with their old ids (the layout
/// refers to them). They're all held while this runs, so `panes.json` stays whole however far it
/// gets. One that can't start now stays held, for the next start; one that never can (its account or
/// folder is gone) is dropped.
pub fn restore(st: &Arc<St>) {
    let panes = load(&path());
    if let Some(max) = panes.iter().map(|p| p.id).chain(crate::layout::max_view(st)).max() {
        st.next_id.store(max + 1, Ordering::Relaxed);
    }
    *st.held.lock().unwrap() = panes.iter().map(|p| (p.id, p.clone())).collect();
    for p in panes {
        let id = p.id;
        if let Some(why) = never_back(st, &p) {
            eprintln!("not bringing back pane {id}: {why}");
            st.held.lock().unwrap().remove(&id);
            if let Some(start) = &p.start {
                crate::worktrees::unpin_start(Path::new(&p.cwd), start);
            }
            continue;
        }
        let req = SpawnReq { agent: p.agent, account: p.account, cwd: Some(p.cwd), cols: p.cols, rows: p.rows, id: Some(id), session: p.session, parent: p.parent.map(Parent::Pane).or(p.thread.map(Parent::Thread)), opts: p.opts, tree: p.tree.map(Box::new), start: p.start, cmd: p.cmd, ..Default::default() };
        match spawn_pane(st, req, 0) {
            Msg::Error { error } => eprintln!("bringing back pane {id} next time: {error}"),
            _ => drop(st.held.lock().unwrap().remove(&id)),
        }
    }
    write(st);
}

/// Why a saved pane can never come back, if so.
fn never_back(st: &St, p: &Saved) -> Option<String> {
    if let Some(a) = p.account.as_deref().filter(|a| st.accounts.get(a).is_none()) {
        return Some(format!("account {a} is gone"));
    }
    (!Path::new(&p.cwd).is_dir()).then(|| format!("{} is gone", p.cwd))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let path = std::env::temp_dir().join(format!("kaptn-saved-{}.json", std::process::id()));
        assert_eq!(load(&path), vec![], "no file yet: nothing to restore");
        let panes = vec![Saved { id: 3, agent: Some("claude".into()), account: Some("claude-work".into()), cwd: "/w".into(), session: Some("s1".into()), cols: 120, rows: 32, parent: None, thread: None, opts: Default::default(), tree: None, start: None, cmd: None }, Saved { id: 4, agent: None, account: None, cwd: "/w".into(), session: None, cols: 80, rows: 24, parent: None, thread: None, opts: Default::default(), tree: None, start: None, cmd: Some(vec!["cmd".into()]) }];
        store(&path, &panes);
        assert_eq!(load(&path), panes);
        std::fs::remove_file(&path).unwrap();
    }
}
