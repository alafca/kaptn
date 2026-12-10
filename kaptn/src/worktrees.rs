//! Worktrees for panes and for flow nodes.
//!
//! A pane started "in a worktree" works beside the repository, in `<repo>-<name>` on a branch of
//! its own (`kaptn/<name>`), from HEAD; closing it keeps it, merges it back (a real merge, its
//! commits kept), or deletes it (`for_pane`, `merge_back`, `discard`).
//!
//! Flow nodes that edit at the same time (runner.rs): each such node works in a
//! worktree of its own, made from a snapshot of the flow's folder as it is (uncommitted changes and
//! new files included); when it's done its work is applied to the folder as uncommitted changes, as
//! a single node's edits are. Only git plumbing: the user's index, branch and hooks are never
//! touched, and the commits kaptn makes live on its own branches (`kaptn/<run>/<node>`), removed
//! once merged.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub(crate) fn git(dir: &Path) -> Command {
    let mut c = as_user(dir);
    // kaptn's own commits: never the user's identity, never their signing.
    c.args(["-c", "user.name=kaptn", "-c", "user.email=kaptn@localhost", "-c", "commit.gpgsign=false"]);
    c
}

/// git in `dir` as the user runs it: their name on a commit, their hooks and signing.
pub(crate) fn as_user(dir: &Path) -> Command {
    let mut c = Command::new("git");
    c.current_dir(dir).stdin(Stdio::null());
    c
}

/// What git printed, or what it said went wrong. It never asks for a password (it would hang
/// unseen): one it needs fails instead.
pub(crate) fn run(c: &mut Command) -> anyhow::Result<String> {
    let out = c.env("GIT_TERMINAL_PROMPT", "0").output()?;
    anyhow::ensure!(out.status.success(), "git: {}", String::from_utf8_lossy(&out.stderr).trim());
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The folder is in a git repository (else parallel editing nodes take turns).
pub fn is_repo(dir: &Path) -> bool {
    run(git(dir).args(["rev-parse", "--is-inside-work-tree"])).is_ok_and(|s| s == "true")
}

/// The commit `rev` (a ref like `refs/heads/x`, or a commit) is in the repository at `dir`.
pub fn commit_of(dir: &Path, rev: &str) -> Option<String> {
    run(git(dir).args(["rev-parse", "--verify", "-q", &format!("{rev}^{{commit}}")])).ok()
}

/// The root of the repository `dir` is in: git names files from there, wherever in it `dir` is.
pub fn root(dir: &Path) -> anyhow::Result<PathBuf> {
    Ok(PathBuf::from(run(git(dir).args(["rev-parse", "--show-toplevel"]))?))
}

/// Where the folder `dir` is in its repository: "" at the root, else like "app/".
pub fn prefix(dir: &Path) -> anyhow::Result<String> {
    run(git(dir).args(["rev-parse", "--show-prefix"]))
}

/// A commit of the repository's files as they are now (what `git add -A` would take: new files too,
/// ignored ones not), on top of `parent` (default: HEAD), made with an index of its own: a copy of
/// the repository's, so git rehashes only the files that changed.
pub fn snapshot(dir: &Path, parent: Option<&str>, message: &str) -> anyhow::Result<String> {
    snapshot_except(dir, parent, message, &[])
}

/// The folder as it is when an agent (or a flow's first run) starts in it, uncommitted work
/// included: what its changes are told against, and what undoing them goes back to. None outside
/// a git repository. Pinned (`pin_start`), so `git gc` keeps it.
// ponytail: a run's pin stays when the run is dropped from the list (a ref per run, never pruned).
pub fn start_snapshot(dir: &Path) -> Option<String> {
    // Its own commit, even of the same files at the same second as another's: each is pinned and
    // let go of on its own (a pane's and a flow run's, say).
    let start = snapshot(dir, None, &format!("kaptn: where it started ({})", crate::lifecycle::secret())).ok()?;
    pin_start(dir, &start);
    Some(start)
}

/// The ref that keeps a start from `git gc` (a commit nothing points to goes after two weeks).
// ponytail: refs/kaptn/ shows in `git log --all` and is pushed by `push --mirror`; a hidden
// namespace (e.g. under the worktree's own git dir) if that bothers anyone.
fn start_ref(start: &str) -> String {
    format!("refs/kaptn/starts/{start}")
}

/// Keeps `start` from `git gc`: again for a pane brought back, as its pin may have gone meanwhile.
pub fn pin_start(dir: &Path, start: &str) {
    let _ = run(git(dir).args(["update-ref", &start_ref(start), start]));
}

/// Lets `git gc` have `start` again: no pane is told against it any more.
pub fn unpin_start(dir: &Path, start: &str) {
    let _ = run(git(dir).args(["update-ref", "-d", &start_ref(start)]));
}

/// `snapshot`, leaving out what `exclude` names (`:(top,exclude)…` pathspecs).
fn snapshot_except(dir: &Path, parent: Option<&str>, message: &str, exclude: &[String]) -> anyhow::Result<String> {
    let parent = match parent {
        Some(p) => Some(p.to_string()),
        None => run(git(dir).args(["rev-parse", "--verify", "-q", "HEAD"])).ok(),
    };
    with_files_now(dir, parent.as_deref(), exclude, |indexed| {
        let tree = run(indexed().args(["write-tree"]))?;
        let mut c = git(dir);
        c.args(["commit-tree", &tree, "-m", message]);
        if let Some(p) = &parent {
            c.args(["-p", p]);
        }
        run(&mut c)
    })
}

/// `f` with an index of `dir`'s own (a copy of the repository's, so git rehashes only the files
/// that changed; with none yet, `parent`'s files) holding every file there now: untracked ones too,
/// ignored ones not, nor what `exclude` names. `f` gets git with that index.
fn with_files_now<T>(dir: &Path, parent: Option<&str>, exclude: &[String], f: impl FnOnce(&dyn Fn() -> Command) -> anyhow::Result<T>) -> anyhow::Result<T> {
    let index = std::env::temp_dir().join(format!("kaptn-index-{}-{}", std::process::id(), crate::lifecycle::secret()));
    let indexed = || {
        let mut c = git(dir);
        c.env("GIT_INDEX_FILE", &index);
        c
    };
    let result = (|| {
        let real = run(git(dir).args(["rev-parse", "--path-format=absolute", "--git-path", "index"]))?;
        // No index yet (nothing ever added): it starts from the parent's files.
        if std::fs::copy(&real, &index).is_err()
            && let Some(p) = parent
        {
            run(indexed().args(["read-tree", p]))?;
        }
        run(indexed().args(["add", "-A"]).args(pathspecs(exclude)))?;
        f(&indexed)
    })();
    let _ = std::fs::remove_file(&index);
    result
}

/// A new worktree at `path`, at `commit`: on branch `branch`, or on none (the merge folder).
pub fn add(repo: &Path, path: &Path, commit: &str, branch: Option<&str>) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let on = match branch {
        Some(b) => vec!["-B", b],
        None => vec!["--detach"],
    };
    run(git(repo).args(["worktree", "add", "-q"]).args(on).arg(path).arg(commit)).map(drop)
}

