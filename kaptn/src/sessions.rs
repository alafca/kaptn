//! The newest conversation an agent has for a folder, so a new pane can pick it up again.
//! Read from where each agent keeps its sessions (the same places usage is read from):
//! - Claude: `<config>/projects/<folder with every non-alphanumeric char as '-'>/<session id>.jsonl`
//!   (plus a `<session id>/` folder of subagent transcripts and tool output)
//! - Codex: `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`, whose first line names its `cwd` and `id`
//! - opencode: the `session` table of `<data>/opencode/opencode.db` (read-only; only that table)
//!
//! An account with no conversation for the folder takes the newest one from the agent's own config
//! dir (`~/.claude`, `~/.codex`: where conversations from before kaptn live), copied in. From then on
//! the two copies are separate. opencode's sessions are database rows, not files: those aren't copied.
use crate::agents::UsageSource;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

struct Session {
    id: String,
    /// Its files, relative to the config dir; empty when it isn't made of files (opencode).
    files: Vec<PathBuf>,
}

/// The id of the session to continue in `cwd`: the newest one of `dir` (the account's config dir),
/// else the newest one of `own` (the agent's own config dir), copied into `dir`.
pub fn last(source: UsageSource, dir: &Path, own: &Path, cwd: &Path) -> Option<String> {
    if let Some(s) = find(source, dir, cwd) {
        return Some(s.id);
    }
    if same_dir(dir, own) {
        return None;
    }
    let s = find(source, own, cwd).filter(|s| !s.files.is_empty())?;
    for f in &s.files {
        if let Err(e) = copy_new(&own.join(f), &dir.join(f)) {
            eprintln!("copying {} into the account: {e}", f.display());
            return None;
        }
    }
    Some(s.id)
}

/// Whether conversation `id` is still there to resume (`dir`: the account's config dir).
pub fn exists(source: UsageSource, dir: &Path, cwd: &Path, id: &str) -> bool {
    match source {
        UsageSource::ClaudeTranscripts => dir.join("projects").join(claude_slug(cwd)).join(format!("{id}.jsonl")).is_file(),
        UsageSource::CodexRollouts => {
            let mut files = vec![];
            jsonl_files(&dir.join("sessions"), &mut files);
            files.iter().any(|f| f.file_stem().is_some_and(|s| s.to_string_lossy().ends_with(id)))
        }
        UsageSource::OpencodeDb => opencode_has(&dir.join("opencode").join("opencode.db"), id),
    }
}

/// The newest conversation in `cwd` updated since `since_ms` (unix ms): how kaptn learns which one
/// an opencode pane is in (Claude and Codex say so themselves, in their hooks and notifications).
pub fn newest_since(source: UsageSource, dir: &Path, cwd: &Path, since_ms: i64) -> Option<String> {
    let UsageSource::OpencodeDb = source else { return None };
    let db = dir.join("opencode").join("opencode.db");
    let conn = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let mut q = conn
        .prepare("SELECT id, directory FROM session WHERE parent_id IS NULL AND time_updated >= ?1 ORDER BY time_updated DESC")
        .ok()?;
    let rows = q.query_map([since_ms], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).ok()?;
    rows.flatten().find(|(_, d)| same_dir(Path::new(d), cwd)).map(|(id, _)| id)
}

fn opencode_has(db: &Path, id: &str) -> bool {
    let Ok(conn) = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) else { return false };
    conn.query_row("SELECT 1 FROM session WHERE id = ?1", [id], |_| Ok(())).is_ok()
}

fn find(source: UsageSource, dir: &Path, cwd: &Path) -> Option<Session> {
    match source {
        UsageSource::ClaudeTranscripts => claude(dir, cwd),
        UsageSource::CodexRollouts => codex(dir, cwd),
        UsageSource::OpencodeDb => opencode(&dir.join("opencode").join("opencode.db"), cwd),
    }
}

/// Whether `id` can be a conversation id: it ends up as a command-line argument (`resume` in the
/// agent's TOML), so nothing that could read as a flag or a path. Ids from hooks, notifications and
/// `panes.json` are checked with it.
pub fn valid_id(id: &str) -> bool {
    id.len() <= 128 && id.starts_with(|c: char| c.is_ascii_alphanumeric()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Folders compare as the OS does: case-insensitive on Windows, trailing separator ignored.
pub fn same_dir(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        let s = p.to_string_lossy().trim_end_matches(['/', '\\']).to_string();
        if cfg!(windows) { s.replace('/', "\\").to_lowercase() } else { s }
    };
    norm(a) == norm(b)
}

/// Copies a file or folder tree, keeping whatever already exists at `to`. Each file is copied whole
/// or not at all (an interrupted copy would otherwise be kept as is from then on).
fn copy_new(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for e in std::fs::read_dir(from)? {
            let e = e?;
            copy_new(&e.path(), &to.join(e.file_name()))?;
        }
        return Ok(());
    }
    if !to.exists() {
        std::fs::create_dir_all(to.parent().unwrap_or(to))?;
        crate::files::copy_atomic(from, to)?;
    }
    Ok(())
}

