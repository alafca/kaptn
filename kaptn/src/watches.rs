//! Watches: the user's standing instructions for the Captain ("tell me when the in2ai PRs get
//! reviews", "every morning at 9, what needs doing"). Each runs on its schedule as a Captain turn in
//! a chat of its own (a new one each day); the Captain calls `kaptn alert` when something is worth
//! telling. Set up from the chat (`kaptn watch add`), paused or deleted on Home.
use crate::engine::St;
use crate::protocol::Msg;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Watch {
    pub id: u64,
    /// What the Captain is to do each time.
    pub text: String,
    /// Every this many minutes (`MIN_EVERY` at least); or else
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every: Option<u32>,
    /// each day at this minute of the user's day (09:00 = 540).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<u32>,
    /// Its chat, once it has run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<u64>,
    #[serde(default)]
    pub paused: bool,
    /// When it last ran (unix ms); made, the time it was made: its first run is the next one due.
    pub last: i64,
}

/// ponytail: no watch runs more often than this, so watches can't burn the Captain's usage.
pub const MIN_EVERY: u32 = 10;

/// The user's clock before any window has ever said it (`St::offset`): daily watches wait for it.
pub const UNKNOWN_OFFSET: i32 = i32::MIN;

static CHANGING: Mutex<()> = Mutex::new(());

fn file() -> PathBuf {
    crate::state_dir().join("watches.json")
}

fn clock_file() -> PathBuf {
    crate::state_dir().join("clock.json")
}

/// The user's clock as a window last said it, so daily watches run after a restart with no window
/// open.
// ponytail: across a summer-time change it's an hour off until a window opens.
pub fn saved_offset() -> i32 {
    crate::files::read_json(&clock_file()).unwrap_or(UNKNOWN_OFFSET)
}

/// A window says the user's clock (`offset` minutes east of UTC).
pub fn set_offset(st: &St, offset: i32) {
    if st.offset.swap(offset, Ordering::Relaxed) != offset {
        crate::files::write_json(&clock_file(), &offset, "the user's clock");
    }
}

pub fn list() -> Vec<Watch> {
    crate::files::read_json(&file()).unwrap_or_default()
}

/// When a watch runs, in words: "every 30 minutes", "each day at 09:00".
pub fn when(every: Option<u32>, at: Option<u32>) -> String {
    match (every, at) {
        (Some(m), _) => format!("every {m} minutes"),
        (_, Some(at)) => format!("each day at {:02}:{:02}", at / 60, at % 60),
        _ => String::new(),
    }
}

/// A new watch: every `every` minutes, or daily at minute `at` of the user's day.
pub fn add(st: &St, text: &str, every: Option<u32>, at: Option<u32>) -> anyhow::Result<Watch> {
    let text = text.trim();
    anyhow::ensure!(!text.is_empty(), "what should the watch do?");
    anyhow::ensure!(every.is_some() != at.is_some(), "give a watch --every or --at, one of them");
    anyhow::ensure!(every.is_none_or(|m| m >= MIN_EVERY), "a watch runs at most every {MIN_EVERY} minutes");
    anyhow::ensure!(at.is_none_or(|m| m < 24 * 60), "--at: a time of day, like 09:00");
    change(st, |all| {
        let w = Watch { id: crate::files::fresh_id(all.iter().map(|w| w.id).max()), text: text.into(), every, at, thread: None, paused: false, last: crate::resume::now_ms() };
        all.push(w.clone());
        w
    })
}

/// Pauses or resumes watch `id`, or deletes it (its chats stay).
pub fn set(st: &St, id: u64, paused: Option<bool>, remove: bool) -> anyhow::Result<()> {
    let found = change(st, |all| {
        let at = all.iter().position(|w| w.id == id)?;
        if remove {
            all.remove(at);
        } else if let Some(p) = paused {
            all[at].paused = p;
        }
        Some(())
    })?;
    found.ok_or_else(|| anyhow::anyhow!("no watch {id}"))
}

fn change<R>(st: &St, f: impl FnOnce(&mut Vec<Watch>) -> R) -> anyhow::Result<R> {
    let (watches, said) = crate::files::change_list(&file(), &CHANGING, f)?;
    st.emit(0, &Msg::Watches { watches });
    Ok(said)
}

/// "09:00" → 540 (`kaptn watch add --at`).
pub fn minute_of(hhmm: &str) -> Result<u32, String> {
    let bad = || format!("{hhmm}: a time of day, like 09:00");
    let (h, m) = hhmm.trim().split_once(':').ok_or_else(bad)?;
    let (h, m): (u32, u32) = (h.parse().map_err(|_| bad())?, m.parse().map_err(|_| bad())?);
    if h < 24 && m < 60 { Ok(h * 60 + m) } else { Err(bad()) }
}

