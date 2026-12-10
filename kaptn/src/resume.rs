//! Auto-continue: when an agent stops because its account hit a usage limit, type "continue"
//! into its pane once the limit resets (kaptn setting `auto_continue`).
use crate::pane::Pane;
use std::path::Path;

/// Margin after the reported reset, so the first request lands in the new window (60 s; tests set
/// KAPTN_LIMIT_MARGIN_SECS to wait less).
fn margin() -> i64 {
    std::env::var("KAPTN_LIMIT_MARGIN_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(60)
}

pub fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

/// Now in unix ms.
pub fn now_ms() -> i64 {
    unix_ms(std::time::SystemTime::now())
}

/// `t` in unix ms (0 before 1970).
pub fn unix_ms(t: std::time::SystemTime) -> i64 {
    t.duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// Now as the daemon's log stamps its lines: `2026-11-18 08:26:45Z` (UTC).
pub fn stamp() -> String {
    let s = now();
    let (y, m, d) = civil(s.div_euclid(86_400));
    let t = s.rem_euclid(86_400);
    format!("{y}-{m:02}-{d:02} {:02}:{:02}:{:02}Z", t / 3600, t / 60 % 60, t % 60)
}

/// The date (year, month, day) `days` days after 1970-01-01, without a date crate: Howard Hinnant's
/// civil-from-days.
pub fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// When `pane` (an agent that just finished) can continue, if it stopped on a usage limit.
/// Only the agent's own reported numbers count: guessing from screen text misfires on ordinary
/// replies (e.g. "add rate limiting") and on old messages still on screen.
pub fn limited_until(pane: &Pane, state_dir: &Path) -> Option<i64> {
    let (id, dir) = pane.agent.as_ref()?;
    let agent = crate::agents::agent(id)?;
    if continues_itself(agent, dir) {
        return None; // sending "continue" as well would send it twice
    }
    exhausted_until(pane, state_dir)
}

/// When `pane`'s account's usage is used up (a window at 99.5% or more that hasn't reset), until when,
/// by the agent's own numbers: whether or not it continues by itself after. A window whose reset
/// time has passed is stale (the limit already reset), however full it says it is: counting it would
/// re-send "continue" every time the agent stops. With several exhausted windows, the last reset.
pub fn exhausted_until(pane: &Pane, state_dir: &Path) -> Option<i64> {
    let (id, dir) = pane.agent.as_ref()?;
    exhausted(crate::agents::agent(id)?, dir, state_dir)
}

/// `exhausted_until` for an account (`dir`: its config dir), pane or not.
pub fn exhausted(agent: &crate::agents::Agent, dir: &Path, state_dir: &Path) -> Option<i64> {
    let limits = crate::usage::limits(agent.store, dir, state_dir);
    limits.iter().filter(|l| l.used_percent >= 99.5).filter_map(|l| l.resets_at).filter(|at| *at > now()).max().map(|at| at + margin())
}

/// Whether the pane's agent continues by itself after a reset; None for a pane that isn't an agent's.
pub fn continues_by_itself(pane: &Pane) -> Option<bool> {
    let (id, dir) = pane.agent.as_ref()?;
    Some(continues_itself(crate::agents::agent(id)?, dir))
}

/// The agent continues by itself after a reset (e.g. Claude's autoContinueAtUsageLimit, on by default).
fn continues_itself(agent: &crate::agents::Agent, dir: &Path) -> bool {
    let Some(key) = &agent.continues_itself else { return false };
    let Some(file) = crate::config::files(agent, dir).into_iter().next() else { return true };
    let values = crate::config::read(&file).map(|(v, _)| v).unwrap_or_default();
    values.get(key).and_then(|v| v.as_bool()).unwrap_or(true)
}
