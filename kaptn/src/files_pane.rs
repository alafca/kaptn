//! A pane's folder for its Files and Changes panes (the window's): its files, one read, one written
//! (never while something works there, nor over a version the user didn't see), what an agent
//! changed undone (a file, or one hunk of it), and a file opened in the user's editor. Paths are
//! the repository's (as its diff names them), or the folder's outside git.
use crate::changes::{base, busy_in, Base};
use crate::engine::St;
use crate::protocol::{Msg, Req};
use crate::worktrees::{git, run};
use std::path::{Component, Path, PathBuf};

/// Past this, a file is shown, not edited.
const MAX_EDIT: u64 = 2 << 20;
/// A folder outside git lists at most this many files.
const MAX_FILES: usize = 20_000;

/// What the Files and Changes panes ask of a pane's folder (`Req::Files`, `FileRead`, `FileWrite`,
/// `Undo`, `OpenIn`).
pub fn answer(st: &St, req: Req) -> anyhow::Result<Msg> {
    match req {
        Req::Files { of } => {
            let top = top(&base(st, &of)?)?;
            let files = if crate::worktrees::is_repo(&top) { tracked(&top)? } else { walk(&top) };
            Ok(Msg::Files { dir: top.to_string_lossy().into_owned(), files })
        }
        Req::FileRead { of, path } => {
            let b = base(st, &of)?;
            let top = top(&b)?;
            let (text, hash, why) = read_file(&inside(&top, &path)?);
            let before = crate::worktrees::is_repo(&top).then(|| crate::changes::base_commit(&b).ok().and_then(|c| as_it_was(&top, &c, &path))).flatten();
            Ok(Msg::File { path, text, hash, why, before })
        }
        Req::FileWrite { of, path, text, was, force } => {
            let b = base(st, &of)?;
            let file = unlocked(st, &top(&b)?, &path)?;
            let hash = write_file(&file, &text, &was, force)?;
            Ok(Msg::File { path, text: None, hash, why: None, before: None })
        }
        Req::Undo { of, path, hunk } => {
            let b = base(st, &of)?;
            let top = top(&b)?;
            unlocked(st, &top, &path)?;
            anyhow::ensure!(crate::worktrees::is_repo(&top), "undoing needs a git repository");
            // To a commit picked, a file git never had would just go: undo is to where it started.
            anyhow::ensure!(!b.since, "undo goes back to where it started: compare with that to undo");
            match hunk {
                Some(patch) => undo_hunk(&top, &path, &patch)?,
                None => undo_file(&top, &crate::changes::base_commit(&b)?, &path)?,
            }
            Ok(Msg::Ok)
        }
        Req::OpenIn { of, path, line } => {
            let top = top(&base(st, &of)?)?;
            open_in(&top, &inside(&top, &path)?, &path, line).map(|()| Msg::Ok)
        }
        _ => anyhow::bail!("not a request about a pane's files"),
    }
}

/// File `path` in `top`, if nothing works where it is now (an agent in a folder it's in, or one in
/// it): else no editing nor undoing it.
fn unlocked(st: &St, top: &Path, path: &str) -> anyhow::Result<PathBuf> {
    let file = inside(top, path)?;
    let folder = file.parent().unwrap_or(top);
    anyhow::ensure!(!busy_in(st, folder), "something is working in this folder: edit once it's done");
    Ok(file)
}

/// Where its paths start: the repository's root (its worktree's), or the folder outside git.
fn top(b: &Base) -> anyhow::Result<PathBuf> {
    match &b.tree {
        Some(t) => Ok(t.path.clone()),
        None if crate::worktrees::is_repo(&b.dir) => crate::worktrees::root(&b.dir),
        None => Ok(b.dir.clone()),
    }
}

