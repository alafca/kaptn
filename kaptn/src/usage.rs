//! Usage per account, read from what each agent already writes locally:
//! - Claude: transcripts `<config>/projects/**/*.jsonl` (`message.usage`), limits from `kaptn statusline`.
//! - Codex: rollouts `<CODEX_HOME>/sessions/YYYY/MM/DD/*.jsonl` (`token_count` events, with rate limits).
//! - opencode: `<data>/opencode/opencode.db`, per-session totals (no limits of its own).
use crate::agents::Store;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime};

#[derive(Serialize, Default, Clone, Copy)]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl Tokens {
    fn total(&self) -> u64 {
        self.input + self.output + self.cache_read + self.cache_write
    }

    fn add(&mut self, o: Tokens) {
        self.input += o.input;
        self.output += o.output;
        self.cache_read += o.cache_read;
        self.cache_write += o.cache_write;
    }
}

#[derive(Serialize, Clone)]
pub struct Limit {
    pub label: String,
    pub used_percent: f64,
    /// Unix seconds.
    pub resets_at: Option<i64>,
}

#[derive(Serialize, Default)]
pub struct Usage {
    /// Local day "YYYY-MM-DD" (by the asker's UTC offset) → tokens.
    pub days: BTreeMap<String, Tokens>,
    pub models: BTreeMap<String, u64>,
    pub sessions: usize,
    pub limits: Vec<Limit>,
    /// When `limits` were observed (unix seconds).
    pub limits_at: Option<i64>,
}

pub const DAYS: u64 = 30;

fn since() -> SystemTime {
    SystemTime::now() - Duration::from_secs(DAYS * 86400)
}

/// Token use and limits for an account whose config (or data) dir is `dir`, by the days of a
/// place `offset` minutes east of UTC.
pub fn read(source: Store, dir: &Path, state_dir: &Path, offset: i32) -> Usage {
    match source {
        Store::ClaudeTranscripts => claude(dir, &crate::statusline::limits_file(state_dir, dir), offset),
        Store::CodexRollouts => codex(dir, offset),
        Store::OpencodeDb => opencode(&dir.join("opencode").join("opencode.db"), offset),
        Store::Unread => Usage::default(),
    }
}

/// Only the latest limits (cheap; runs each time an agent finishes a turn, for auto-continue).
pub fn limits(source: Store, dir: &Path, state_dir: &Path) -> Vec<Limit> {
    match source {
        Store::ClaudeTranscripts => claude_limits(&crate::statusline::limits_file(state_dir, dir)).1,
        Store::CodexRollouts => codex_latest_limits(dir),
        Store::OpencodeDb => vec![], // opencode's limits are its providers'
        Store::Unread => vec![],
    }
}

/// Tokens one conversation has used so far (all of them, cache reads included, as the usage view
/// counts them): a flow's budget. 0 while it can't be found.
pub fn session_tokens(source: Store, dir: &Path, session: &str) -> u64 {
    let file = |root: PathBuf, files: &mut Vec<Seen>| jsonl_files(&root, files);
    let mut files = vec![];
    let read: fn(&Path) -> Summary = match source {
        Store::ClaudeTranscripts => {
            // `<config>/projects/<folder slug>/<session>.jsonl`
            for e in std::fs::read_dir(dir.join("projects")).into_iter().flatten().flatten() {
                let p = e.path().join(format!("{session}.jsonl"));
                if let Ok(m) = p.metadata() {
                    files.push((p, m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len()));
                }
            }
            claude_file
        }
        Store::CodexRollouts => {
            // `sessions/YYYY/MM/DD/rollout-<time>-<session>.jsonl`, of today or yesterday (a run is short).
            for t in [SystemTime::now(), SystemTime::now() - Duration::from_secs(86400)] {
                let d = chrono_day(t);
                file(dir.join("sessions").join(&d[0..4]).join(&d[5..7]).join(&d[8..10]), &mut files);
            }
            files.retain(|(p, ..)| p.file_name().is_some_and(|n| n.to_string_lossy().contains(session)));
            codex_file
        }
        Store::OpencodeDb => return opencode_session(&dir.join("opencode").join("opencode.db"), session),
        Store::Unread => return 0,
    };
    let mut seen = HashSet::new();
    cached_summaries(&files, read).iter().flat_map(|s| s.entries.iter()).filter(|e| e.id.as_ref().is_none_or(|id| seen.insert(id.clone()))).map(|e| e.tokens.total()).sum()
}

