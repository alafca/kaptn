//! Worktree tasks whose pull request is done. Merged, with nothing that isn't on origin: archived by
//! kaptn itself (`sweep`): its pane closed, its folder and branch removed, and a record kept in
//! `<state>/archived.json` to restore it from. Closed without merging, or merged with work that isn't
//! pushed: the user decides (`finished`, Home's Needs you). Restoring makes the worktree again from
//! its pushed branch and opens its agent on its conversation, in its workspace.
use crate::engine::{Caller, St};
use crate::protocol::{Msg, PaneState, SpawnReq, Target};
use crate::worktrees::Tree;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// A worktree archived: what it was, and what restoring it needs.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Archived {
    #[serde(flatten)]
    pub tree: Tree,
    /// Its branch's last commit: what it's restored at if origin no longer has the branch.
    pub commit: String,
    /// Where its pane was, in the worktree.
    pub cwd: String,
    /// Its pull request's address ("": none), and whether it was merged.
    pub pr: String,
    pub merged: bool,
    pub workspace: Option<String>,
    pub workspace_name: Option<String>,
    /// Its agent (none: a shell, or not known), the account, and the conversation.
    pub agent: Option<String>,
    pub account: Option<String>,
    pub session: Option<String>,
    pub title: String,
    /// When (unix ms); also its id.
    pub at: i64,
}

/// A worktree whose pull request is merged or closed, and what removing it would lose.
#[derive(Serialize, Debug)]
pub struct Finished {
    #[serde(flatten)]
    pub tree: Tree,
    /// Its pane, if it's open.
    pub pane: Option<u32>,
    pub pr: String,
    pub merged: bool,
    /// Its commits not on origin, and its files not committed.
    pub unpushed: u32,
    pub changed: u32,
}

/// kaptn archives it without asking only when it was merged and nothing would be lost.
fn by_itself(f: &Finished) -> bool {
    f.merged && f.unpushed == 0 && f.changed == 0
}

// ponytail: the newest 200 archived, and 200 pull requests kept; older ones drop off.
const KEEP: usize = 200;
/// One writer at a time for both files.
static ONE: Mutex<()> = Mutex::new(());

fn file() -> PathBuf {
    crate::state_dir().join("archived.json")
}

/// The worktrees archived, newest first.
pub fn list() -> Vec<Archived> {
    crate::files::read_json(&file()).unwrap_or_default()
}

/// Adds `a` to the list in `path`, first; its time is its id, so never one already taken.
fn record(path: &Path, mut a: Archived) -> Archived {
    let _one = ONE.lock().unwrap();
    let mut all: Vec<Archived> = crate::files::read_json(path).unwrap_or_default();
    a.at = a.at.max(all.iter().map(|x| x.at + 1).max().unwrap_or(0));
    all.insert(0, a.clone());
    all.truncate(KEEP);
    crate::files::write_json(path, &all, "the archived worktrees");
    a
}

/// Takes archived worktree `at` off the list in `path`.
fn take(path: &Path, at: i64) -> anyhow::Result<Archived> {
    let _one = ONE.lock().unwrap();
    let mut all: Vec<Archived> = crate::files::read_json(path).unwrap_or_default();
    let i = all.iter().position(|a| a.at == at).ok_or_else(|| anyhow::anyhow!("no archived worktree {at}"))?;
    let a = all.remove(i);
    crate::files::write_json(path, &all, "the archived worktrees");
    Ok(a)
}

pub fn forget(at: i64) -> anyhow::Result<Archived> {
    take(&file(), at)
}

/// The pull requests whose worktrees the user keeps: kaptn doesn't ask about them, or archive them.
fn kept_file() -> PathBuf {
    crate::state_dir().join("prs-kept.json")
}

pub fn keep(pr: &str) {
    let _one = ONE.lock().unwrap();
    let mut all: Vec<String> = crate::files::read_json(&kept_file()).unwrap_or_default();
    all.retain(|p| p != pr);
    all.insert(0, pr.into());
    all.truncate(KEEP);
    crate::files::write_json(&kept_file(), &all, "the worktrees kept");
}

/// The worktrees, open panes' and left behind, whose pull request is merged or closed, but those the
/// user keeps. gh is asked as `ship::status` allows.
pub fn finished(st: &St) -> Vec<Finished> {
    let kept: Vec<String> = crate::files::read_json(&kept_file()).unwrap_or_default();
    let mut trees: Vec<(Tree, Option<u32>)> = st.all_panes().iter().filter_map(|p| Some((p.tree.clone()?, Some(p.id)))).collect();
    trees.extend(crate::engine::left(st).into_iter().map(|t| (t, None)));
    let one = |(tree, pane): (Tree, Option<u32>)| {
        let s = crate::ship::status(&tree);
        let (merged, done) = (s.pr_state == Some("merged"), s.pr_done());
        let pr = s.pr.filter(|pr| done && !kept.contains(pr))?;
        let (unpushed, changed) = crate::worktrees::unpushed(&tree);
        Some(Finished { tree, pane, pr, merged, unpushed, changed })
    };
    trees.into_iter().filter_map(one).collect()
}

/// Archives what's finished and loses nothing by it (not a pane at work, or asking the user); the
/// windows hear of each.
pub fn sweep(st: &St) {
    let daemon = Caller { conn: 0, pane: None };
    let busy = |f: &Finished| f.pane.and_then(|id| st.pane(id)).is_some_and(|p| matches!(p.state(), PaneState::Working | PaneState::Needs));
    for f in finished(st).into_iter().filter(|f| by_itself(f) && !busy(f)) {
        let of = f.pane.map_or_else(|| Target::Path(f.tree.path.clone()), Target::Pane);
        match archive(st, daemon, &of) {
            Ok(a) => st.emit(0, &Msg::Archived(Box::new(a))),
            Err(e) => eprintln!("archiving {}: {e}", f.tree.branch),
        }
    }
}

