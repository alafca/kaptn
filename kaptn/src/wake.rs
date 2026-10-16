//! A helper's news for the agent that started it: it finished, it needs the user, or it ended on its
//! own. An orchestrator that ended its turn meanwhile (it told the user a helper is asking something,
//! or its own tool gave up on a long `kaptn pane wait`) would never hear of it; so the news is typed
//! into its pane once it's idle, and it carries on by itself. News it already got from `wait` or
//! `result` isn't repeated.
use crate::engine::St;
use crate::pane::Pane;
use crate::protocol::PaneState;
use std::time::Duration;

/// The latest news of one helper.
#[derive(Clone, Debug, PartialEq)]
pub struct News {
    /// The helper's `Pane::seq` when it happened: the parent has it once it saw that far.
    seq: u64,
    text: String,
}

/// How long the user's last keystroke in the parent's pane keeps news out (they may be typing).
const TYPING: Duration = Duration::from_secs(5);

/// The helper `p` finished or needs the user (`state`), or ended (None).
pub fn tell(st: &St, p: &Pane, state: Option<PaneState>) {
    let Some(parent) = p.parent else { return };
    let who = format!("Your helper pane {} ({})", p.id, p.title);
    let text = match state {
        Some(PaneState::Done) => format!("{who} finished: read its answer with `kaptn pane result {}`.", p.id),
        Some(PaneState::Needs) => {
            let what = p.asking().map_or_else(String::new, |a| format!(" ({a})"));
            format!("{who} needs the user{what}. Tell the user, then `kaptn pane wait {}` again.", p.id)
        }
        Some(_) => return,
        None => format!("{who} ended."),
    };
    st.news.lock().unwrap().entry(parent).or_default().insert(p.id, News { seq: p.seq(), text });
}

/// The parent has seen helper `child` as it is now (its `wait` returned, it read the `result`).
pub fn seen(st: &St, parent: u32, child: u32) {
    let seq = st.pane(child).map_or(u64::MAX, |c| c.seq());
    st.seen.lock().unwrap().insert((parent, child), seq);
}

/// Every second: types the news into each parent that can take it now, an agent that's idle (done
/// with its turn) and that the user isn't typing into. Parents that are gone drop theirs.
pub fn deliver(st: &St) {
    let parents: Vec<u32> = st.news.lock().unwrap().keys().copied().collect();
    for id in parents {
        let Some(p) = st.pane(id) else {
            st.news.lock().unwrap().remove(&id);
            continue;
        };
        let ready = p.agent.is_some() && matches!(p.state(), PaneState::Idle | PaneState::Done) && p.last_input().elapsed() > TYPING;
        if !ready {
            continue;
        }
        let news = st.news.lock().unwrap().remove(&id).unwrap_or_default();
        let seen = st.seen.lock().unwrap().clone();
        let fresh: Vec<_> = news.iter().filter(|(child, n)| seen.get(&(id, **child)).is_none_or(|&s| n.seq > s)).map(|(_, n)| n.text.as_str()).collect();
        if !fresh.is_empty() {
            p.send_text(&format!("[kaptn] {}", fresh.join("\n[kaptn] ")), true);
        }
    }
}
