//! The newest conversation an agent has for a folder, so a new pane can pick it up again; and every
//! recent one an account has, to browse and resume (`browse`).
//! Read from where each agent keeps its sessions (the same places usage is read from):
//! - Claude: `<config>/projects/<folder with every non-alphanumeric char as '-'>/<session id>.jsonl`
//!   (plus a `<session id>/` folder of subagent transcripts and tool output)
//! - Codex: `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`, whose first line names its `cwd` and `id`
//! - opencode: the `session` table of `<data>/opencode/opencode.db` (read-only; only that table)
//!
//! An account with no conversation for the folder takes the newest one from the agent's own config
//! dir (`~/.claude`, `~/.codex`: where conversations from before kaptn live), copied in. From then on
//! the two copies are separate. opencode's sessions are database rows, not files: those aren't copied.
use crate::agents::Store;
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
pub fn last(source: Store, dir: &Path, own: &Path, cwd: &Path) -> Option<String> {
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

/// Copies conversation `id` from account dir `from` into `to` (another account of the same agent),
/// replacing an older copy there: from then on it goes on in `to`. Only conversations made of files.
pub fn copy_to(source: Store, from: &Path, to: &Path, cwd: &Path, id: &str) -> anyhow::Result<()> {
    let files: Vec<PathBuf> = match source {
        Store::ClaudeTranscripts => {
            let project = Path::new("projects").join(claude_slug(cwd));
            [project.join(format!("{id}.jsonl")), project.join(id)].into_iter().filter(|f| from.join(f).exists()).collect()
        }
        Store::CodexRollouts => rollouts(from, id).into_iter().filter_map(|f| Some(f.strip_prefix(from).ok()?.into())).collect(),
        Store::OpencodeDb | Store::Unread => vec![],
    };
    anyhow::ensure!(!files.is_empty(), "conversation {id} isn't there to move");
    for f in &files {
        copy_tree(&from.join(f), &to.join(f), true)?;
    }
    Ok(())
}

/// Deletes conversation `id` of the account whose config dir is `dir`: its files (a Claude
/// transcript and its subagents' folder, in whichever project folder; a Codex rollout). opencode
/// keeps its own in a database kaptn only reads.
pub fn delete(source: Store, dir: &Path, id: &str) -> anyhow::Result<()> {
    anyhow::ensure!(valid_id(id), "not a conversation: {id}");
    let files: Vec<PathBuf> = match source {
        // Its transcript, and its subagents' folder beside it: only where the transcript is (a
        // project's other folders, `memory` say, aren't a conversation's).
        Store::ClaudeTranscripts => {
            let projects = std::fs::read_dir(dir.join("projects")).into_iter().flatten().flatten().map(|p| p.path());
            let found = projects.filter(|p| p.join(format!("{id}.jsonl")).is_file());
            found.flat_map(|p| [p.join(format!("{id}.jsonl")), p.join(id)]).filter(|f| f.exists()).collect()
        }
        // A whole id (a UUID), never a piece of one that more rollouts end with.
        Store::CodexRollouts => {
            anyhow::ensure!(id.len() >= 32, "not a Codex conversation: {id}");
            rollouts(dir, id)
        }
        Store::OpencodeDb => anyhow::bail!("opencode keeps its conversations in its own database, which kaptn only reads: delete it in opencode"),
        Store::Unread => anyhow::bail!("kaptn doesn't read this agent's conversations"),
    };
    anyhow::ensure!(!files.is_empty(), "conversation {id} isn't there any more");
    for f in files {
        if f.is_dir() { std::fs::remove_dir_all(&f) } else { std::fs::remove_file(&f) }?;
    }
    Ok(())
}

/// Whether conversation `id` is still there to resume (`dir`: the account's config dir).
pub fn exists(source: Store, dir: &Path, cwd: &Path, id: &str) -> bool {
    match source {
        Store::ClaudeTranscripts => dir.join("projects").join(claude_slug(cwd)).join(format!("{id}.jsonl")).is_file(),
        Store::CodexRollouts => !rollouts(dir, id).is_empty(),
        Store::OpencodeDb => opencode_has(&dir.join("opencode").join("opencode.db"), id),
        Store::Unread => false,
    }
}

/// The newest conversation in `cwd` updated since `since_ms` (unix ms) and not `taken` (another
/// pane's): how kaptn learns which one an opencode pane is in (Claude and Codex say so themselves,
/// in their hooks and notifications).
pub fn newest_since(source: Store, dir: &Path, cwd: &Path, since_ms: i64, taken: impl Fn(&str) -> bool) -> Option<String> {
    let Store::OpencodeDb = source else { return None };
    let db = dir.join("opencode").join("opencode.db");
    let conn = open_ro(db).ok()?;
    let mut q = conn
        .prepare("SELECT id, directory FROM session WHERE parent_id IS NULL AND time_updated >= ?1 ORDER BY time_updated DESC")
        .ok()?;
    let rows = q.query_map([since_ms], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).ok()?;
    rows.flatten().find(|(id, d)| same_dir(Path::new(d), cwd) && !taken(id)).map(|(id, _)| id)
}

/// An agent's SQLite database, only to read: it's the agent's, written while it runs.
pub(crate) fn open_ro(db: impl AsRef<Path>) -> rusqlite::Result<rusqlite::Connection> {
    rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
}

fn opencode_has(db: &Path, id: &str) -> bool {
    let Ok(conn) = open_ro(db) else { return false };
    conn.query_row("SELECT 1 FROM session WHERE id = ?1", [id], |_| Ok(())).is_ok()
}

fn find(source: Store, dir: &Path, cwd: &Path) -> Option<Session> {
    match source {
        Store::ClaudeTranscripts => claude(dir, cwd),
        Store::CodexRollouts => codex(dir, cwd),
        Store::OpencodeDb => opencode(&dir.join("opencode").join("opencode.db"), cwd),
        Store::Unread => None,
    }
}

/// A conversation to resume: its id, folder, opening message (or opencode's title), and when it
/// last changed (unix ms).
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Found {
    pub id: String,
    pub cwd: String,
    pub title: String,
    pub updated: i64,
}

/// How many conversations an account lists: its newest. ponytail: older ones aren't browsable; a
/// search over all of them (an index) if that's ever missed.
const NEWEST: usize = 200;
/// Lines of a transcript read for its folder and opening message (both come near the top), and at
/// most this many bytes of it (a line can be a whole tool output, or an image).
const HEAD: usize = 400;
const HEAD_BYTES: u64 = 1 << 20;

/// An account's newest conversations (`dir`: its config dir), newest first.
pub fn browse(source: Store, dir: &Path) -> Vec<Found> {
    match source {
        Store::ClaudeTranscripts => {
            let projects = std::fs::read_dir(dir.join("projects")).into_iter().flatten().flatten();
            let files = projects.flat_map(|p| std::fs::read_dir(p.path()).into_iter().flatten().flatten().map(|e| e.path()));
            heads(files.filter(|p| p.extension().is_some_and(|x| x == "jsonl")).collect(), claude_head)
        }
        Store::CodexRollouts => {
            let mut files = vec![];
            jsonl_files(&dir.join("sessions"), &mut files);
            heads(files, codex_head)
        }
        Store::OpencodeDb => opencode_titles(&dir.join("opencode").join("opencode.db")),
        Store::Unread => vec![],
    }
}

/// The newest NEWEST files, each read by `head` (None: not a conversation to list). Helpers kaptn
/// handed a task to aren't listed: you didn't start them.
fn heads(files: Vec<PathBuf>, head: fn(&Path) -> Option<(String, String, String)>) -> Vec<Found> {
    let ms = |t: SystemTime| t.duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    let mut dated: Vec<(i64, PathBuf)> = files.into_iter().filter_map(|p| Some((ms(p.metadata().ok()?.modified().ok()?), p))).collect();
    dated.sort_unstable_by_key(|a| std::cmp::Reverse(a.0));
    dated.truncate(NEWEST);
    let found = dated.into_iter().filter_map(|(updated, p)| remembered(&p, head).map(|(id, cwd, title)| Found { id, cwd, title, updated }));
    found.filter(|f| !f.title.starts_with(crate::prompt::HANDED)).collect()
}

/// `head` of `path`, read once: a conversation's id, folder and first message never change once
/// they're written (a file not yet one is read again next time). Home, Open recent and Conversations
/// ask for these on every open, and reading ~400 heads of up to HEAD_BYTES each took half a second.
// ponytail: grows by one small entry per conversation ever listed; cleared past 20000.
fn remembered(path: &Path, head: fn(&Path) -> Option<(String, String, String)>) -> Option<(String, String, String)> {
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};
    type Heads = HashMap<PathBuf, (String, String, String)>;
    static KNOWN: LazyLock<Mutex<Heads>> = LazyLock::new(Mutex::default);
    if let Some(h) = KNOWN.lock().unwrap().get(path) {
        return Some(h.clone());
    }
    let h = head(path)?;
    let mut known = KNOWN.lock().unwrap();
    if known.len() > 20_000 {
        known.clear();
    }
    known.insert(path.to_path_buf(), h.clone());
    Some(h)
}