const DAY: i64 = 86_400_000;

/// The user's day (a count of days) at unix ms `t`, their clock `offset` minutes east of UTC.
fn day_of(t: i64, offset: i32) -> i64 {
    (t + offset as i64 * 60_000).div_euclid(DAY)
}

/// Whether `w` is due at `now` (unix ms), the user's clock `offset` minutes east of UTC (daily ones
/// wait while it's unknown).
fn due(w: &Watch, now: i64, offset: i32) -> bool {
    if let Some(every) = w.every {
        return now - w.last >= every as i64 * 60_000;
    }
    let Some(at) = w.at.filter(|_| offset != UNKNOWN_OFFSET) else { return false };
    // Today's `at`, in UTC.
    let today = day_of(now, offset) * DAY + at as i64 * 60_000 - offset as i64 * 60_000;
    now >= today && w.last < today
}

/// Every minute: the watches that are due run, each as a turn in its chat (not while that chat is
/// on a turn, nor while the Captain's account is nearly out of usage: they run once it isn't). A
/// run counts as done once its chat is there, even if the turn then fails (it isn't retried each
/// minute).
pub fn tick(st: &Arc<St>) {
    static LAST: AtomicI64 = AtomicI64::new(0);
    let now = crate::resume::now_ms();
    if now - LAST.load(Ordering::Relaxed) < 60_000 {
        return;
    }
    LAST.store(now, Ordering::Relaxed);
    let offset = st.offset.load(Ordering::Relaxed);
    let due: Vec<Watch> = list().into_iter().filter(|w| !w.paused && due(w, now, offset) && w.thread.is_none_or(|t| !crate::captain::busy(st, t))).collect();
    if due.is_empty() {
        return;
    }
    let st = st.clone();
    std::thread::spawn(move || {
        if crate::captain::nearly_out(&st) {
            return;
        }
        let known = if offset == UNKNOWN_OFFSET { 0 } else { offset }; // unknown: UTC's days for the chats
        for w in due {
            // Today's chat, or a new one (one chat a day keeps each conversation short).
            let today = w.thread.filter(|_| day_of(w.last, known) == day_of(now, known));
            let thread = crate::captain::watch_chat(&st, today, &format!("Watch: {}", w.text));
            let ran = change(&st, |all| all.iter_mut().find(|x| x.id == w.id && !x.paused).map(|x| (x.thread, x.last) = (thread.as_ref().ok().copied().or(x.thread), now)));
            let (Ok(thread), Ok(Some(()))) = (thread, ran) else { continue };
            if let Err(e) = crate::captain::watch_turn(&st, thread, told(&w)) {
                eprintln!("watch {}: {e}", w.id);
            }
        }
    });
}

/// What the Captain is told when watch `w` runs.
fn told(w: &Watch) -> String {
    format!(
        "[kaptn watch {}] {}\n\nOne of the user's watches, run on its schedule ({}); the user isn't here. Look into it. If something is worth telling them, say it in one line with `kaptn alert \"<what>\"`; otherwise end your turn quietly. Start agents only if the watch asks for it.",
        w.id,
        w.text,
        when(w.every, w.at)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn watch(every: Option<u32>, at: Option<u32>, last: i64) -> Watch {
        Watch { id: 1, text: "x".into(), every, at, thread: None, paused: false, last }
    }

    #[test]
    fn watches_are_due_on_their_schedule() {
        let h = 3_600_000;
        assert!(!due(&watch(Some(30), None, 0), 29 * 60_000, 0) && due(&watch(Some(30), None, 0), 30 * 60_000, 0), "every 30 minutes");
        // Daily at 09:00, the user two hours east of UTC: 07:00 UTC. Day 10 at 06:00 UTC, last run day 9.
        let (day10, at9) = (10 * 24 * h, watch(None, Some(540), 9 * 24 * h + 7 * h));
        assert!(!due(&at9, day10 + 6 * h, 120), "not 09:00 there yet");
        assert!(due(&at9, day10 + 7 * h, 120), "09:00 there");
        assert!(!due(&at9, day10 + 7 * h, UNKNOWN_OFFSET), "the user's clock unknown: it waits");
        assert!(!due(&watch(None, Some(540), day10 + 7 * h), day10 + 8 * h, 120), "ran today already");
        assert!(!due(&watch(None, Some(540), day10 + 8 * h), day10 + 9 * h, 120), "made after 09:00: tomorrow's");
        assert_eq!((minute_of("09:00"), minute_of(" 23:59")), (Ok(540), Ok(1439)));
        assert!(minute_of("9").is_err() && minute_of("24:00").is_err() && minute_of("ab:00").is_err());
        assert_eq!((when(Some(30), None), when(None, Some(545))), ("every 30 minutes".into(), "each day at 09:05".into()));
    }
}
