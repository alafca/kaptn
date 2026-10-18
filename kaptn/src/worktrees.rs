//! Worktrees for flow nodes that edit at the same time (runner.rs). Each such node works in a
//! worktree of its own, made from a snapshot of the flow's folder as it is (uncommitted changes and
//! new files included); when it's done its work is applied to the folder as uncommitted changes, as
//! a single node's edits are. Only git plumbing: the user's index, branch and hooks are never
//! touched, and the commits kaptn makes live on its own branches (`kaptn/<run>/<node>`), removed
//! once merged.
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn git(dir: &Path) -> Command {
    let mut c = Command::new("git");
    // kaptn's own commits: never the user's identity, never their signing.
    c.current_dir(dir).args(["-c", "user.name=kaptn", "-c", "user.email=kaptn@localhost", "-c", "commit.gpgsign=false"]).stdin(Stdio::null());
    c
}

fn run(c: &mut Command) -> anyhow::Result<String> {
    let out = c.output()?;
    anyhow::ensure!(out.status.success(), "git: {}", String::from_utf8_lossy(&out.stderr).trim());
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The folder is in a git repository (else parallel editing nodes take turns).
pub fn is_repo(dir: &Path) -> bool {
    run(git(dir).args(["rev-parse", "--is-inside-work-tree"])).is_ok_and(|s| s == "true")
}

/// The root of the repository `dir` is in: git names files from there, wherever in it `dir` is.
fn root(dir: &Path) -> anyhow::Result<PathBuf> {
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
    let index = std::env::temp_dir().join(format!("kaptn-index-{}-{}", std::process::id(), crate::lifecycle::secret()));
    let indexed = || {
        let mut c = git(dir);
        c.env("GIT_INDEX_FILE", &index);
        c
    };
    let parent = match parent {
        Some(p) => Some(p.to_string()),
        None => run(git(dir).args(["rev-parse", "--verify", "-q", "HEAD"])).ok(),
    };
    let result = (|| {
        let real = run(git(dir).args(["rev-parse", "--path-format=absolute", "--git-path", "index"]))?;
        // No index yet (nothing ever added): it starts from the parent's files.
        if std::fs::copy(&real, &index).is_err()
            && let Some(p) = &parent
        {
            run(indexed().args(["read-tree", p]))?;
        }
        run(indexed().args(["add", "-A"]))?;
        let tree = run(indexed().args(["write-tree"]))?;
        let mut c = git(dir);
        c.args(["commit-tree", &tree, "-m", message]);
        if let Some(p) = &parent {
            c.args(["-p", p]);
        }
        run(&mut c)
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
