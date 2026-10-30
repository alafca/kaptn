//! What a pane's agent, or a flow, changed: for its Changes and Files panes (the window's), told
//! against where it started (its worktree's branch point, or the folder as it was when the agent or
//! the flow's first run started there). And whether its folder is busy: something working there,
//! when the user may only comment, not edit or undo.
use crate::engine::St;
use crate::protocol::{Msg, Of, PaneState};
use crate::worktrees::{self, Tree};
use std::path::{Path, PathBuf};

/// What a pane's or a run's changes are told against.
pub struct Base {
    /// The folder they're in.
    pub dir: PathBuf,
    /// Its own worktree, if it has one: against where it branched off.
    pub tree: Option<Tree>,
    /// Else where it started (`worktrees::start_snapshot`), if kaptn kept that.
    pub start: Option<String>,
}

/// The base of what `of` names: a pane (an agent's), or a flow run in its folder.
pub fn base(st: &St, of: &Of) -> anyhow::Result<Base> {
    match of {
        Of::Pane { pane } => {
            let p = st.pane(*pane).ok_or_else(|| anyhow::anyhow!("no pane {pane}"))?;
            Ok(match &p.tree {
                Some(t) => Base { dir: t.path.clone(), tree: Some(t.clone()), start: None },
                None => Base { dir: PathBuf::from(&*p.cwd.lock().unwrap()), tree: None, start: p.start.clone() },
            })
        }
        Of::Run { run, cwd } => {
            let dir = crate::flowfile::folder(cwd);
            Ok(Base { start: crate::runner::run_start(run, &dir), dir, tree: None })
        }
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
        (Some(t), _) => worktrees::changes(&t.path, Some(t))?,
        (None, Some(start)) => (worktrees::changes_since(&b.dir, start)?, "since it started".into()),
        // A pane from before kaptn kept where its agent started.
        (None, None) => worktrees::changes(&b.dir, None)?,
    };
    Ok(Msg::Changes { text, against, dir, locked, git: true })
}

/// Whether something works in folder `dir` (or in one it's inside, or inside it): an agent pane
/// working there, or a flow run going there. Then nothing there is edited or undone but by it.
pub fn busy_in(st: &St, dir: &Path) -> bool {
    let near = |d: &Path| crate::sessions::within(d, dir) || crate::sessions::within(dir, d);
    let agents = st.all_panes().into_iter().any(|p| {
        let folder = p.tree.as_ref().map_or_else(|| PathBuf::from(&*p.cwd.lock().unwrap()), |t| t.path.clone());
        p.agent.is_some() && p.state() == PaneState::Working && near(&folder)
    });
    agents || st.runs.lock().unwrap().values().any(|r| r.run.ended.is_none() && near(&r.cwd))
}