/// The first HEAD lines of a JSONL file, parsed (lines that aren't JSON skipped).
fn first_lines(path: &Path) -> impl Iterator<Item = serde_json::Value> {
    let lines = std::fs::File::open(path).map(|f| BufReader::new(std::io::Read::take(f, HEAD_BYTES)).lines().take(HEAD).map_while(Result::ok));
    lines.into_iter().flatten().filter_map(|l| serde_json::from_str(&l).ok())
}

/// What a person typed, not what an agent adds to a turn (`<command-name>`, `<environment_context>`,
/// …): its first line, shortened.
fn typed(text: &str) -> Option<String> {
    let t = text.trim();
    (!t.is_empty() && !t.starts_with('<')).then(|| t.lines().next().unwrap_or(t).chars().take(160).collect())
}

/// A Claude transcript: its session id, folder, and the first message the user typed. Scripted runs
/// (`claude -p`: tools, subagents, tests) aren't conversations anyone opened.
fn claude_head(path: &Path) -> Option<(String, String, String)> {
    let (mut cwd, mut title) = (None, None);
    for v in first_lines(path) {
        if v["entrypoint"].as_str().is_some_and(|e| e.starts_with("sdk")) {
            return None;
        }
        cwd = cwd.or_else(|| v["cwd"].as_str().map(String::from));
        if title.is_none() && v["type"] == "user" && v["isMeta"] != true {
            let c = &v["message"]["content"];
            let text = c.as_str().or_else(|| c.as_array()?.iter().find(|x| x["type"] == "text")?["text"].as_str());
            title = text.and_then(typed);
        }
        if cwd.is_some() && title.is_some() {
            break;
        }
    }
    Some((path.file_stem()?.to_string_lossy().into(), cwd?, title?))
}