/// Removes a worktree (and its folder); the branch stays.
pub fn remove(repo: &Path, path: &Path) {
    let _ = run(git(repo).args(["worktree", "remove", "--force"]).arg(path));
    let _ = std::fs::remove_dir_all(path);
    let _ = run(git(repo).args(["worktree", "prune"]));
}

pub fn delete_branch(repo: &Path, branch: &str) {
    let _ = run(git(repo).args(["branch", "-q", "-D", branch]));
}

/// Points `branch` at `commit`.
pub fn set_branch(repo: &Path, branch: &str, commit: &str) -> anyhow::Result<()> {
    run(git(repo).args(["update-ref", &format!("refs/heads/{branch}"), commit])).map(drop)
}

/// A merge of `theirs` into `ours`, both made from `base`: the merged tree, and the files left with
/// conflict markers in it, named from the repository's root (none: it merged cleanly). Git's own
/// merge, without a worktree.
pub fn merge(dir: &Path, base: &str, ours: &str, theirs: &str) -> anyhow::Result<(String, Vec<String>)> {
    let out = git(&root(dir)?).args(["merge-tree", "--write-tree", "--name-only", &format!("--merge-base={base}"), ours, theirs]).output()?;
    // 0: merged; 1: merged with conflicts (the tree holds them, marked); anything else failed.
    anyhow::ensure!(matches!(out.status.code(), Some(0 | 1)), "git merge-tree: {}", String::from_utf8_lossy(&out.stderr).trim());
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let tree = lines.next().unwrap_or_default().to_string();
    let files = if out.status.code() == Some(1) { lines.take_while(|l| !l.is_empty()).map(String::from).collect() } else { vec![] };
    Ok((tree, files))
}

/// Writes into the repository `dir` is in the files that differ from `from` to `to` (commits or
/// trees), as git would check them out there (its line endings and filters), and removes the ones
/// `to` doesn't have. The files are expected as `from` has them; nothing else is touched, the index
/// included.
pub fn materialize(dir: &Path, from: &str, to: &str) -> anyhow::Result<()> {
    let root = root(dir)?;
    let list = run(git(&root).args(["diff", "--name-status", "--no-renames", "-z", from, to]))?;
    let mut parts = list.split('\0').filter(|s| !s.is_empty());
    while let (Some(status), Some(path)) = (parts.next(), parts.next()) {
        let target = root.join(path);
        if status.starts_with('D') {
            let _ = std::fs::remove_file(&target);
            continue;
        }
        let blob = git(&root).args(["cat-file", "--filters", &format!("{to}:{path}")]).output()?;
        anyhow::ensure!(blob.status.success(), "git cat-file {path}: {}", String::from_utf8_lossy(&blob.stderr).trim());
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&target, &blob.stdout)?;
    }
    Ok(())
}

/// Files under `path` that still have conflict markers.
pub fn unresolved(path: &Path, files: &[String]) -> Vec<String> {
    files
        .iter()
        .filter(|f| std::fs::read_to_string(path.join(f)).is_ok_and(|t| t.lines().any(|l| l.starts_with("<<<<<<< ") || l.starts_with(">>>>>>> "))))
        .cloned()
        .collect()
}

/// A pane's own worktree: the repository it's of, its folder, its branch.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
pub struct Tree {
    pub repo: PathBuf,
    pub path: PathBuf,
    pub branch: String,
    /// The repository's branch when it was made: what it's reviewed against and merged into
    /// (empty: a detached HEAD then, or a pane from before this was kept).
    #[serde(default)]
    pub base: String,
    /// The issue it was started for (trackers.rs), if one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<crate::trackers::IssueRef>,
}

