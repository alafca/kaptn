//! Watches: the user's standing instructions for the Captain ("tell me when the in2ai PRs get
//! reviews", "every morning at 9, what needs doing"). Each runs on its schedule as a Captain turn in
//! a chat of its own; the Captain calls `kaptn alert` when something is worth telling. Set up from
//! the chat (`kaptn watch add`), paused or deleted on Home.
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
    /// Its own chat, once it has run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<u64>,
    #[serde(default)]
    pub paused: bool,
    /// When it last ran (unix ms); made, the time it was made: its first run is the next one due.
    pub last: i64,
}

/// ponytail: no watch runs more often than this, so watches can't burn the Captain's usage.
pub const MIN_EVERY: u32 = 10;

/// One change to `watches.json` at a time.
static CHANGING: Mutex<()> = Mutex::new(());

fn file() -> PathBuf {
    crate::state_dir().join("watches.json")
}

pub fn list() -> Vec<Watch> {
    crate::files::read_json(&file()).unwrap_or_default()
}

/// A new watch: every `every` minutes, or daily at `at` ("HH:MM", the user's time).
pub fn add(st: &St, text: &str, every: Option<u32>, at: Option<&str>) -> anyhow::Result<Watch> {
    let text = text.trim();
    anyhow::ensure!(!text.is_empty(), "what should the watch do?");
    let at = at.map(minute_of).transpose()?;
    anyhow::ensure!(every.is_some() != at.is_some(), "give a watch --every or --at, one of them");
    anyhow::ensure!(every.is_none_or(|m| m >= MIN_EVERY), "a watch runs at most every {MIN_EVERY} minutes");
    let mut made = None;
    change(st, |all| {
        let w = Watch { id: all.iter().map(|w| w.id).max().unwrap_or(0) + 1, text: text.into(), every, at, thread: None, paused: false, last: crate::resume::now_ms() };
        made = Some(w.clone());
        all.push(w);
    });
    Ok(made.unwrap())
}

/// Pauses or resumes watch `id`, or deletes it (its chat stays).
pub fn set(st: &St, id: u64, paused: Option<bool>, remove: bool) -> anyhow::Result<()> {
    let mut found = false;
    change(st, |all| {
        found = all.iter().any(|w| w.id == id);
        all.retain(|w| !(remove && w.id == id));
        all.iter_mut().filter(|w| w.id == id).for_each(|w| w.paused = paused.unwrap_or(w.paused));
    });
    anyhow::ensure!(found, "no watch {id}");
    Ok(())
}

fn change(st: &St, f: impl FnOnce(&mut Vec<Watch>)) {
    let _one = CHANGING.lock().unwrap();
    let mut all = list();
    f(&mut all);
    crate::files::write_json(&file(), &all, "watches");
    st.emit(0, &Msg::Watches { watches: all });
}

/// "09:00" → 540.
fn minute_of(hhmm: &str) -> anyhow::Result<u32> {
    let bad = || anyhow::anyhow!("--at {hhmm}: like 09:00");
    let (h, m) = hhmm.trim().split_once(':').ok_or_else(bad)?;
    let (h, m): (u32, u32) = (h.parse().map_err(|_| bad())?, m.parse().map_err(|_| bad())?);
    anyhow::ensure!(h < 24 && m < 60, bad());
    Ok(h * 60 + m)
}

/// Whether `w` is due at `now` (unix ms), the user's clock `offset` minutes east of UTC.
fn due(w: &Watch, now: i64, offset: i32) -> bool {
    const DAY: i64 = 86_400_000;
    if let Some(every) = w.every {
        return now - w.last >= every as i64 * 60_000;
    }
    let Some(at) = w.at else { return false };
    let shift = offset as i64 * 60_000;
    // Today's `at`, in UTC.
    let today = (now + shift).div_euclid(DAY) * DAY + at as i64 * 60_000 - shift;
    now >= today && w.last < today
}

/// Every minute: the watches that are due run, each as a turn in its chat (not while that chat is
/// on a turn, nor while the Captain's account is nearly out of usage: they run once it isn't).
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
        if captain_nearly_out(&st) {
            return;
        }
        for w in due {
            match crate::captain::watch_turn(&st, w.thread, &format!("Watch: {}", w.text), told(&w)) {
                Ok(thread) => change(&st, |all| all.iter_mut().filter(|x| x.id == w.id).for_each(|x| (x.thread, x.last) = (Some(thread), now))),
                Err(e) => eprintln!("watch {}: {e}", w.id),
            }
        }
    });
}

/// What the Captain is told when watch `w` runs.
fn told(w: &Watch) -> String {
    let when = match (w.every, w.at) {
        (Some(m), _) => format!("every {m} minutes"),
        (_, Some(at)) => format!("each day at {:02}:{:02}", at / 60, at % 60),
        _ => String::new(),
    };
    format!(
        "[kaptn watch {}] {}\n\nOne of the user's watches, run on its schedule ({when}); the user isn't here. Look into it. If something is worth telling them, say it in one line with `kaptn alert \"<what>\"`; otherwise end your turn quietly. Start agents only if the watch asks for it.",
        w.id, w.text
    )
}

/// Whether the Captain's account has used 90% or more of a usage limit, as its agent last said.
fn captain_nearly_out(st: &St) -> bool {
    let s = st.settings.lock().unwrap().clone();
    let Some(agent) = crate::agents::agent(&s.captain_agent) else { return false };
    let account = s.captain(&agent.id).account;
    let dir = st.accounts.list().into_iter().find(|a| a.id == account).map_or_else(|| crate::agents::expand(&agent.default_dir), |a| st.accounts.resolved_dir(agent, &a));
    crate::usage::limits(agent.store, &dir, &crate::state_dir()).iter().any(|l| l.used_percent >= 90.0)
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
        assert!(!due(&watch(None, Some(540), day10 + 7 * h), day10 + 8 * h, 120), "ran today already");
        assert!(!due(&watch(None, Some(540), day10 + 8 * h), day10 + 9 * h, 120), "made after 09:00: tomorrow's");
        assert_eq!((minute_of("09:00").unwrap(), minute_of(" 23:59").unwrap()), (540, 1439));
        assert!(minute_of("9").is_err() && minute_of("24:00").is_err() && minute_of("ab:00").is_err());
    }
}
