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
            let (text, hash, why) = read_file(&inside(&top(&base(st, &of)?)?, &path)?);
            Ok(Msg::File { path, text, hash, why })
        }
        Req::FileWrite { of, path, text, was, force } => {
            let b = unlocked(st, &of)?;
            let hash = write_file(&inside(&top(&b)?, &path)?, &text, &was, force)?;
            Ok(Msg::File { path, text: None, hash, why: None })
        }
        Req::Undo { of, path, hunk } => {
            let b = unlocked(st, &of)?;
            let top = top(&b)?;
            anyhow::ensure!(crate::worktrees::is_repo(&top), "undoing needs a git repository");
            inside(&top, &path)?;
            match hunk {
                Some(patch) => undo_hunk(&top, &patch)?,
                None => undo_file(&top, &crate::changes::base_commit(&b)?, &path)?,
            }
            Ok(Msg::Ok)
        }
        Req::OpenIn { of, path, line } => open_in(&inside(&top(&base(st, &of)?)?, &path)?, line).map(|()| Msg::Ok),
        _ => anyhow::bail!("not a request about a pane's files"),
    }
}

/// The base of `of`, if nothing works in its folder now (else no editing nor undoing).
fn unlocked(st: &St, of: &crate::protocol::Of) -> anyhow::Result<Base> {
    let b = base(st, of)?;
    anyhow::ensure!(!busy_in(st, &b.dir), "something is working in this folder: edit once it's done");
    Ok(b)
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
    let there = full.ancestors().find(|a| a.exists()).unwrap_or(dir);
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
pub fn write_file(p: &Path, text: &str, was: &str, force: bool) -> anyhow::Result<String> {
    let now = std::fs::read(p).map(|b| crate::agents::fnv(&b)).unwrap_or_default();
    anyhow::ensure!(force || now == was, "changed on disk since it was opened");
    crate::files::write_atomic(p, text.as_bytes())?;
    Ok(crate::agents::fnv(text.as_bytes()))
}

/// File `rel` (the repository's path) as it was at commit `base`: brought back, or gone if it wasn't
/// there then.
pub fn undo_file(top: &Path, base: &str, rel: &str) -> anyhow::Result<()> {
    let p = inside(top, rel)?;
    let spec = format!("{base}:{}", rel.replace('\\', "/"));
    let out = git(top).args(["show", &spec]).output()?;
    if out.status.success() {
        if let Some(dir) = p.parent() {
            std::fs::create_dir_all(dir)?;
        }
        return Ok(crate::files::write_atomic(&p, &out.stdout)?);
    }
    match std::fs::remove_file(&p) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// One hunk of the agent's diff (`patch`: its file's header and the hunk, as git wrote them) taken
/// back from the files.
pub fn undo_hunk(top: &Path, patch: &str) -> anyhow::Result<()> {
    let f = std::env::temp_dir().join(format!("kaptn-hunk-{}-{}.patch", std::process::id(), crate::lifecycle::secret()));
    std::fs::write(&f, patch)?;
    let done = run(git(top).args(["apply", "-R", "--whitespace=nowarn"]).arg(&f));
    let _ = std::fs::remove_file(&f);
    done.map(drop).map_err(|e| anyhow::anyhow!("that change can't be taken back as it is now: {e}"))
}

/// The repository's files (tracked, and untracked ones it doesn't ignore), by their paths there.
fn tracked(top: &Path) -> anyhow::Result<Vec<String>> {
    let out = run(git(top).args(["-c", "core.quotePath=false", "ls-files", "-co", "--exclude-standard"]))?;
    Ok(out.lines().map(String::from).collect())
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
                return out;
            }
        }
    }
    out.sort();
    out
}

/// Opens file `p` at `line` in Zed when it's installed, else in the system's app for it.
fn open_in(p: &Path, line: u32) -> anyhow::Result<()> {
    match which::which("zed") {
        Ok(zed) => std::process::Command::new(zed).arg(format!("{}:{line}", p.display())).spawn().map(drop)?,
        Err(_) => std::process::Command::new(crate::links::OPENER).arg(p).spawn().map(drop)?,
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
        undo_hunk(&repo, &a[..hunks[1]]).unwrap();
        let now = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(!now.contains("2 changed") && now.contains("19 changed"), "only the first hunk undone: {now}");
        undo_file(&repo, &base, "a.txt").unwrap();
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), (1..=20).map(|n| format!("{n}\n")).collect::<String>());
        undo_file(&repo, &base, "new.txt").unwrap();
        assert!(!repo.join("new.txt").exists(), "an added file goes");
        let _ = std::fs::remove_dir_all(&repo);
    }
}