// ponytail: Claude shortens and hashes very long folder names (200+ chars); those don't resume.
fn claude_slug(cwd: &Path) -> String {
    cwd.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// Newest `<id>.jsonl` directly in the project folder, with its `<id>/` folder if there is one.
fn claude(config: &Path, cwd: &Path) -> Option<Session> {
    let project = Path::new("projects").join(claude_slug(cwd));
    let modified = |p: &PathBuf| p.metadata().and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
    let files = std::fs::read_dir(config.join(&project)).ok()?.flatten().map(|e| e.path());
    let newest = files.filter(|p| p.extension().is_some_and(|x| x == "jsonl")).max_by_key(modified)?;
    let id = newest.file_stem()?.to_string_lossy().to_string();
    let mut files = vec![project.join(format!("{id}.jsonl"))];
    if config.join(&project).join(&id).is_dir() {
        files.push(project.join(&id));
    }
    Some(Session { id, files })
}

/// Rollouts newest first (their paths sort by date and time), the first one started in `cwd`.
fn codex(home: &Path, cwd: &Path) -> Option<Session> {
    let mut files = vec![];
    jsonl_files(&home.join("sessions"), &mut files);
    files.sort_unstable_by(|a, b| b.cmp(a));
    files.iter().find_map(|f| {
        let mut first = String::new();
        BufReader::new(std::fs::File::open(f).ok()?).read_line(&mut first).ok()?;
        let meta: serde_json::Value = serde_json::from_str(&first).ok()?;
        let p = &meta["payload"];
        if meta["type"] != "session_meta" || !same_dir(Path::new(p["cwd"].as_str()?), cwd) {
            return None;
        }
        Some(Session { id: p["id"].as_str()?.into(), files: vec![f.strip_prefix(home).ok()?.into()] })
    })
}

fn jsonl_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_dir() {
            jsonl_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "jsonl") {
            out.push(p);
        }
    }
}

/// Newest top-level, not archived session whose folder is `cwd`.
fn opencode(db: &Path, cwd: &Path) -> Option<Session> {
    let conn = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let mut q = conn
        .prepare("SELECT id, directory FROM session WHERE parent_id IS NULL AND time_archived IS NULL ORDER BY time_updated DESC")
        .ok()?;
    let rows = q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).ok()?;
    let id = rows.flatten().find(|(_, dir)| same_dir(Path::new(dir), cwd)).map(|(id, _)| id)?;
    Some(Session { id, files: vec![] })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kaptn-sessions-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn conversation_ids() {
        assert!(valid_id("0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b") && valid_id("ses_3f2a1b"));
        assert!(!valid_id("") && !valid_id("--dangerously-skip-permissions") && !valid_id("../x") && !valid_id("a b"));
    }

    #[test]
    fn claude_folder_names() {
        assert_eq!(claude_slug(Path::new(r"C:\Users\dev\Code-projects\agents-workspace")), "C--Users-dev-Code-projects-agents-workspace");
        assert_eq!(claude_slug(Path::new("/home/a/my.app")), "-home-a-my-app");
    }

    #[test]
    fn newest_codex_session_for_a_folder() {
        let home = tmp("codex");
        let day = home.join("sessions/2026/10/15");
        std::fs::create_dir_all(&day).unwrap();
        let meta = |id: &str, cwd: &str| serde_json::json!({"type": "session_meta", "payload": {"id": id, "cwd": cwd}}).to_string() + "\n";
        std::fs::write(day.join("rollout-2026-10-15T10-00-00-a.jsonl"), meta("old", "/work/x")).unwrap();
        std::fs::write(day.join("rollout-2026-10-15T11-00-00-b.jsonl"), meta("new", "/work/x/")).unwrap();
        std::fs::write(day.join("rollout-2026-10-15T12-00-00-c.jsonl"), meta("other", "/work/y")).unwrap();
        let s = codex(&home, Path::new("/work/x")).unwrap();
        assert_eq!((s.id.as_str(), s.files[0].clone()), ("new", PathBuf::from("sessions/2026/10/15/rollout-2026-10-15T11-00-00-b.jsonl")));
        assert!(codex(&home, Path::new("/work/z")).is_none());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn copies_a_claude_conversation_from_the_agents_own_dir() {
        let (own, acct, cwd) = (tmp("own"), tmp("acct"), Path::new("/work/x"));
        let project = own.join("projects").join(claude_slug(cwd));
        std::fs::create_dir_all(project.join("s1/subagents")).unwrap();
        std::fs::write(project.join("s1.jsonl"), "{}\n").unwrap();
        std::fs::write(project.join("s1/subagents/a.jsonl"), "{}\n").unwrap();
        let src = UsageSource::ClaudeTranscripts;
        assert_eq!(last(src, &acct, &own, cwd).as_deref(), Some("s1"));
        let copied = acct.join("projects").join(claude_slug(cwd));
        assert!(copied.join("s1.jsonl").is_file() && copied.join("s1/subagents/a.jsonl").is_file());
        // The account has its own now: that one wins, nothing is copied again.
        std::fs::write(copied.join("s2.jsonl"), "{}\n").unwrap();
        assert_eq!(last(src, &acct, &own, cwd).as_deref(), Some("s2"));
        assert_eq!(last(src, &acct, &own, Path::new("/elsewhere")), None);
        assert!(exists(src, &acct, cwd, "s2") && !exists(src, &acct, cwd, "gone"));
        for d in [own, acct] {
            std::fs::remove_dir_all(d).unwrap();
        }
    }
}