/// A new worktree for a pane, beside the repository `cwd` is in: `<repo>-<name>` on a new branch
/// `kaptn/<name>` from HEAD (or `<name>-2`, `-3`… when that's taken), with what git doesn't give it
/// copied in (`setup`). Also where in it to start: where `cwd` is in the repository.
pub fn for_pane(cwd: &Path, name: &str) -> anyhow::Result<(Tree, PathBuf)> {
    anyhow::ensure!(is_repo(cwd), "{} isn't in a git repository", cwd.display());
    let repo = root(cwd)?;
    let (Some(parent), Some(stem)) = (repo.parent(), repo.file_name()) else { anyhow::bail!("{} has no folder beside it", repo.display()) };
    let archived: Vec<(PathBuf, String)> = crate::archive::list().into_iter().map(|a| (a.tree.repo, a.tree.branch)).collect();
    let free = |(path, branch): &(PathBuf, String)| !path.exists() && !taken(&repo, branch, &archived);
    let (path, branch) = (1..)
        .map(|n| if n == 1 { name.to_string() } else { format!("{name}-{n}") })
        .map(|n| (parent.join(format!("{}-{n}", stem.to_string_lossy())), format!("kaptn/{n}")))
        .find(free)
        .expect("a free name");
    let base = run(git(&repo).args(["branch", "--show-current"]))?;
    add(&repo, &path, "HEAD", Some(&branch))?;
    set_up(&repo, &path);
    let at = prefix(cwd)?;
    let start = if at.is_empty() { path.clone() } else { path.join(at) };
    Ok((Tree { repo, path, branch, base, issue: None }, start))
}

/// A branch name a new worktree can't have: one the repository or origin has, or an archived
/// worktree's (`archived`: their repositories and branches). A pull request found by that name would
/// be taken as the new one's, and archive it.
fn taken(repo: &Path, branch: &str, archived: &[(PathBuf, String)]) -> bool {
    ["refs/heads", "refs/remotes/origin"].iter().any(|at| commit_of(repo, &format!("{at}/{branch}")).is_some()) || archived.iter().any(|(r, b)| b == branch && crate::sessions::same_dir(r, repo))
}

/// What git doesn't give a new worktree, copied in (`copied`).
fn set_up(repo: &Path, path: &Path) {
    for rel in copied(repo) {
        if let Err(e) = crate::sessions::copy_new(&repo.join(&rel), &path.join(&rel)) {
            eprintln!("setting up {}: copying {}: {e}", path.display(), rel.display());
        }
    }
}

/// An archived worktree (archive.rs) made again, at its old folder, set up as a new one is: at
/// `commit`, its branch's last, so what wasn't pushed comes back too; at its branch as origin has it
/// (fetched) when that has `commit` in it (more came on GitHub) or `commit` isn't there.
pub fn restore(t: &Tree, commit: &str) -> anyhow::Result<()> {
    anyhow::ensure!(!t.path.exists(), "{} is there already", t.path.display());
    anyhow::ensure!(commit_of(&t.repo, &format!("refs/heads/{}", t.branch)).is_none(), "the repository has a branch {} already", t.branch);
    let remote = format!("refs/remotes/origin/{}", t.branch);
    // A failed fetch (the branch deleted on GitHub) leaves the ref as it was, maybe stale: `commit` wins then.
    let _ = run(git(&t.repo).args(["fetch", "-q", "origin", &format!("+refs/heads/{}:{remote}", t.branch)]));
    let origin = commit_of(&t.repo, &remote);
    let mine = Some(commit).filter(|c| !c.is_empty() && commit_of(&t.repo, c).is_some());
    let from = match (mine, origin.as_deref()) {
        (Some(c), Some(o)) if run(git(&t.repo).args(["merge-base", "--is-ancestor", c, o])).is_err() => c,
        (Some(c), None) => c,
        (_, Some(o)) => o,
        (None, None) => anyhow::bail!("{} isn't on origin any more, nor in the repository", t.branch),
    };
    add(&t.repo, &t.path, from, Some(&t.branch))?;
    set_up(&t.repo, &t.path);
    Ok(())
}

/// What removing a pushed worktree would lose: its commits that aren't on origin's copy of its
/// branch, and its uncommitted files (but `exclude`, what setup copied in: `copies`). Can't tell: one
/// commit.
pub fn unpushed(t: &Tree, exclude: &[String]) -> (u32, u32) {
    let range = format!("refs/remotes/origin/{0}..refs/heads/{0}", t.branch);
    let commits = run(git(&t.repo).args(["rev-list", "--count", &range])).ok().and_then(|n| n.parse().ok()).unwrap_or(1);
    (commits, uncommitted(t, exclude))
}

/// `untracked_copies` of each repository `trees` are in, worked out once each.
pub fn copies<'a>(trees: impl IntoIterator<Item = &'a Tree>) -> HashMap<PathBuf, Vec<String>> {
    let mut out = HashMap::new();
    for t in trees {
        out.entry(t.repo.clone()).or_insert_with(|| untracked_copies(&t.repo));
    }
    out
}

/// The files it changed but didn't commit, but `exclude` (`untracked_copies`).
fn uncommitted(t: &Tree, exclude: &[String]) -> u32 {
    run(git(&t.path).args(["status", "--porcelain"]).args(pathspecs(exclude))).map_or(0, |s| s.lines().count() as u32)
}

/// What a pane's new worktree gets that git doesn't give it, named from the repository's root:
/// `.env*`, and what its `.kaptn/worktree.toml` names (`copy = ["config/local.json", "certs/*"]`; a
/// trailing `*`: every name in that folder starting so). Only what's there, and no links (one could
/// point out of the repository). What's there in the worktree already stays.
fn copied(repo: &Path) -> Vec<PathBuf> {
    #[derive(serde::Deserialize, Default)]
    struct Setup {
        #[serde(default)]
        copy: Vec<String>,
    }
    let more: Setup = std::fs::read_to_string(repo.join(".kaptn").join("worktree.toml")).ok().and_then(|t| toml::from_str(&t).map_err(|e| eprintln!("{}: {e}", repo.display())).ok()).unwrap_or_default();
    let names = std::iter::once(".env*".to_string()).chain(more.copy).filter(|p| inside(p)).flat_map(|pattern| match pattern.strip_suffix('*') {
        Some(start) => {
            let (dir, start) = start.rsplit_once('/').unwrap_or(("", start));
            let entries = std::fs::read_dir(repo.join(dir)).into_iter().flatten().flatten();
            entries.filter(|e| e.file_name().to_string_lossy().starts_with(start)).map(|e| Path::new(dir).join(e.file_name())).collect()
        }
        None => vec![PathBuf::from(&pattern)],
    });
    names.filter(|r| repo.join(r).symlink_metadata().is_ok_and(|m| !m.file_type().is_symlink())).collect()
}