/// A Claude transcript nobody opened: a helper kaptn handed a task to, or a scripted run. A folder's
/// pane never picks one up (`resume_last`): it would go on with the helper's work, not yours.
fn not_yours(path: &Path) -> bool {
    for v in first_lines(path) {
        if v["entrypoint"].as_str().is_some_and(|e| e.starts_with("sdk")) {
            return true;
        }
        if v["type"] == "user" && v["isMeta"] != true {
            let c = &v["message"]["content"];
            let text = c.as_str().or_else(|| c.as_array()?.iter().find(|x| x["type"] == "text")?["text"].as_str());
            if let Some(t) = text.and_then(typed) {
                return t.starts_with(crate::prompt::HANDED);
            }
        }
    }
    false
}

/// A Codex rollout: its id and folder (its first line), and the first message the user typed.
/// `codex exec` runs are scripted, like Claude's `-p`.
fn codex_head(path: &Path) -> Option<(String, String, String)> {
    let mut lines = first_lines(path);
    let meta = lines.next().filter(|m| m["type"] == "session_meta" && m["payload"]["source"] != "exec")?;
    let p = &meta["payload"];
    let user = |v: &serde_json::Value| (v["payload"]["role"] == "user").then(|| v["payload"]["content"].as_array()?.iter().find_map(|c| typed(c["text"].as_str()?))).flatten();
    Some((p["id"].as_str()?.into(), p["cwd"].as_str()?.into(), lines.find_map(|v| user(&v))?))
}

/// opencode's own titles for its newest top-level, not archived sessions (only the session table).
fn opencode_titles(db: &Path) -> Vec<Found> {
    let Ok(conn) = open_ro(db) else { return vec![] };
    let Ok(mut q) = conn.prepare("SELECT id, directory, title, time_updated FROM session WHERE parent_id IS NULL AND time_archived IS NULL ORDER BY time_updated DESC LIMIT ?1") else { return vec![] };
    let rows = q.query_map([NEWEST as i64], |r| Ok(Found { id: r.get(0)?, cwd: r.get(1)?, title: r.get(2)?, updated: r.get(3)? }));
    rows.map(|r| r.flatten().collect()).unwrap_or_default()
}