/// One opencode conversation's totals, from the same per-session table (nothing else is read).
fn opencode_session(db: &Path, session: &str) -> u64 {
    let Ok(conn) = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) else { return 0 };
    conn.query_row(
        "SELECT COALESCE(tokens_input, 0) + COALESCE(tokens_output, 0) + COALESCE(tokens_reasoning, 0) + COALESCE(tokens_cache_read, 0) + COALESCE(tokens_cache_write, 0) FROM session WHERE id = ?1",
        [session],
        |r| r.get::<_, i64>(0),
    )
    .map_or(0, |t| t.max(0) as u64)
}

/// A transcript file as last seen: where, when it was modified, how big.
type Seen = (PathBuf, SystemTime, u64);

/// `*.jsonl` under `dir` modified in the last DAYS days. `DirEntry` metadata is free on Windows.
fn jsonl_files(dir: &Path, out: &mut Vec<Seen>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(meta) = e.metadata() else { continue };
        if meta.is_dir() {
            jsonl_files(&e.path(), out);
        } else if let Some(t) = meta.modified().ok().filter(|t| *t >= since() && e.path().extension().is_some_and(|x| x == "jsonl")) {
            out.push((e.path(), t, meta.len()));
        }
    }
}

/// One counted message of a transcript.
struct Entry {
    /// Claude logs a streamed message more than once; its id counts it once.
    id: Option<String>,
    /// Unix seconds (its day depends on who asks: `add_up`).
    at: i64,
    tokens: Tokens,
    model: Option<String>,
}

/// What one transcript file holds, read once: the usage view opens often, and most files are old
/// and never change again.
#[derive(Default)]
struct Summary {
    entries: Vec<Entry>,
    /// Codex: the newest rate limits in it, with their timestamp.
    limits: Option<(String, serde_json::Value)>,
}

/// Each file's summary, with the modified time and size it was read at.
type Summaries = HashMap<PathBuf, (SystemTime, u64, Arc<Summary>)>;
static SUMMARIES: LazyLock<Mutex<Summaries>> = LazyLock::new(Default::default);

/// The files' summaries: from the cache when a file is unchanged (same modified time and size), else
/// read with `read`. Files under `root` that are gone (or older than DAYS) leave the cache.
fn summaries(root: &Path, files: &[Seen], read: fn(&Path) -> Summary) -> Vec<Arc<Summary>> {
    let out = cached_summaries(files, read);
    SUMMARIES.lock().unwrap().retain(|p, _| !p.starts_with(root) || files.iter().any(|(f, ..)| f == p));
    out
}

/// The files' summaries, from the cache when a file is unchanged; nothing leaves the cache.
fn cached_summaries(files: &[Seen], read: fn(&Path) -> Summary) -> Vec<Arc<Summary>> {
    let cached = |p: &Path, t: SystemTime, len: u64| {
        let c = SUMMARIES.lock().unwrap();
        c.get(p).filter(|(ct, clen, _)| (*ct, *clen) == (t, len)).map(|(_, _, s)| s.clone())
    };
    files
        .iter()
        .map(|(p, t, len)| {
            cached(p, *t, *len).unwrap_or_else(|| {
                let s = Arc::new(read(p));
                SUMMARIES.lock().unwrap().insert(p.clone(), (*t, *len, s.clone()));
                s
            })
        })
        .collect()
}