/// What `copied` brings in that the repository neither tracks nor ignores (its `.env`, when it isn't
/// in .gitignore), as pathspecs that leave it out: never committed by a merge, nor shown in a
/// review. An ignored one git leaves out by itself (and refuses to be named in a pathspec).
fn untracked_copies(repo: &Path) -> Vec<String> {
    let names = copied(repo).into_iter().map(|p| p.to_string_lossy().replace('\\', "/"));
    let loose = |n: &String| run(git(repo).args(["ls-files", "--others", "--exclude-standard", "--", n])).is_ok_and(|s| !s.is_empty());
    names.filter(loose).map(|n| format!(":(top,exclude){n}")).collect()
}

/// `git add -A` of the whole repository but `exclude` (none: no pathspec, as `add -A` alone).
fn pathspecs(exclude: &[String]) -> Vec<String> {
    if exclude.is_empty() { vec![] } else { [vec!["--".into(), ":/".into()], exclude.to_vec()].concat() }
}

/// A name in the repository: no absolute path, drive, share or `..`. `.kaptn/worktree.toml` is the
/// repository's (a cloned one's too): it must not read or write elsewhere.
fn inside(p: &str) -> bool {
    !p.is_empty() && Path::new(p).components().all(|c| matches!(c, std::path::Component::Normal(_) | std::path::Component::CurDir))
}

/// Stages everything in a pane's worktree but what setup copied in; whether anything is staged.
pub fn stage(t: &Tree) -> anyhow::Result<bool> {
    if run(git(&t.path).args(["status", "--porcelain"]))?.is_empty() {
        return Ok(false);
    }
    run(git(&t.path).args(["add", "-A"]).args(pathspecs(&untracked_copies(&t.repo))))?;
    Ok(!run(git(&t.path).args(["diff", "--cached", "--name-only"]))?.is_empty())
}

/// The pane's work into the branch it branched from, which the repository must have checked out: a
/// merge, as the user would make it (their name on it, the pane's commits kept; what it left
/// uncommitted is committed first, as kaptn, without what setup copied in). A conflict changes
/// nothing: the merge is undone, and its worktree and branch stay. Its worktree and branch are the
/// caller's to remove (`discard`), once the pane is closed.
pub fn merge_back(t: &Tree) -> anyhow::Result<()> {
    let into = run(git(&t.repo).args(["branch", "--show-current"]))?;
    anyhow::ensure!(!into.is_empty(), "{} has no branch checked out to merge into", t.repo.display());
    anyhow::ensure!(t.base.is_empty() || t.base == into, "the repository is on {into} now, not {}, which {} branched from: switch back to {} to merge it there, or merge it yourself", t.base, t.branch, t.base);
    if stage(t)? {
        run(git(&t.path).args(["commit", "-q", "--no-verify", "-m", &format!("Work left uncommitted in {}", t.branch)]))?;
    }
    if let Err(e) = run(as_user(&t.repo).args(["merge", "--no-edit", &t.branch])) {
        let conflicts = run(git(&t.repo).args(["diff", "--name-only", "--diff-filter=U"])).unwrap_or_default();
        let _ = run(git(&t.repo).args(["merge", "--abort"]));
        anyhow::ensure!(conflicts.is_empty(), "{} conflicts with {into} in {}: nothing was merged, and the pane stays open", t.branch, conflicts.lines().collect::<Vec<_>>().join(", "));
        return Err(e.context(format!("merging {} into {into}", t.branch)));
    }
    Ok(())
}

/// The most of a diff shown: past it, the review says it's too big.
const DIFF_MAX: usize = 4 << 20;

/// What a pane changed, to review, as a unified diff, and against what: in its own worktree, its
/// branch and what it hasn't committed, since it branched from the repository's branch; elsewhere in
/// a repository, what isn't committed. New files count; the pane's index is never touched (a
/// snapshot's commit is diffed, see `snapshot`).
pub fn changes(dir: &Path, tree: Option<&Tree>) -> anyhow::Result<(String, String)> {
    anyhow::ensure!(is_repo(dir), "{} isn't in a git repository", dir.display());
    let (base, against) = match tree {
        Some(t) => {
            let (base, from) = branch_point(dir, t)?;
            (base, format!("{} since it branched from {from}", t.branch))
        }
        None => (run(git(dir).args(["rev-parse", "--verify", "HEAD"]))?, "what isn't committed yet".into()),
    };
    let exclude = tree.map(|t| untracked_copies(&t.repo)).unwrap_or_default();
    Ok((diff_now(dir, &base, &exclude)?, against))
}

/// Where worktree `t` (checked out in `dir`) branched off its base branch: that commit, and the
/// branch.
pub fn branch_point(dir: &Path, t: &Tree) -> anyhow::Result<(String, String)> {
    let from = if t.base.is_empty() { run(git(&t.repo).args(["branch", "--show-current"]))? } else { t.base.clone() };
    Ok((run(git(dir).args(["merge-base", "HEAD", &from]))?, from))
}