/// Whether `id` can be a conversation id: it ends up as a command-line argument (`resume` in the
/// agent's TOML), so nothing that could read as a flag or a path. Ids from hooks, notifications and
/// `panes.json` are checked with it.
pub fn valid_id(id: &str) -> bool {
    id.len() <= 128 && id.starts_with(|c: char| c.is_ascii_alphanumeric()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Folders compare as the OS does: case-insensitive on Windows, trailing separator ignored.
pub fn same_dir(a: &Path, b: &Path) -> bool {
    norm(a) == norm(b)
}

/// `path` is `root` or inside it (as `same_dir` compares).
pub fn within(path: &Path, root: &Path) -> bool {
    let (p, r) = (norm(path), norm(root));
    let sep = if cfg!(windows) { '\\' } else { '/' };
    !r.is_empty() && (p == r || p.strip_prefix(&r).is_some_and(|rest| rest.starts_with(sep)))
}

fn norm(p: &Path) -> String {
    let s = p.to_string_lossy().trim_end_matches(['/', '\\']).to_string();
    if cfg!(windows) { s.replace('/', "\\").to_lowercase() } else { s }
}

/// Copies a file or folder tree, keeping whatever already exists at `to`. Each file is copied whole
/// or not at all (an interrupted copy would otherwise be kept as is from then on).
pub fn copy_new(from: &Path, to: &Path) -> std::io::Result<()> {
    copy_tree(from, to, false)
}

/// `copy_new`, or with `replace` each file replacing the one at `to`.
fn copy_tree(from: &Path, to: &Path, replace: bool) -> std::io::Result<()> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for e in std::fs::read_dir(from)? {
            let e = e?;
            copy_tree(&e.path(), &to.join(e.file_name()), replace)?;
        }
        return Ok(());
    }
    if replace || !to.exists() {
        std::fs::create_dir_all(to.parent().unwrap_or(to))?;
        crate::files::copy_atomic(from, to)?;
    }
    Ok(())
}

// ponytail: Claude shortens and hashes very long folder names (200+ chars); those don't resume.
pub fn claude_slug(cwd: &Path) -> String {
    cwd.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// Newest `<id>.jsonl` directly in the project folder, with its `<id>/` folder if there is one.
fn claude(config: &Path, cwd: &Path) -> Option<Session> {
    let project = Path::new("projects").join(claude_slug(cwd));
    let modified = |p: &PathBuf| p.metadata().and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
    let mut files: Vec<PathBuf> = std::fs::read_dir(config.join(&project)).ok()?.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "jsonl")).collect();
    files.sort_by_cached_key(|p| std::cmp::Reverse(modified(p)));
    // ponytail: reads the head of each newer transcript until one is yours; a folder with hundreds
    // of helpers newer than your last conversation reads that many (an index if that's ever slow).
    let newest = files.into_iter().find(|p| !not_yours(p))?;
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
        if meta["type"] != "session_meta" || p["source"] == "exec" || !same_dir(Path::new(p["cwd"].as_str()?), cwd) {
            return None;
        }
        // a helper kaptn handed a task to: not the folder's own conversation
        if codex_head(f).is_some_and(|(_, _, title)| title.starts_with(crate::prompt::HANDED)) {
            return None;
        }
        Some(Session { id: p["id"].as_str()?.into(), files: vec![f.strip_prefix(home).ok()?.into()] })
    })
}

