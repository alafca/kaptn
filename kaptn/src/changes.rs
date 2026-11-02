//! What a pane's agent (or shell), or a flow, changed: for its Changes and Files panes (the
//! window's), told against where it started (its worktree's branch point, or the folder as it was
//! when the agent or the flow's first run started there), or a pane's against a commit the user
//! picked. And whether its folder is busy: something working there, when the user may only
//! comment, not edit or undo.
use crate::engine::St;
use crate::protocol::{Commit, Msg, Of, PaneState};
use crate::worktrees::{self, Tree};
use std::path::{Path, PathBuf};

/// What a pane's or a run's changes are told against.
pub struct Base {
    /// The folder they're in.
    pub dir: PathBuf,
    /// Its own worktree, if it has one: against where it branched off.
    pub tree: Option<Tree>,
    /// Else where it started (`worktrees::start_snapshot`), if kaptn kept that; or the commit the
    /// user picked (`since`), whatever the worktree.
    pub start: Option<String>,
    /// Whether `start` is the commit picked (`Of::Pane`'s `since`): nothing is undone to it.
    pub since: bool,
}

/// The base of what `of` names: a pane (an agent's), or a flow run in its folder.
pub fn base(st: &St, of: &Of) -> anyhow::Result<Base> {
    match of {
        Of::Pane { pane, since } => {
            let p = st.pane(*pane).ok_or_else(|| anyhow::anyhow!("no pane {pane}"))?;
            Ok(match (&p.tree, since) {
                (tree, Some(since)) => Base { dir: folder(&p), tree: tree.clone(), start: Some(hash(since)?.into()), since: true },
                (Some(t), None) => Base { dir: t.path.clone(), tree: Some(t.clone()), start: None, since: false },
                (None, None) => Base { dir: folder(&p), tree: None, start: p.start.clone(), since: false },
            })
        }
        Of::Run { run, cwd } => {
            let dir = crate::flowfile::folder(cwd);
            crate::runner::followed(&dir, run)?; // a run there is, not another folder's diff
            Ok(Base { start: crate::runner::run_start(run, &dir), dir, tree: None, since: false })
        }
    }
}

/// Where pane `p` works: its worktree, else its folder.
fn folder(p: &crate::pane::Pane) -> PathBuf {
    p.tree.as_ref().map_or_else(|| PathBuf::from(&*p.cwd.lock().unwrap()), |t| t.path.clone())
}

/// `since`, if it's a commit's hash (SHA-1 or SHA-256, abbreviated or not): what the window
/// offers, and nothing git would read as an option or another name.
fn hash(since: &str) -> anyhow::Result<&str> {
    anyhow::ensure!((4..=64).contains(&since.len()) && since.bytes().all(|b| b.is_ascii_hexdigit()), "not a commit: {since}");
    Ok(since)
}

/// `Req::Commits`: the last commits where `of` works (none outside git), newest first.
pub fn commits(st: &St, of: &Of) -> anyhow::Result<Msg> {
    let dir = base(st, of)?.dir;
    // No commit yet (a new repository), or not one: none to offer.
    let log = worktrees::run(worktrees::git(&dir).args(["log", "-30", "--format=%H%x1f%s%x1f%cr"])).unwrap_or_default();
    let commits = log.lines().filter_map(commit_line).collect();
    Ok(Msg::Commits { commits })
}

/// One line of `git log --format=%H%x1f%s%x1f%cr`.
fn commit_line(line: &str) -> Option<Commit> {
    let mut f = line.splitn(3, '\x1f');
    Some(Commit { hash: f.next()?.into(), subject: f.next()?.into(), when: f.next()?.into() })
}