/// `path` inside folder `dir`: refused when it's empty, absolute or climbs out (`..`), or when what
/// of it is there resolves (links followed) outside `dir`. It needn't be there yet.
pub fn inside(dir: &Path, path: &str) -> anyhow::Result<PathBuf> {
    let rel = Path::new(path);
    let plain = !path.is_empty() && !path.contains(':') && rel.components().all(|c| matches!(c, Component::Normal(_)));
    anyhow::ensure!(plain, "{path} isn't a path inside the folder");
    let full = dir.join(rel);
    // The nearest part of it that's there, links not followed: a link to nowhere is found too (its
    // target can't be resolved, so it's refused), not stepped over to its folder.
    let there = full.ancestors().find(|a| std::fs::symlink_metadata(a).is_ok()).unwrap_or(dir);
    let (real, root) = (std::fs::canonicalize(there)?, std::fs::canonicalize(dir)?);
    anyhow::ensure!(real.starts_with(&root), "{path} leads out of the folder");
    Ok(full)
}

/// A file's text to edit, its hash (what a write must find there still), or why it isn't edited
/// here (not there, binary, too big).
pub fn read_file(p: &Path) -> (Option<String>, String, Option<String>) {
    let why = |w: &str| (None, String::new(), Some(w.to_string()));
    match std::fs::metadata(p) {
        Err(_) => return why("not there"),
        Ok(m) if !m.is_file() => return why("not a file"),
        Ok(m) if m.len() > MAX_EDIT => return why("too big to edit here"),
        Ok(_) => {}
    }
    let Ok(bytes) = std::fs::read(p) else { return why("not readable") };
    let hash = crate::agents::fnv(&bytes);
    let binary = bytes[..bytes.len().min(8192)].contains(&0);
    match String::from_utf8(bytes) {
        Ok(text) if !binary => (Some(text), hash, None),
        _ => (None, hash, Some("a binary file".into())),
    }
}

/// Writes `text` to `p`, unless what's there isn't what the user read (`was`: its hash then, empty
/// for a file that wasn't there) and they didn't say to write over it (`force`). Its new hash.
// Written in place (through a link, to the file it names; its permissions kept), not replaced as
// kaptn's own state files are: it's the user's file.
pub fn write_file(p: &Path, text: &str, was: &str, force: bool) -> anyhow::Result<String> {
    let now = match std::fs::read(p) {
        Ok(b) => crate::agents::fnv(&b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => anyhow::bail!("it can't be read: {e}"),
    };
    anyhow::ensure!(force || now == was, "changed on disk since it was opened");
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(p, text)?;
    Ok(crate::agents::fnv(text.as_bytes()))
}

/// File `rel` (the repository's path) as it was at commit `base`, as text (empty: not there then);
/// none when it's binary or too big to show.
pub fn as_it_was(top: &Path, base: &str, rel: &str) -> Option<String> {
    let out = git(top).args(["show", &format!("{base}:{}", rel.replace('\\', "/"))]).output().ok()?;
    if !out.status.success() {
        return Some(String::new());
    }
    let binary = out.stdout.len() as u64 > MAX_EDIT || out.stdout[..out.stdout.len().min(8192)].contains(&0);
    if binary { None } else { String::from_utf8(out.stdout).ok() }
}

/// File `rel` (the repository's path) as it was at commit `base`: brought back, or gone if it wasn't
/// there then.
pub fn undo_file(top: &Path, base: &str, rel: &str) -> anyhow::Result<()> {
    let p = inside(top, rel)?;
    anyhow::ensure!(crate::worktrees::commit_of(top, base).is_some(), "where it started is gone (git cleaned it up): nothing to undo to");
    let literal = format!(":(literal){}", rel.replace('\\', "/"));
    if run(git(top).args(["ls-tree", "-z", "--name-only", base, "--", &literal]))?.is_empty() {
        // Not there when it started: it goes.
        return match std::fs::remove_file(&p) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        };
    }
    // As git would check it out (links, line endings, filters, its mode); the index untouched.
    run(git(top).args(["restore", "--source", base, "--worktree", "--", &literal])).map(drop)
}