/// Codex conversation `id`'s rollouts in account dir `dir`: `rollout-<when>-<id>.jsonl`.
fn rollouts(dir: &Path, id: &str) -> Vec<PathBuf> {
    let mut files = vec![];
    jsonl_files(&dir.join("sessions"), &mut files);
    let end = format!("-{id}");
    files.retain(|f| f.file_stem().is_some_and(|s| s.to_string_lossy().ends_with(&end)));
    files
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
    let conn = open_ro(db).ok()?;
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

    #[test]
    fn deletes_a_conversation_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("kaptn-sessions-del-{}", std::process::id()));
        let project = dir.join("projects").join("C--some-folder");
        std::fs::create_dir_all(project.join("abc").join("subagents")).unwrap();
        let other = dir.join("projects").join("C--other").join("abc");
        std::fs::create_dir_all(&other).unwrap(); // a folder of that name, but no conversation there
        for f in ["abc.jsonl", "abd.jsonl"] {
            std::fs::write(project.join(f), "{}\n").unwrap();
        }
        delete(Store::ClaudeTranscripts, &dir, "abc").unwrap();
        assert!(!project.join("abc.jsonl").exists() && !project.join("abc").exists(), "the transcript and its subagents' folder");
        assert!(project.join("abd.jsonl").exists(), "another one stays");
        assert!(other.exists(), "not a folder where its transcript isn't");
        assert!(delete(Store::ClaudeTranscripts, &dir, "abc").is_err(), "gone already");
        assert!(delete(Store::ClaudeTranscripts, &dir, "../projects").is_err(), "not a path");
        let rollouts = dir.join("sessions").join("2026").join("10");
        std::fs::create_dir_all(&rollouts).unwrap();
        let id = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000";
        std::fs::write(rollouts.join(format!("rollout-2026-10-24T10-00-00-{id}.jsonl")), "{}\n").unwrap();
        assert!(delete(Store::CodexRollouts, &dir, "eeeeffff0000").is_err(), "a piece of an id");
        delete(Store::CodexRollouts, &dir, id).unwrap();
        assert!(std::fs::read_dir(&rollouts).unwrap().next().is_none());
        assert!(delete(Store::OpencodeDb, &dir, "ses_1").is_err(), "opencode's database is only read");
        std::fs::remove_dir_all(&dir).ok();
    }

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
    fn conversations_to_browse() {
        let dir = tmp("browse");
        let project = dir.join("projects").join("C--work-x");
        std::fs::create_dir_all(&project).unwrap();
        let line = |v: serde_json::Value| v.to_string() + "\n";
        let claude = [
            line(serde_json::json!({"type": "permission-mode", "sessionId": "s1"})),
            line(serde_json::json!({"type": "user", "isMeta": true, "cwd": "C:\\work\\x", "message": {"content": "Caveat: …"}})),
            line(serde_json::json!({"type": "user", "cwd": "C:\\work\\x", "message": {"content": "<command-name>/clear</command-name>"}})),
            line(serde_json::json!({"type": "user", "cwd": "C:\\work\\x", "message": {"content": [{"type": "text", "text": "Fix the login bug\nit fails on Windows"}]}})),
        ]
        .concat();
        std::fs::write(project.join("s1.jsonl"), claude).unwrap();
        std::fs::write(project.join("empty.jsonl"), line(serde_json::json!({"type": "mode"}))).unwrap();
        let scripted = line(serde_json::json!({"type": "user", "entrypoint": "sdk-cli", "cwd": "C:\\tmp", "message": {"content": "Say hi"}}));
        std::fs::write(project.join("p.jsonl"), scripted).unwrap();
        let helper = line(serde_json::json!({"type": "user", "cwd": "C:\\work\\x", "message": {"content": crate::prompt::hand_off(&dir, 7, "x", true, &dir.join(".kaptn/out")).unwrap()}}));
        std::fs::write(project.join("h.jsonl"), helper).unwrap();
        let found = browse(Store::ClaudeTranscripts, &dir);
        assert_eq!(found.len(), 1, "a transcript with nothing typed, a scripted one, or a helper's isn't listed");
        assert_eq!((found[0].id.as_str(), found[0].cwd.as_str(), found[0].title.as_str()), ("s1", "C:\\work\\x", "Fix the login bug"));
        // Read once: a head already found isn't read again; a file that wasn't one yet is.
        std::fs::write(project.join("s1.jsonl"), line(serde_json::json!({"type": "user", "cwd": "C:\\other", "message": {"content": "Changed"}}))).unwrap();
        std::fs::write(project.join("empty.jsonl"), line(serde_json::json!({"type": "user", "cwd": "C:\\work\\x", "message": {"content": "Now typed"}}))).unwrap();
        let mut titles: Vec<_> = browse(Store::ClaudeTranscripts, &dir).into_iter().map(|f| f.title).collect();
        titles.sort();
        assert_eq!(titles, ["Fix the login bug", "Now typed"]);
        std::fs::remove_file(project.join("empty.jsonl")).unwrap();

        let day = dir.join("sessions/2026/10/19");
        std::fs::create_dir_all(&day).unwrap();
        let codex = [
            line(serde_json::json!({"type": "session_meta", "payload": {"id": "c1", "cwd": "/work/y"}})),
            line(serde_json::json!({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context>…"}]}})),
            line(serde_json::json!({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Write the README"}]}})),
        ]
        .concat();
        std::fs::write(day.join("rollout-2026-10-19T10-00-00-c1.jsonl"), codex).unwrap();
        let exec = line(serde_json::json!({"type": "session_meta", "payload": {"id": "c2", "cwd": "/tmp", "source": "exec"}})) + &line(serde_json::json!({"type": "response_item", "payload": {"role": "user", "content": [{"text": "Say hi"}]}}));
        std::fs::write(day.join("rollout-2026-10-19T11-00-00-c2.jsonl"), exec).unwrap();
        let found = browse(Store::CodexRollouts, &dir);
        assert_eq!(found.len(), 1, "a `codex exec` run isn't listed");
        assert_eq!((found[0].id.as_str(), found[0].cwd.as_str(), found[0].title.as_str()), ("c1", "/work/y", "Write the README"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_folder_continues_its_own_conversation_not_a_helpers() {
        let dir = tmp("own-not-helper");
        let cwd = Path::new("/work/x");
        let project = dir.join("projects").join(claude_slug(cwd));
        std::fs::create_dir_all(&project).unwrap();
        let line = |text: String| serde_json::json!({"type": "user", "cwd": "/work/x", "message": {"content": text}}).to_string() + "\n";
        std::fs::write(project.join("mine.jsonl"), line("Fix the login bug".into())).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(project.join("helper.jsonl"), line(crate::prompt::hand_off(&dir, 7, "x", true, &dir.join(".kaptn/out")).unwrap())).unwrap();
        assert_eq!(last(Store::ClaudeTranscripts, &dir, &dir, cwd).as_deref(), Some("mine"), "the helper's is newer, yours goes on");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_opencode_pane_learns_the_newest_conversation_no_other_pane_is_in() {
        let dir = tmp("oc-newest");
        std::fs::create_dir_all(dir.join("opencode")).unwrap();
        let db = rusqlite::Connection::open(dir.join("opencode").join("opencode.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE session (id TEXT, directory TEXT, parent_id TEXT, time_updated INTEGER);
             INSERT INTO session VALUES ('mine', '/work/x', NULL, 200), ('theirs', '/work/x', NULL, 300), ('child', '/work/x', 'mine', 400), ('else', '/work/y', NULL, 500), ('old', '/work/x', NULL, 50);",
        )
        .unwrap();
        drop(db);
        let newest = |taken: &dyn Fn(&str) -> bool| newest_since(Store::OpencodeDb, &dir, Path::new("/work/x"), 100, taken);
        assert_eq!(newest(&|_| false).as_deref(), Some("theirs"));
        assert_eq!(newest(&|s| s == "theirs").as_deref(), Some("mine"), "another pane's is skipped");
        assert_eq!(newest(&|s| s != "old").as_deref(), None, "not one from before the pane started");
        std::fs::remove_dir_all(&dir).unwrap();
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
        let src = Store::ClaudeTranscripts;
        assert_eq!(last(src, &acct, &own, cwd).as_deref(), Some("s1"));
        let copied = acct.join("projects").join(claude_slug(cwd));
        assert!(copied.join("s1.jsonl").is_file() && copied.join("s1/subagents/a.jsonl").is_file());
        // The account has its own now: that one wins, nothing is copied again.
        std::fs::write(copied.join("s2.jsonl"), "{}\n").unwrap();
        assert_eq!(last(src, &acct, &own, cwd).as_deref(), Some("s2"));
        assert_eq!(last(src, &acct, &own, Path::new("/elsewhere")), None);
        assert!(exists(src, &acct, cwd, "s2") && !exists(src, &acct, cwd, "gone"));
        // Moved on to another account, then back: the copy that went on replaces the older one.
        let other = tmp("other");
        copy_to(src, &acct, &other, cwd, "s1").unwrap();
        std::fs::write(other.join("projects").join(claude_slug(cwd)).join("s1.jsonl"), "{}
{}
").unwrap();
        copy_to(src, &other, &acct, cwd, "s1").unwrap();
        assert_eq!(std::fs::read_to_string(copied.join("s1.jsonl")).unwrap(), "{}
{}
");
        assert!(other.join("projects").join(claude_slug(cwd)).join("s1/subagents/a.jsonl").is_file());
        assert!(copy_to(src, &acct, &other, cwd, "gone").is_err());
        std::fs::remove_dir_all(other).unwrap();
        for d in [own, acct] {
            std::fs::remove_dir_all(d).unwrap();
        }
    }
}