/// The commit `b`'s changes are told against: the one picked, its worktree's branch point, where it
/// started, or (from before kaptn kept that) HEAD.
pub fn base_commit(b: &Base) -> anyhow::Result<String> {
    match (&b.tree, &b.start) {
        (_, Some(start)) if b.since => Ok(start.clone()),
        (Some(t), _) => Ok(worktrees::branch_point(&t.path, t)?.0),
        (None, Some(start)) => Ok(start.clone()),
        (None, None) => worktrees::run(worktrees::git(&b.dir).args(["rev-parse", "--verify", "HEAD"])),
    }
}

/// `Req::Changes`: the diff of what `of` changed, what it's against, its folder, whether that's busy,
/// and whether it's a git repository at all (outside one there's no diff, nor undo).
pub fn changes(st: &St, of: &Of) -> anyhow::Result<Msg> {
    let b = base(st, of)?;
    let locked = busy_in(st, &b.dir);
    let dir = b.dir.to_string_lossy().into_owned();
    if !worktrees::is_repo(&b.dir) {
        return Ok(Msg::Changes { text: String::new(), against: String::new(), dir, locked, git: false });
    }
    let (text, against) = match (&b.tree, &b.start) {
        // A commit picked, gone (another repository's, after a cd; rewritten): said, as a start gone.
        (tree, Some(start)) if b.since => match worktrees::commit_of(&b.dir, start) {
            Some(_) => (worktrees::diff_since(&b.dir, start, tree.as_ref())?, format!("since commit {}", &start[..start.len().min(7)])),
            None => (String::new(), format!("commit {start} isn't in this folder's repository: pick another")),
        },
        (Some(t), _) => worktrees::changes(&t.path, Some(t))?,
        // Where it started gone (git cleaned it up): said in place of the diff, the rest still told.
        // ponytail: a shell-like cwd move (OSC 7) to another repository keeps the first one's start.
        (None, Some(start)) => worktrees::changes_since(&b.dir, start).map_or_else(|e| (String::new(), e.to_string()), |t| (t, "since it started".into())),
        // A pane or a run from before kaptn kept where it started: what isn't committed.
        (None, None) => worktrees::changes(&b.dir, None)?,
    };
    Ok(Msg::Changes { text, against, dir, locked, git: true })
}

/// Whether something works in folder `dir`: an agent pane working in it, inside it, or in a folder
/// it's in (that agent could write there too), but the home folder (where an agent with no folder
/// of its own starts: not every project under it); or a flow run working there (its nodes'
/// worktrees are inside its folder). Then nothing there is edited or undone but by it.
/// Paths compared as they really are: one folder can be named two ways (a short `RUNNER~1` and
/// its long name, as git gives it; a link), and a lock missed is a write over an agent's work.
pub fn busy_in(st: &St, dir: &Path) -> bool {
    let dir = &real(dir);
    let home = real(&dirs::home_dir().unwrap_or_default());
    let near = |d: &Path| crate::sessions::within(d, dir) || (crate::sessions::within(dir, d) && !crate::sessions::same_dir(d, &home));
    let agents = st.all_panes().into_iter().any(|p| {
        p.agent.is_some() && p.state() == PaneState::Working && near(&real(&folder(&p)))
    });
    let near = |d: &Path| crate::sessions::within(d, dir) || crate::sessions::within(dir, d);
    agents || st.runs.lock().unwrap().values().any(|r| crate::runner::working(r) && near(&real(&r.cwd)))
}

/// `p` canonical (links and short names resolved), or as given if it isn't there.
fn real(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_commit_line_and_what_since_takes() {
        let c = commit_line("abc123\u{1f}Fix: a|b\u{1f}2 hours ago").unwrap();
        assert_eq!((c.hash.as_str(), c.subject.as_str(), c.when.as_str()), ("abc123", "Fix: a|b", "2 hours ago"));
        assert!(commit_line("no separators").is_none());
        // Only a hash: nothing git would read as an option, nor a name for another commit.
        for bad in ["--output=x", "HEAD", "main", "abc", ""] {
            assert!(hash(bad).is_err(), "{bad}");
        }
        assert!(hash(&"a".repeat(64)).is_ok(), "a SHA-256 repository's");
    }
}