/// One hunk of the agent's diff (`patch`: its file's header and the hunk, as git wrote them) taken
/// back from the files.
// ponytail: a hunk of a renamed file takes the rename back too; strip its rename lines if that's
// unwanted.
pub fn undo_hunk(top: &Path, rel: &str, patch: &str) -> anyhow::Result<()> {
    inside(top, rel)?;
    let f = std::env::temp_dir().join(format!("kaptn-hunk-{}-{}.patch", std::process::id(), crate::lifecycle::secret()));
    std::fs::write(&f, patch)?;
    // Only file `rel`, whatever else the patch names.
    let only = format!("--include={}", rel.replace('\\', "/"));
    let done = run(git(top).args(["apply", "-R", "--whitespace=nowarn", &only]).arg(&f));
    let _ = std::fs::remove_file(&f);
    done.map(drop).map_err(|e| anyhow::anyhow!("that change can't be taken back as it is now: {e}"))
}

/// The repository's files (tracked, and untracked ones it doesn't ignore), by their paths there.
fn tracked(top: &Path) -> anyhow::Result<Vec<String>> {
    let out = git(top).args(["ls-files", "-z", "-co", "--exclude-standard"]).output()?;
    anyhow::ensure!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr).trim());
    Ok(out.stdout.split(|b| *b == 0).filter(|n| !n.is_empty()).take(MAX_FILES).map(|n| String::from_utf8_lossy(n).into_owned()).collect())
}

/// A folder outside git: its files, at most `MAX_FILES`, folders named like `.git` aside.
fn walk(top: &Path) -> Vec<String> {
    let mut out = vec![];
    let mut dirs = vec![top.to_path_buf()];
    while let Some(d) = dirs.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let (p, hidden) = (e.path(), e.file_name().to_string_lossy().starts_with('.'));
            match e.file_type() {
                Ok(t) if t.is_dir() && !hidden => dirs.push(p),
                Ok(t) if t.is_file() => out.push(p.strip_prefix(top).unwrap_or(&p).to_string_lossy().replace('\\', "/")),
                _ => {}
            }
            if out.len() >= MAX_FILES {
                dirs.clear();
                break;
            }
        }
    }
    out.sort();
    out
}