/// Lines of a JSONL file that contain one of `needles`, parsed. Transcripts are mostly huge tool
/// output; checking the raw text first skips parsing almost all of it.
fn lines<'a>(p: &Path, needles: &'a [&'a str]) -> impl Iterator<Item = serde_json::Value> + 'a {
    let f = std::fs::File::open(p).ok();
    f.into_iter()
        .flat_map(|f| BufReader::new(f).lines().map_while(Result::ok))
        .filter(move |l| needles.iter().any(|n| l.contains(n)))
        .filter_map(|l| serde_json::from_str(&l).ok())
}

fn at(ts: &serde_json::Value) -> Option<i64> {
    parse_unix(ts.as_str()?)
}

fn n(v: &serde_json::Value, k: &str) -> u64 {
    v.get(k).and_then(|x| x.as_u64()).unwrap_or(0)
}

/// Adds up the entries of the last DAYS days (`offset`'s), each message id once.
fn add_up(summaries: &[Arc<Summary>], offset: i32) -> Usage {
    let mut u = Usage::default();
    let cutoff = local_day(unix(since()), offset);
    let mut seen = HashSet::new();
    for s in summaries {
        let mut counted = false;
        for e in &s.entries {
            let day = local_day(e.at, offset);
            if day < cutoff || e.id.as_ref().is_some_and(|id| !seen.insert(id)) {
                continue;
            }
            u.days.entry(day).or_default().add(e.tokens);
            if let Some(m) = &e.model {
                *u.models.entry(m.clone()).or_default() += e.tokens.total();
            }
            counted = true;
        }
        u.sessions += counted as usize;
    }
    u
}

/// `config`: the account's Claude config dir; `limits_file`: what `kaptn statusline` saved for it.
fn claude(config: &Path, limits_file: &Path, offset: i32) -> Usage {
    let root = config.join("projects");
    let mut files = vec![];
    jsonl_files(&root, &mut files);
    let mut u = add_up(&summaries(&root, &files, claude_file), offset);
    (u.limits_at, u.limits) = claude_limits(limits_file);
    u
}

fn claude_file(f: &Path) -> Summary {
    let entries = lines(f, &["\"usage\""])
        .filter_map(|v| {
            let usage = v.pointer("/message/usage")?;
            let tokens = Tokens {
                input: n(usage, "input_tokens"),
                output: n(usage, "output_tokens"),
                cache_read: n(usage, "cache_read_input_tokens"),
                cache_write: n(usage, "cache_creation_input_tokens"),
            };
            let id = v.pointer("/message/id").and_then(|x| x.as_str()).filter(|s| !s.is_empty()).map(String::from);
            let model = v.pointer("/message/model").and_then(|x| x.as_str()).map(String::from);
            Some(Entry { id, at: at(&v["timestamp"])?, tokens, model })
        })
        .collect();
    Summary { entries, limits: None }
}

/// What `kaptn statusline` recorded: when, and Claude's windows.
fn claude_limits(file: &Path) -> (Option<i64>, Vec<Limit>) {
    let Some(v) = crate::files::read_json::<serde_json::Value>(file) else { return (None, vec![]) };
    let limits = [("five_hour", "Session (5h)"), ("seven_day", "Weekly (all models)")]
        .into_iter()
        .filter_map(|(key, label)| {
            let l = v.pointer(&format!("/rate_limits/{key}"))?;
            Some(Limit { label: label.into(), used_percent: l["used_percentage"].as_f64().unwrap_or(0.0), resets_at: l["resets_at"].as_i64() })
        })
        .collect();
    (v["at"].as_i64(), limits)
}

/// `db`: opencode's `<data>/opencode/opencode.db`. Reads only the per-session totals table
/// (the same database holds credentials; those tables are never touched).
fn opencode(db: &Path, offset: i32) -> Usage {
    let mut u = Usage::default();
    let Ok(conn) = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) else { return u };
    let since_ms = since().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_millis() as i64;
    let rows = conn
        .prepare(
            "SELECT time_created, model, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write \
             FROM session WHERE time_created >= ?1",
        )
        .and_then(|mut q| {
            q.query_map([since_ms], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    [r.get::<_, Option<i64>>(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?].map(|x| x.unwrap_or(0).max(0) as u64),
                ))
            })?
            .collect::<Result<Vec<_>, _>>()
        });
    for (created, model, [input, output, reasoning, cache_read, cache_write]) in rows.unwrap_or_default() {
        // ponytail: a session's tokens count on the day it started.
        let t = Tokens { input, output: output + reasoning, cache_read, cache_write };
        u.days.entry(local_day(created / 1000, offset)).or_default().add(t);
        let m = model.and_then(|m| serde_json::from_str::<serde_json::Value>(&m).ok()).and_then(|m| m["id"].as_str().map(String::from));
        *u.models.entry(m.unwrap_or_else(|| "unknown".into())).or_default() += t.total();
        u.sessions += 1;
    }
    u
}