/// `sweep`, every minute.
pub fn watch(st: Arc<St>) {
    loop {
        std::thread::sleep(std::time::Duration::from_secs(60));
        sweep(&st);
    }
}

/// Archives the worktree `of` names, whatever it holds: its pane closed, its folder and branch
/// removed, and a record kept to restore it from.
pub fn archive(st: &St, by: Caller, of: &Target) -> anyhow::Result<Archived> {
    let t = crate::engine::tree_for(st, by, of)?;
    let pane = match of {
        Target::Pane(id) => st.pane(*id),
        Target::Path(_) => None,
    };
    let s = crate::ship::status(&t);
    let commit = crate::worktrees::run(crate::worktrees::git(&t.repo).args(["rev-parse", "--verify", "-q", &format!("refs/heads/{}", t.branch)])).unwrap_or_default();
    let (workspace, workspace_name) = crate::layout::workspace_of(st, pane.as_ref().map(|p| p.id), &t.repo).unzip();
    // Its conversation: its pane's, or (left behind) the newest one in its folder.
    let talks = crate::engine::conversations(st);
    let (agent, account, session, cwd) = match &pane {
        Some(p) => (p.agent.as_ref().map(|a| a.0.clone()), p.account.clone(), p.session(), p.cwd.lock().unwrap().clone()),
        None => match talks.iter().find(|c| crate::sessions::within(Path::new(&c.found.cwd), &t.path)) {
            Some(c) => (Some(c.agent.clone()), Some(c.account.clone()), Some(c.found.id.clone()), c.found.cwd.clone()),
            None => (None, None, None, t.path.to_string_lossy().into()),
        },
    };
    let title = session.as_ref().and_then(|s| talks.iter().find(|c| c.found.id == *s)).map(|c| c.found.title.clone());
    let title = title.or_else(|| pane.as_ref().map(|p| p.title.clone())).unwrap_or_else(|| t.branch.clone());
    let a = Archived { tree: t, commit, cwd, pr: s.pr.unwrap_or_default(), merged: s.pr_state == Some("merged"), workspace, workspace_name, agent, account, session, title, at: crate::resume::now() * 1000 };
    crate::engine::end_tree(st, by, of, false)?;
    Ok(record(&file(), a))
}

/// Restores archived worktree `at`: made again from its branch, and a pane on it with its agent,
/// account and conversation (a new one if that's gone), started for connection `from` (a window
/// places it; the daemon, for 0). Off the list once it's back.
pub fn restore(st: &Arc<St>, at: i64, from: u64) -> anyhow::Result<Msg> {
    let a = list().into_iter().find(|a| a.at == at).ok_or_else(|| anyhow::anyhow!("no archived worktree {at}"))?;
    crate::worktrees::restore(&a.tree, &a.commit)?;
    let cwd = if crate::sessions::within(Path::new(&a.cwd), &a.tree.path) { a.cwd.clone() } else { a.tree.path.to_string_lossy().into() };
    let account = a.account.clone().filter(|x| st.accounts.get(x).is_some());
    let req = |session: Option<String>| SpawnReq { agent: a.agent.clone(), account: account.clone(), cwd: Some(cwd.clone()), cols: crate::protocol::default_cols(), rows: crate::protocol::default_rows(), session, fresh: true, tree: Some(Box::new(a.tree.clone())), ..Default::default() };
    let mut m = crate::engine::spawn_pane(st, req(a.session.clone()), from);
    if matches!(m, Msg::Error { .. }) && a.session.is_some() {
        m = crate::engine::spawn_pane(st, req(None), from);
    }
    if let Msg::Error { error } = m {
        crate::worktrees::discard(&a.tree);
        anyhow::bail!("{error}");
    }
    forget(at)?;
    Ok(m)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn done(merged: bool, unpushed: u32, changed: u32) -> Finished {
        Finished { tree: Tree { repo: "r".into(), path: "p".into(), branch: "kaptn/claude-3".into(), base: "main".into() }, pane: None, pr: "https://github.com/o/r/pull/71".into(), merged, unpushed, changed }
    }

    #[test]
    fn archived_by_itself_only_when_merged_and_nothing_is_lost() {
        assert!(by_itself(&done(true, 0, 0)), "merged, all on origin");
        assert!(!by_itself(&done(true, 2, 0)), "merged, 2 commits not pushed: asked");
        assert!(!by_itself(&done(true, 0, 1)), "merged, a file not committed: asked");
        assert!(!by_itself(&done(false, 0, 0)), "closed without merging: asked");
    }

    #[test]
    fn the_list_round_trips_newest_first_ids_apart() {
        let dir = std::env::temp_dir().join(format!("kaptn-archive-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let at = |a: &[Archived]| a.iter().map(|a| a.at).collect::<Vec<_>>();
        let f = done(true, 0, 0);
        let a = Archived { tree: f.tree, commit: "abc".into(), cwd: "p".into(), pr: f.pr, merged: true, workspace: Some("w1".into()), workspace_name: Some("api".into()), agent: Some("claude".into()), account: Some("a1".into()), session: Some("s1".into()), title: "Fix it".into(), at: 5 };
        let path = dir.join("archived.json");
        for _ in 0..3 {
            record(&path, a.clone());
        }
        let list = || crate::files::read_json::<Vec<Archived>>(&path).unwrap();
        assert_eq!(at(&list()), [7, 6, 5], "newest first, each its own id");
        assert_eq!(list()[2], a, "read back as written");
        assert_eq!(take(&path, 6).unwrap().at, 6);
        assert_eq!(at(&list()), [7, 5], "taken off the list");
        assert!(take(&path, 6).is_err(), "not there now");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
