//! The newest conversation an agent has for a folder, so a new pane can pick it up again.
//! Read from where each agent keeps its sessions (the same places usage is read from):
//! - Claude: `<config>/projects/<folder with every non-alphanumeric char as '-'>/<session id>.jsonl`
//! - Codex: `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`, whose first line names its `cwd` and `id`
//! - opencode: the `session` table of `<data>/opencode/opencode.db` (read-only; only that table)
use crate::agents::UsageSource;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// The id of the newest session `dir` (the account's config dir) has for `cwd`.
pub fn last(source: UsageSource, dir: &Path, cwd: &Path) -> Option<String> {
    match source {
        UsageSource::ClaudeTranscripts => claude(&dir.join("projects").join(claude_slug(cwd))),
        UsageSource::CodexRollouts => codex(&dir.join("sessions"), cwd),
        UsageSource::OpencodeDb => opencode(&dir.join("opencode").join("opencode.db"), cwd),
    }
}

/// Folders compare as the OS does: case-insensitive on Windows, trailing separator ignored.
pub fn same_dir(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        let s = p.to_string_lossy().trim_end_matches(['/', '\\']).to_string();
        if cfg!(windows) { s.replace('/', "\\").to_lowercase() } else { s }
    };
    norm(a) == norm(b)
}

// ponytail: Claude shortens and hashes very long folder names (200+ chars); those don't resume.
fn claude_slug(cwd: &Path) -> String {
    cwd.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// Newest `<id>.jsonl` directly in the project folder (subfolders hold subagent transcripts).
fn claude(project: &Path) -> Option<String> {
    let modified = |p: &PathBuf| p.metadata().and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
    let files = std::fs::read_dir(project).ok()?.flatten().map(|e| e.path());
    let newest = files.filter(|p| p.extension().is_some_and(|x| x == "jsonl")).max_by_key(modified)?;
    Some(newest.file_stem()?.to_string_lossy().into())
}

/// Rollouts newest first (their paths sort by date and time), the first one started in `cwd`.
fn codex(sessions: &Path, cwd: &Path) -> Option<String> {
    let mut files = vec![];
    jsonl_files(sessions, &mut files);
    files.sort_unstable_by(|a, b| b.cmp(a));
    files.iter().find_map(|f| {
        let mut first = String::new();
        BufReader::new(std::fs::File::open(f).ok()?).read_line(&mut first).ok()?;
        let meta: serde_json::Value = serde_json::from_str(&first).ok()?;
        let p = &meta["payload"];
        let here = meta["type"] == "session_meta" && same_dir(Path::new(p["cwd"].as_str()?), cwd);
        here.then(|| p["id"].as_str().map(String::from)).flatten()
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
fn opencode(db: &Path, cwd: &Path) -> Option<String> {
    let conn = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let mut q = conn
        .prepare("SELECT id, directory FROM session WHERE parent_id IS NULL AND time_archived IS NULL ORDER BY time_updated DESC")
        .ok()?;
    let rows = q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).ok()?;
    rows.flatten().find(|(_, dir)| same_dir(Path::new(dir), cwd)).map(|(id, _)| id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_folder_names() {
        assert_eq!(claude_slug(Path::new(r"C:\Users\dev\Code-projects\agents-workspace")), "C--Users-dev-Code-projects-agents-workspace");
        assert_eq!(claude_slug(Path::new("/home/a/my.app")), "-home-a-my-app");
    }

    #[test]
    fn newest_session_for_a_folder() {
        let tmp = std::env::temp_dir().join(format!("kaptn-sessions-{}", std::process::id()));
        let day = tmp.join("sessions/2026/10/15");
        std::fs::create_dir_all(&day).unwrap();
        let meta = |id: &str, cwd: &str| serde_json::json!({"type": "session_meta", "payload": {"id": id, "cwd": cwd}}).to_string() + "\n";
        std::fs::write(day.join("rollout-2026-10-15T10-00-00-a.jsonl"), meta("old", "/work/x")).unwrap();
        std::fs::write(day.join("rollout-2026-10-15T11-00-00-b.jsonl"), meta("new", "/work/x/")).unwrap();
        std::fs::write(day.join("rollout-2026-10-15T12-00-00-c.jsonl"), meta("other", "/work/y")).unwrap();
        assert_eq!(codex(&tmp.join("sessions"), Path::new("/work/x")).as_deref(), Some("new"));
        assert_eq!(codex(&tmp.join("sessions"), Path::new("/work/z")), None);
        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