/// `home`: the account's CODEX_HOME.
fn codex(home: &Path, offset: i32) -> Usage {
    let root = home.join("sessions");
    let mut files = vec![];
    jsonl_files(&root, &mut files);
    let summaries = summaries(&root, &files, codex_file);
    let mut u = add_up(&summaries, offset);
    let latest = summaries.iter().filter_map(|s| s.limits.as_ref()).max_by(|a, b| a.0.cmp(&b.0));
    if let Some((ts, rl)) = latest {
        u.limits_at = parse_unix(ts);
        u.limits = codex_limits(rl);
    }
    u
}

fn codex_file(f: &Path) -> Summary {
    let mut s = Summary::default();
    let mut model = None;
    // Models come from turn_context lines, tokens and limits from token_count events.
    for v in lines(f, &["token_count", "turn_context"]) {
        let p = &v["payload"];
        if let Some(m) = p.get("model").and_then(|x| x.as_str()) {
            model = Some(m.to_string());
        }
        if p["type"] != "token_count" {
            continue;
        }
        let ts = v["timestamp"].as_str().unwrap_or_default().to_string();
        if let (Some(tokens), Some(at)) = (p.pointer("/info/last_token_usage").map(codex_tokens), at(&v["timestamp"])) {
            s.entries.push(Entry { id: None, at, tokens, model: model.clone() });
        }
        if p["rate_limits"].is_object() && s.limits.as_ref().is_none_or(|(t, _)| ts > *t) {
            s.limits = Some((ts, p["rate_limits"].clone()));
        }
    }
    s
}

/// The rate limits in the newest rollout of `home`, looking only at today's and yesterday's folders
/// (`sessions/YYYY/MM/DD`): this runs each time a Codex turn ends.
fn codex_latest_limits(home: &Path) -> Vec<Limit> {
    let now = SystemTime::now();
    let mut files = vec![];
    for t in [now, now - Duration::from_secs(86400)] {
        let d = chrono_day(t); // YYYY-MM-DD
        jsonl_files(&home.join("sessions").join(&d[0..4]).join(&d[5..7]).join(&d[8..10]), &mut files);
    }
    let newest = files.into_iter().max_by_key(|(_, t, _)| *t);
    let last = newest.and_then(|(f, ..)| lines(&f, &["rate_limits"]).filter(|v| v["payload"]["rate_limits"].is_object()).last());
    last.map(|v| codex_limits(&v["payload"]["rate_limits"])).unwrap_or_default()
}

/// Codex's `rate_limits` object → its windows (primary, then secondary when present).
fn codex_limits(rl: &serde_json::Value) -> Vec<Limit> {
    ["primary", "secondary"]
        .iter()
        .map(|k| &rl[*k])
        .filter(|l| l.is_object())
        .map(|l| Limit {
            label: window_label(l["window_minutes"].as_u64().unwrap_or(0)),
            used_percent: l["used_percent"].as_f64().unwrap_or(0.0),
            resets_at: l["resets_at"].as_i64(),
        })
        .collect()
}

fn codex_tokens(last: &serde_json::Value) -> Tokens {
    let cached = n(last, "cached_input_tokens");
    Tokens {
        input: n(last, "input_tokens").saturating_sub(cached), // Codex's input includes the cached part
        output: n(last, "output_tokens"),
        cache_read: cached,
        cache_write: 0,
    }
}

/// Display name of a Codex limit window, from its length.
fn window_label(mins: u64) -> String {
    match mins {
        300 => "Session (5h)".into(),
        10080 => "Weekly".into(),
        m if m >= 1440 && m % 1440 == 0 => format!("{}-day window", m / 1440),
        m if m >= 60 => format!("{}-hour window", m / 60),
        m => format!("{m}-minute window"),
    }
}