/// What changed in `dir` since `start` (`start_snapshot`): its files now against then.
pub fn changes_since(dir: &Path, start: &str) -> anyhow::Result<String> {
    anyhow::ensure!(commit_of(dir, start).is_some(), "where it started is gone (git cleaned it up): its changes can't be told apart any more");
    diff_now(dir, start, &[])
}

/// What changed in `dir` since commit `base` (one there is), what worktree `tree` was given
/// (`untracked_copies`) left out.
pub fn diff_since(dir: &Path, base: &str, tree: Option<&Tree>) -> anyhow::Result<String> {
    diff_now(dir, base, &tree.map(|t| untracked_copies(&t.repo)).unwrap_or_default())
}

/// git's diff from commit `base` to `dir`'s files now (renames found; no commit written, as a
/// Changes pane asks every few seconds), refused past `DIFF_MAX`.
fn diff_now(dir: &Path, base: &str, exclude: &[String]) -> anyhow::Result<String> {
    let text = with_files_now(dir, Some(base), exclude, |indexed| run(indexed().args(["-c", "core.quotePath=false", "diff", "--cached", "--no-color", "--no-ext-diff", "-M", base])))?;
    anyhow::ensure!(text.len() <= DIFF_MAX, "the changes are too big to show here ({} MB of diff)", text.len() >> 20);
    Ok(text)
}

/// Removes a pane's worktree and its branch, whatever they hold.
pub fn discard(t: &Tree) {
    remove(&t.repo, &t.path);
    delete_branch(&t.repo, &t.branch);
}

/// The panes' worktrees not ended yet, in `<state>/worktrees.json`, oldest first: one whose pane
/// closed keeping it (or never came back) is still there, for Home to list as left behind.
fn kept_file() -> PathBuf {
    crate::state_dir().join("worktrees.json")
}

pub fn kept() -> Vec<Tree> {
    crate::files::read_state(&kept_file()).unwrap_or_else(|e| (eprintln!("{e}"), None).1).unwrap_or_default()
}

/// Adds `t` to the kept ones, or with `keep: false` takes it out. Never written over a file that
/// couldn't be read (`change_list`); one whose folder is missing stays (a drive not there for a
/// moment): `left` shows only those that are there.
// ponytail: a worktree deleted by hand stays listed in the file (not shown); prune by `git worktree
// list` if the file ever grows enough to matter.
pub fn keep(t: &Tree, keep: bool) {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let changed = crate::files::change_list(&kept_file(), &ONE, |all: &mut Vec<Tree>| {
        all.retain(|k| !crate::sessions::same_dir(&k.path, &t.path));
        if keep {
            all.push(t.clone());
        }
    });
    if let Err(e) = changed {
        eprintln!("saving the worktrees: {e}");
    }
}

/// A worktree left behind, and how far it is ahead of the branch it came from.
#[derive(serde::Serialize, Debug)]
pub struct Leftover {
    #[serde(flatten)]
    pub tree: Tree,
    /// Its commits since it branched off, and the files it changed but didn't commit.
    pub commits: u32,
    pub changed: u32,
}

/// The kept worktrees that no pane works in (`live`: the open and held panes' folders) and that are
/// still there, newest first.
pub fn left(kept: Vec<Tree>, live: &[PathBuf]) -> Vec<Tree> {
    let mut out: Vec<Tree> = kept.into_iter().filter(|t| t.path.exists() && !live.iter().any(|l| crate::sessions::same_dir(l, &t.path))).collect();
    out.reverse();
    out
}

/// Each of `trees`, with its commits ahead and its uncommitted files (what setup copied in not
/// counted, worked out once per repository).
pub fn ahead(trees: Vec<Tree>) -> Vec<Leftover> {
    let copies = copies(&trees);
    let one = |t: Tree| {
        let base = if t.base.is_empty() { "HEAD" } else { &t.base };
        let commits = run(git(&t.repo).args(["rev-list", "--count", &format!("{base}..{}", t.branch)])).ok().and_then(|n| n.parse().ok()).unwrap_or(0);
        let changed = uncommitted(&t, &copies[&t.repo]);
        Leftover { tree: t, commits, changed }
    };
    trees.into_iter().map(one).collect()
}

