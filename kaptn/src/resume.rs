//! Auto-continue: when an agent stops because its account hit a usage limit, type "continue"
//! into its pane once the limit resets (kaptn setting `auto_continue`).
use crate::pane::Pane;
use std::path::Path;

/// Margin after the reported reset, so the first request lands in the new window.
const MARGIN_SECS: i64 = 60;

pub fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

/// When `pane` (an agent that just finished) can continue, if it stopped on a usage limit.
/// Only the agent's own reported numbers count: guessing from screen text misfires on ordinary
/// replies (e.g. "add rate limiting") and on old messages still on screen.
pub fn limited_until(pane: &Pane, state_dir: &Path) -> Option<i64> {
    let (id, dir) = pane.agent.as_ref()?;
    let agent = crate::agents::agent(id)?;
    if continues_itself(&agent, dir) {
        return None; // sending "continue" as well would send it twice
    }
    // A window whose reset time has passed is stale (the limit already reset), however full it says
    // it is: counting it would re-send "continue" every time the agent stops. With several
    // exhausted windows, wait for the last reset.
    let limits = crate::usage::limits(agent.usage, dir, state_dir);
    let exhausted = limits.iter().filter(|l| l.used_percent >= 99.5).filter_map(|l| l.resets_at).filter(|at| *at > now()).max();
    exhausted.map(|at| at + MARGIN_SECS)
}

/// The agent continues by itself after a reset (e.g. Claude's autoContinueAtUsageLimit, on by default).
fn continues_itself(agent: &crate::agents::Agent, dir: &Path) -> bool {
    let Some(key) = &agent.continues_itself else { return false };
    let Some(file) = crate::config::files(agent, dir).into_iter().next() else { return true };
    let values = crate::config::read(&file).map(|(v, _)| v).unwrap_or_default();
    values.get(key).and_then(|v| v.as_bool()).unwrap_or(true)
}