/// Opens file `p` (`rel` in `top`) at `line` in Zed when it's installed, else as kaptn opens a
/// pane's links: only kinds that can't run, the rest shown in its folder.
fn open_in(top: &Path, p: &Path, rel: &str, line: u32) -> anyhow::Result<()> {
    match which::which("zed") {
        Ok(zed) => std::process::Command::new(zed).arg(format!("{}:{line}", p.display())).spawn().map(drop)?,
        Err(_) => crate::links::open(top, rel)?,
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktrees::{git, run};

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kaptn-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn inside_refuses_leaving_the_folder() {
        let dir = scratch("inside");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/a.rs"), "a").unwrap();
        assert_eq!(inside(&dir, "src/a.rs").unwrap(), dir.join("src").join("a.rs"));
        assert!(inside(&dir, "src/new.rs").is_ok(), "a file not there yet (undo brings back a deleted one)");
        for bad in ["../x", "src/../../x", "/etc/passwd", "C:\\x", "\\\\server\\share\\x", ""] {
            assert!(inside(&dir, bad).is_err(), "{bad:?}");
        }
        let out = scratch("outside");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&out, dir.join("link")).unwrap();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&out, dir.join("link")).is_ok(); // needs Developer Mode
        #[cfg(unix)]
        let linked = true;
        if linked {
            assert!(inside(&dir, "link/x").is_err(), "a link out of the folder");
        }
        // A link to a file outside that isn't there (yet): writing it would create that file.
        #[cfg(unix)]
        let dangling = std::os::unix::fs::symlink(out.join("made.txt"), dir.join("dangling")).is_ok();
        #[cfg(windows)]
        let dangling = std::os::windows::fs::symlink_file(out.join("made.txt"), dir.join("dangling")).is_ok();
        if dangling {
            assert!(inside(&dir, "dangling").is_err(), "a link to nowhere outside");
        }
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&out);
    }

    #[test]
    fn read_says_binary_and_too_big() {
        let dir = scratch("read");
        std::fs::write(dir.join("a.txt"), "hello\n").unwrap();
        std::fs::write(dir.join("b.bin"), b"PK\0\x03").unwrap();
        std::fs::write(dir.join("big.txt"), "x".repeat(3 << 20)).unwrap();
        let (text, hash, why) = read_file(&dir.join("a.txt"));
        assert_eq!((text.as_deref(), why), (Some("hello\n"), None));
        assert!(!hash.is_empty());
        assert_eq!(read_file(&dir.join("b.bin")).2.as_deref(), Some("a binary file"));
        assert_eq!(read_file(&dir.join("big.txt")).2.as_deref(), Some("too big to edit here"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_refuses_a_changed_file() {
        let dir = scratch("write");
        let f = dir.join("a.txt");
        std::fs::write(&f, "one\n").unwrap();
        let (_, seen, _) = read_file(&f);
        std::fs::write(&f, "two\n").unwrap(); // the agent, meanwhile
        assert!(write_file(&f, "mine\n", &seen, false).unwrap_err().to_string().contains("changed on disk"));
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "two\n", "not overwritten");
        let now = write_file(&f, "mine\n", &seen, true).unwrap();
        assert_eq!((std::fs::read_to_string(&f).unwrap().as_str(), read_file(&f).1), ("mine\n", now));
        assert!(write_file(&dir.join("new.txt"), "x", "", false).is_ok(), "a new file: nothing seen");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_a_hunk_and_a_file() {
        let repo = scratch("undo");
        let sh = |args: &[&str]| run(git(&repo).args(args)).unwrap();
        sh(&["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), (1..=20).map(|n| format!("{n}\n")).collect::<String>()).unwrap();
        sh(&["add", "-A"]);
        sh(&["-c", "user.email=k@k", "-c", "user.name=k", "commit", "-q", "-m", "init"]);
        let base = crate::worktrees::start_snapshot(&repo).unwrap();
        // The agent's work: two hunks in a.txt, and a new file.
        let edited = (1..=20).map(|n| if n == 2 || n == 19 { format!("{n} changed\n") } else { format!("{n}\n") }).collect::<String>();
        std::fs::write(repo.join("a.txt"), &edited).unwrap();
        std::fs::write(repo.join("new.txt"), "new\n").unwrap();
        let diff = crate::worktrees::changes_since(&repo, &base).unwrap();
        // As the window sends one: a.txt's header, then its first hunk.
        let a = &diff[diff.find("diff --git a/a.txt").unwrap()..];
        let a = &a[..a.find("\ndiff --git").map_or(a.len(), |i| i + 1)];
        let hunks: Vec<usize> = a.match_indices("\n@@").map(|(i, _)| i + 1).collect();
        assert_eq!(hunks.len(), 2, "{diff}");
        // A hunk names its file: one sent for another file's path is left alone.
        let other = "diff --git a/new.txt b/new.txt\n--- a/new.txt\n+++ b/new.txt\n@@ -1 +1 @@\n-old\n+new\n";
        assert!(undo_hunk(&repo, "a.txt", other).is_ok() && repo.join("new.txt").exists(), "new.txt untouched");
        // As it was where it started, beside it in the diff: a.txt's text then, nothing for new.txt.
        assert_eq!(as_it_was(&repo, &base, "a.txt").map(|t| t.replace("\r\n", "\n")), Some((1..=20).map(|n| format!("{n}\n")).collect::<String>()));
        assert_eq!(as_it_was(&repo, &base, "new.txt").as_deref(), Some(""), "not there then");
        undo_hunk(&repo, "a.txt", &a[..hunks[1]]).unwrap();
        let now = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(!now.contains("2 changed") && now.contains("19 changed"), "only the first hunk undone: {now}");
        undo_file(&repo, &base, "a.txt").unwrap();
        // As git checks it out (with this machine's core.autocrlf, its line endings).
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap().replace("\r\n", "\n"), (1..=20).map(|n| format!("{n}\n")).collect::<String>());
        undo_file(&repo, &base, "new.txt").unwrap();
        assert!(!repo.join("new.txt").exists(), "an added file goes");
        // Where it started gone (git cleaned it up): nothing is deleted on a guess.
        std::fs::write(repo.join("kept.txt"), "kept\n").unwrap();
        assert!(undo_file(&repo, "0123456789abcdef0123456789abcdef01234567", "kept.txt").is_err());
        assert!(repo.join("kept.txt").exists(), "the file stays");
        let _ = std::fs::remove_dir_all(&repo);
    }
}