/// Where a run's node works: `<folder>/.kaptn/worktrees/<run>-<node>` (inside the folder, so
/// agents that trust the folder trust it too; .kaptn is out of git).
pub fn path_for(cwd: &Path, run: &str, node: &str) -> PathBuf {
    cwd.join(".kaptn").join("worktrees").join(format!("{run}-{node}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(dir: &Path, args: &[&str]) -> String {
        run(git(dir).args(args)).unwrap()
    }

    #[test]
    fn start_snapshot_keeps_uncommitted_and_leaves_the_repo_alone() {
        let repo = std::env::temp_dir().join(format!("kaptn-start-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&repo);
        std::fs::create_dir_all(&repo).unwrap();
        sh(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        sh(&repo, &["add", "-A"]);
        sh(&repo, &["commit", "-q", "-m", "init"]);
        // The user's own work, before the agent starts: an edit and a new file.
        std::fs::write(repo.join("a.txt"), "one, mine\n").unwrap();
        std::fs::write(repo.join("mine.txt"), "mine\n").unwrap();
        let status = sh(&repo, &["status", "--porcelain"]);
        let start = start_snapshot(&repo).expect("a repository");
        assert_eq!(sh(&repo, &["status", "--porcelain"]), status, "the index and files untouched");
        assert!(sh(&repo, &["stash", "list"]).is_empty(), "no stash");
        // What the agent does after: only that is the difference.
        std::fs::write(repo.join("b.txt"), "its\n").unwrap();
        let now = start_snapshot(&repo).unwrap();
        assert_eq!(sh(&repo, &["diff", "--name-only", &start, &now]), "b.txt");
        assert_ne!(start_snapshot(&repo), Some(now.clone()), "the same files again: a commit of its own");
        // Pinned, git's cleanup keeps it (a commit nothing points to goes); unpinned, it may go.
        sh(&repo, &["gc", "-q", "--prune=now"]);
        assert!(commit_of(&repo, &start).is_some(), "kept while pinned");
        unpin_start(&repo, &start);
        sh(&repo, &["gc", "-q", "--prune=now"]);
        assert_eq!(commit_of(&repo, &start), None, "let go once unpinned");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn changes_since_a_start_git_cleaned_up_say_so() {
        let repo = std::env::temp_dir().join(format!("kaptn-gone-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&repo);
        std::fs::create_dir_all(&repo).unwrap();
        sh(&repo, &["init", "-q", "-b", "main"]);
        let err = changes_since(&repo, "0123456789abcdef0123456789abcdef01234567").unwrap_err().to_string();
        assert!(err.contains("where it started is gone"), "{err}");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn start_snapshot_outside_git_is_none() {
        let dir = std::env::temp_dir().join(format!("kaptn-nogit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(start_snapshot(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_panes_changes_to_review() {
        let base = std::env::temp_dir().join(format!("kaptn-review-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        sh(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
        sh(&repo, &["add", "-A"]);
        sh(&repo, &["commit", "-q", "-m", "init"]);
        // Not in a worktree: what isn't committed, new files too; the index as it was.
        std::fs::write(repo.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::write(repo.join("new.txt"), "new\n").unwrap();
        let (diff, against) = changes(&repo, None).unwrap();
        assert!(diff.contains("+TWO") && diff.contains("+++ b/new.txt"), "{diff}");
        assert_eq!(against, "what isn't committed yet");
        assert!(sh(&repo, &["diff", "--cached", "--name-only"]).is_empty(), "the index untouched");
        sh(&repo, &["commit", "-q", "-am", "mine"]);
        // A .env the repository ignores, copied in: git leaves it out by itself (naming it fails).
        std::fs::write(repo.join(".gitignore"), ".env
").unwrap();
        sh(&repo, &["add", ".gitignore"]);
        sh(&repo, &["commit", "-q", "-m", "ignore .env"]);
        std::fs::write(repo.join(".env"), "SECRET=1
").unwrap();
        // In its worktree: its commits and what it hasn't committed, since it branched off.
        let (t, _) = for_pane(&repo, "r").unwrap();
        std::fs::write(t.path.join("a.txt"), "ONE\nTWO\n").unwrap();
        sh(&t.path, &["commit", "-q", "-am", "its commit"]);
        std::fs::write(t.path.join("b.txt"), "b\n").unwrap();
        let (diff, against) = changes(&t.path, Some(&t)).unwrap();
        assert!(diff.contains("+ONE") && diff.contains("+++ b/b.txt") && !diff.contains("+TWO") && !diff.contains(".env"), "{diff}");
        assert_eq!(against, "kaptn/r since it branched from main");
        discard(&t);
        assert!(changes(&base, None).is_err(), "not a repository");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_pushed_worktree_counts_what_isnt_on_origin_and_comes_back_from_it() {
        let base = std::env::temp_dir().join(format!("kaptn-restore-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (repo, bare) = (base.join("repo"), base.join("bare.git"));
        std::fs::create_dir_all(&repo).unwrap();
        sh(&base, &["init", "-q", "--bare", bare.to_str().unwrap()]);
        sh(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join(".gitignore"), "").unwrap();
        sh(&repo, &["add", "-A"]);
        sh(&repo, &["commit", "-q", "-m", "init"]);
        sh(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        std::fs::write(repo.join(".env"), "SECRET=1\n").unwrap(); // untracked, copied in: not counted
        let (t, _) = for_pane(&repo, "c").unwrap();
        std::fs::write(t.path.join("a.txt"), "a\n").unwrap();
        sh(&t.path, &["add", "a.txt"]);
        sh(&t.path, &["commit", "-q", "-m", "a"]);
        sh(&t.path, &["push", "-q", "origin", &t.branch]);
        let unpushed = |t: &Tree| unpushed(t, &copies([t])[&t.repo]);
        assert_eq!(unpushed(&t), (0, 0), "all on origin");
        let pushed = sh(&repo, &["rev-parse", &t.branch]);
        std::fs::write(t.path.join("b.txt"), "b\n").unwrap();
        sh(&t.path, &["add", "b.txt"]);
        sh(&t.path, &["commit", "-q", "-m", "b"]);
        std::fs::write(t.path.join("c.txt"), "c\n").unwrap();
        assert_eq!(unpushed(&t), (1, 1), "a commit not pushed, a file not committed");

        // Archived (removed), then made again: at its last commit, the one not pushed too; .env
        // copied in again.
        let commit = sh(&repo, &["rev-parse", &t.branch]);
        discard(&t);
        // Its name isn't a new worktree's while origin or the archive has it.
        assert!(taken(&repo, &t.branch, &[]), "on origin");
        let archived = [(repo.clone(), "kaptn/old".to_string())];
        assert!(taken(&repo, "kaptn/old", &archived) && !taken(&base, "kaptn/old", &archived) && !taken(&repo, "kaptn/new", &archived));
        restore(&t, &commit).unwrap();
        assert!(t.path.join("b.txt").exists() && t.path.join(".env").exists(), "its unpushed commit kept");
        assert!(restore(&t, &commit).unwrap_err().to_string().contains("is there already"));
        // Origin has more than the commit kept: origin's.
        sh(&t.path, &["push", "-q", "origin", &t.branch]);
        discard(&t);
        restore(&t, &pushed).unwrap();
        assert!(t.path.join("b.txt").exists(), "as origin has it");
        // Gone from origin (deleted once merged), its ref here stale: from the commit it had.
        discard(&t);
        sh(&repo, &["push", "-q", "origin", "--delete", &t.branch]);
        sh(&repo, &["update-ref", &format!("refs/remotes/origin/{}", t.branch), &pushed]);
        restore(&t, &commit).unwrap();
        assert!(t.path.join("b.txt").exists(), "at the commit it had");
        discard(&t);
        assert!(restore(&t, "").is_ok_and(|()| !t.path.join("b.txt").exists()), "no commit kept: origin's, stale as it is");
        discard(&t);
        sh(&repo, &["update-ref", "-d", &format!("refs/remotes/origin/{}", t.branch)]);
        assert!(restore(&t, "").is_err(), "nowhere to come back from");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn left_behind_is_kept_not_open_and_still_there_newest_first() {
        let base = std::env::temp_dir().join(format!("kaptn-left-{}", std::process::id()));
        let tree = |name: &str| Tree { repo: base.clone(), path: base.join(name), branch: format!("kaptn/{name}"), base: "main".into(), issue: None };
        for d in ["a", "b", "c"] {
            std::fs::create_dir_all(base.join(d)).unwrap();
        }
        let kept = vec![tree("a"), tree("b"), tree("gone"), tree("c")];
        let open = [base.join("b").join("")];
        let names: Vec<_> = left(kept, &open).into_iter().map(|t| t.branch).collect();
        assert_eq!(names, ["kaptn/c", "kaptn/a"], "b's pane is open; gone's folder isn't there");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn setup_copies_only_from_inside_the_repository() {
        for ok in [".env*", "local/*", "config/local.json", "./a"] {
            assert!(inside(ok), "{ok}");
        }
        let mut out = vec!["", "../x", "local/../../x", "/etc/passwd"];
        if cfg!(windows) {
            out.extend([r"C:\Windows\win.ini", "C:/Windows", "C:foo", r"\\server\share\x"]);
        }
        for bad in out {
            assert!(!inside(bad), "{bad}");
        }
    }

    #[test]
    fn a_panes_worktree_set_up_then_merged_back_or_discarded() {
        let base = std::env::temp_dir().join(format!("kaptn-panewt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(repo.join("app")).unwrap();
        std::fs::create_dir_all(repo.join(".kaptn")).unwrap();
        sh(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join(".gitignore"), ".kaptn/\n").unwrap(); // .env and local/: untracked, not ignored
        std::fs::write(repo.join("app/a.txt"), "one\n").unwrap();
        sh(&repo, &["add", "-A"]);
        sh(&repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
        std::fs::write(repo.join(".env"), "SECRET=1\n").unwrap();
        std::fs::create_dir_all(repo.join("local")).unwrap();
        std::fs::write(repo.join("local/conf.json"), "{}").unwrap();
        let outside = base.join("outside.txt");
        std::fs::write(&outside, "not the repo's").unwrap();
        let toml = format!("copy = [\"local/*\", \"../outside.txt\", {:?}]\n", outside.to_string_lossy().replace('\\', "/"));
        std::fs::write(repo.join(".kaptn/worktree.toml"), toml).unwrap();

        let (t, start) = for_pane(&repo.join("app"), "claude-1").unwrap();
        assert_eq!((t.path.file_name().unwrap().to_str().unwrap(), t.branch.as_str()), ("repo-claude-1", "kaptn/claude-1"));
        assert!(start.ends_with("app") && start.join("a.txt").exists(), "it starts where the pane was, in the worktree");
        assert!(t.path.join(".env").exists() && t.path.join("local/conf.json").exists(), "what git doesn't give it, copied");
        let (t2, _) = for_pane(&repo, "claude-1").unwrap();
        assert_eq!(t2.branch, "kaptn/claude-1-2", "a name taken: the next one");
        discard(&t2);
        assert!(!t2.path.exists() && sh(&repo, &["branch", "--list", "kaptn/claude-1-2"]).is_empty());

        // The agent's work: a commit, and a change left uncommitted. Merged with the user's name.
        std::fs::write(t.path.join("app/a.txt"), "ONE\n").unwrap();
        sh(&t.path, &["add", "app"]);
        sh(&t.path, &["commit", "-q", "-m", "the agent's commit"]);
        std::fs::write(t.path.join("app/b.txt"), "new\n").unwrap();
        let l = &ahead(vec![t.clone()])[0];
        assert_eq!((l.commits, l.changed), (1, 1), "one commit and one new file ahead; the copied .env and local/ not counted");
        sh(&repo, &["config", "user.name", "the user"]);
        sh(&repo, &["config", "user.email", "u@u"]);
        merge_back(&t).unwrap();
        discard(&t);
        assert_eq!(std::fs::read_to_string(repo.join("app/a.txt")).unwrap().replace('\r', ""), "ONE\n");
        assert!(repo.join("app/b.txt").exists(), "what it left uncommitted came too");
        assert!(sh(&repo, &["log", "--format=%s"]).contains("the agent's commit"), "its commits kept");
        assert!(sh(&repo, &["ls-files", ".env", "local"]).is_empty(), "what setup copied in isn't committed");
        assert!(!t.path.exists() && sh(&repo, &["branch", "--list", "kaptn/*"]).is_empty(), "its worktree and branch gone");

        // A conflict: nothing merged, both stay.
        let (t3, _) = for_pane(&repo, "x").unwrap();
        std::fs::write(t3.path.join("app/a.txt"), "theirs\n").unwrap();
        std::fs::write(repo.join("app/a.txt"), "mine\n").unwrap();
        sh(&repo, &["commit", "-q", "-am", "mine"]);
        let e = merge_back(&t3).unwrap_err().to_string();
        assert!(e.contains("app/a.txt"), "{e}");
        assert_eq!(std::fs::read_to_string(repo.join("app/a.txt")).unwrap().replace('\r', ""), "mine\n");
        assert!(t3.path.exists() && !repo.join(".git/MERGE_HEAD").exists(), "the merge undone, its worktree kept");
        sh(&repo, &["checkout", "-q", "-b", "other"]);
        assert!(merge_back(&t3).unwrap_err().to_string().contains("on other now, not main"), "only into the branch it came from");
        discard(&t3);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn two_nodes_edit_apart_and_their_work_comes_back_uncommitted() {
        let repo = std::env::temp_dir().join(format!("kaptn-wt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&repo);
        std::fs::create_dir_all(&repo).unwrap();
        sh(&repo, &["init", "-q"]);
        std::fs::write(repo.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        let sub = repo.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("s.txt"), "s\n").unwrap();
        sh(&repo, &["add", "-A"]);
        sh(&repo, &["commit", "-q", "-m", "init"]);
        std::fs::write(repo.join("uncommitted.txt"), "the user's\n").unwrap();
        std::fs::create_dir_all(repo.join(".kaptn")).unwrap();
        std::fs::write(repo.join(".kaptn").join(".gitignore"), "*\n").unwrap();
        let staged_before = sh(&repo, &["diff", "--cached", "--name-only"]);

        let base = snapshot(&repo, None, "base").unwrap();
        let (wa, wb) = (path_for(&repo, "r1", "a"), path_for(&repo, "r1", "b"));
        add(&repo, &wa, &base, Some("kaptn/r1/a")).unwrap();
        add(&repo, &wb, &base, Some("kaptn/r1/b")).unwrap();
        assert_eq!(std::fs::read_to_string(wa.join("uncommitted.txt")).unwrap().replace('\r', ""), "the user's\n", "the folder as it is, uncommitted work included");
        std::fs::write(wa.join("a.txt"), "ONE\ntwo\nthree\n").unwrap();
        std::fs::write(wa.join("new-a.txt"), "new\n").unwrap();
        std::fs::write(wa.join("sub").join("s.txt"), "S\n").unwrap();
        std::fs::write(wb.join("a.txt"), "one\ntwo\nTHREE\n").unwrap();

        let text = |p: PathBuf| std::fs::read_to_string(p).unwrap().replace('\r', "");
        // As the runner merges a node's work: the folder now, merged with it, written back; from a
        // flow whose folder is a subfolder of the repository, as one can be.
        let merge_back = |work: &str| {
            let now = snapshot(&sub, Some(&base), "the folder now").unwrap();
            let (tree, conflicts) = merge(&sub, &base, &now, work).unwrap();
            if conflicts.is_empty() {
                materialize(&sub, &now, &tree).unwrap();
            }
            (now, tree, conflicts)
        };
        let ca = snapshot(&wa, Some(&base), "a").unwrap();
        assert!(merge_back(&ca).2.is_empty());
        let cb = snapshot(&wb, Some(&base), "b").unwrap();
        assert!(merge_back(&cb).2.is_empty(), "different lines: both merge");
        assert_eq!(text(repo.join("a.txt")), "ONE\ntwo\nTHREE\n");
        assert!(repo.join("new-a.txt").exists());
        assert_eq!(text(sub.join("s.txt")), "S\n", "the files go where the repository has them, not under the subfolder");
        assert_eq!(sh(&repo, &["diff", "--cached", "--name-only"]), staged_before, "the user's index is untouched");
        assert_eq!(sh(&repo, &["log", "--oneline"]).lines().count(), 1, "nothing committed on the user's branch");

        // The same lines changed apart: a conflict, shown in a merge folder for the user to resolve.
        std::fs::write(wb.join("a.txt"), "uno\ntwo\nTHREE\n").unwrap();
        let cb2 = snapshot(&wb, Some(&base), "b again").unwrap();
        set_branch(&repo, "kaptn/r1/b", &cb2).unwrap();
        let (now, tree, files) = merge_back(&cb2);
        assert_eq!(files, ["a.txt"]);
        assert_eq!(text(repo.join("a.txt")), "ONE\ntwo\nTHREE\n", "a conflict changes nothing in the folder");
        let m = path_for(&repo, "r1", "merge");
        add(&repo, &m, &now, None).unwrap();
        materialize(&m, &now, &tree).unwrap();
        assert_eq!(unresolved(&m, &files), ["a.txt"]);
        std::fs::write(m.join("a.txt"), "UNO\ntwo\nTHREE\n").unwrap();
        assert!(unresolved(&m, &files).is_empty());
        let resolved = snapshot(&m, Some(&now), "resolved").unwrap();
        materialize(&repo, &now, &resolved).unwrap();
        assert_eq!(text(repo.join("a.txt")), "UNO\ntwo\nTHREE\n");
        assert!(repo.join("new-a.txt").exists() && repo.join("uncommitted.txt").exists());

        for p in [&wa, &wb, &m] {
            remove(&repo, p);
        }
        delete_branch(&repo, "kaptn/r1/a");
        delete_branch(&repo, "kaptn/r1/b");
        assert!(sh(&repo, &["branch", "--list", "kaptn/*"]).is_empty() && !wa.exists());
        let _ = std::fs::remove_dir_all(&repo);
    }
}
