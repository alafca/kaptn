//! Auto-continue: when an agent stops because its account hit a usage limit, type "continue"
//! into its pane once the limit resets (kaptn setting `auto_continue`).
use crate::pane::Pane;
use std::path::Path;

/// Retry interval when the screen says a limit was hit but the agent reported no reset time.
const FALLBACK_SECS: i64 = 20 * 60;
/// Margin after the reported reset, so the first request lands in the new window.
const MARGIN_SECS: i64 = 60;

pub fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

/// When `pane` (an agent that just finished) can continue, if it stopped on a usage limit.
pub fn limited_until(pane: &Pane, state_dir: &Path) -> Option<i64> {
    let (agent, config) = pane.agent.as_ref()?;
    let limits = match agent.as_str() {
        // Claude continues by itself after a limit resets (its autoContinueAtUsageLimit, on by default);
        // typing "continue" as well would send it twice.
        "claude" if claude_continues_itself(config) => return None,
        "claude" => {
            let file = crate::statusline::limits_file(state_dir, config);
            let v: serde_json::Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
            ["five_hour", "seven_day"]
                .iter()
                .filter_map(|k| v.pointer(&format!("/rate_limits/{k}")))
                .map(|l| (l["used_percentage"].as_f64().unwrap_or(0.0), l["resets_at"].as_i64()))
                .collect::<Vec<_>>()
        }
        "codex" => crate::usage::codex_latest_limits(config).into_iter().map(|l| (l.used_percent, l.resets_at)).collect(),
        _ => vec![],
    };
    // The latest window at (or past) 100% decides; with several exhausted, wait for the last reset.
    // A window whose reset time has passed is stale (the limit already reset), however full it says it is:
    // counting it would re-send "continue" every time the agent stops.
    let exhausted = limits.iter().filter(|(used, _)| *used >= 99.5).filter_map(|(_, at)| *at).filter(|at| *at > now()).max();
    if let Some(at) = exhausted {
        return Some(at + MARGIN_SECS);
    }
    // No numbers (yet), but the agent says it hit a limit: try again a bit later.
    let screen = pane.screen_text().to_lowercase();
    let says_limited = ["usage limit", "limit reached", "rate limit", "you've hit your", "you have hit your", "limit will reset"]
        .iter()
        .any(|p| screen.contains(p));
    says_limited.then(|| now() + FALLBACK_SECS)
}

fn claude_continues_itself(config: &Path) -> bool {
    let settings: Option<serde_json::Value> = std::fs::read(config.join("settings.json")).ok().and_then(|b| serde_json::from_slice(&b).ok());
    settings.and_then(|s| s["autoContinueAtUsageLimit"].as_bool()).unwrap_or(true)
}