fn unix(t: SystemTime) -> i64 {
    t.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

/// The day "YYYY-MM-DD" a unix time falls on, `offset` minutes east of UTC.
/// ponytail: today's offset for all DAYS days, so across a summer-time change an hour's use can
/// land on the day beside; per-day offsets from the window if that ever matters.
fn local_day(unix: i64, offset: i32) -> String {
    chrono_day(SystemTime::UNIX_EPOCH + Duration::from_secs((unix + offset as i64 * 60).max(0) as u64))
}

/// "YYYY-MM-DD" for a time (UTC), without a date crate.
fn chrono_day(t: SystemTime) -> String {
    let days = t.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_secs() / 86400;
    // Civil-from-days (Howard Hinnant's algorithm).
    let z = days as i64 + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + (m <= 2) as i64;
    format!("{y:04}-{m:02}-{d:02}")
}

/// Unix seconds from an RFC 3339 timestamp ("2026-10-15T14:03:22.123Z"), UTC only.
fn parse_unix(ts: &str) -> Option<i64> {
    let (y, m, d) = (ts.get(0..4)?.parse::<i64>().ok()?, ts.get(5..7)?.parse::<i64>().ok()?, ts.get(8..10)?.parse::<i64>().ok()?);
    let (hh, mm, ss) = (ts.get(11..13)?.parse::<i64>().ok()?, ts.get(14..16)?.parse::<i64>().ok()?, ts.get(17..19)?.parse::<i64>().ok()?);
    // Days-from-civil (inverse of the above).
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146097 + doe - 719468) * 86400 + hh * 3600 + mm * 60 + ss)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_and_windows() {
        assert_eq!(chrono_day(SystemTime::UNIX_EPOCH + Duration::from_secs(1_792_020_000)), "2026-10-14");
        assert_eq!(parse_unix("2026-10-14T23:20:00.5Z"), Some(1_792_020_000));
        assert_eq!(local_day(1_792_020_000, 0), "2026-10-14");
        assert_eq!(local_day(1_792_020_000, 60), "2026-10-15", "23:20 UTC is past midnight an hour east");
        assert_eq!(local_day(1_792_020_000, -330), "2026-10-14");
        assert_eq!(window_label(300), "Session (5h)");
        assert_eq!(window_label(10080), "Weekly");
        assert_eq!(window_label(43200), "30-day window");
    }

    #[test]
    fn transcripts_are_read_once_until_they_change() {
        let dir = std::env::temp_dir().join(format!("kaptn-usage-{}", std::process::id()));
        let project = dir.join("projects/p");
        std::fs::create_dir_all(&project).unwrap();
        let today = chrono_day(SystemTime::now());
        let line = |id: &str, out: u64| serde_json::json!({"timestamp": format!("{today}T10:00:00Z"), "message": {"id": id, "model": "m", "usage": {"input_tokens": 1, "output_tokens": out}}}).to_string() + "
";
        std::fs::write(project.join("a.jsonl"), line("m1", 10) + &line("m1", 10)).unwrap();
        std::fs::write(project.join("b.jsonl"), line("m1", 10)).unwrap();
        let total = |u: &Usage| u.days.values().map(Tokens::total).sum::<u64>();
        let u = claude(&dir, &dir.join("no-limits.json"), 0);
        assert_eq!((total(&u), u.sessions), (11, 1), "a message counts once, wherever it's logged");
        std::fs::write(project.join("a.jsonl"), line("m1", 10) + &line("m2", 5)).unwrap();
        assert_eq!(total(&claude(&dir, &dir.join("no-limits.json"), 0)), 17, "a changed file is read again");
        std::fs::remove_file(project.join("b.jsonl")).unwrap();
        claude(&dir, &dir.join("no-limits.json"), 0);
        assert!(!SUMMARIES.lock().unwrap().keys().any(|p| p.ends_with("b.jsonl")), "a gone file leaves the cache");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
