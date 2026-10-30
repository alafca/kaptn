//! A helper's news for whoever started it: it finished, it needs the user, or it ended on its own.
//! An orchestrator that ended its turn meanwhile (it told the user a helper is asking something, or
//! its own tool gave up on a long `kaptn pane wait`) would never hear of it; so the news goes to it
//! once it's idle, and it carries on by itself: typed into its pane, or as a turn of the Captain's
//! thread (captain.rs). News it already got from `wait` or `result` isn't repeated.
use crate::engine::St;
use crate::pane::Pane;
use crate::protocol::PaneState;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

/// Who started a helper: an agent's pane, or a Captain thread.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Parent {
    Pane(u32),
    Thread(u64),
}

impl Parent {
    /// The Captain thread it is, if it's one.
    pub fn thread(self) -> Option<u64> {
        match self {
            Parent::Thread(t) => Some(t),
            Parent::Pane(_) => None,
        }
    }
}


/// A helper: a pane, or a flow run.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Debug)]
pub enum Child {
    Pane(u32),
    Run(String),
}

/// The latest news of one helper.
#[derive(Clone, Debug, PartialEq)]
pub struct News {
    /// A helper pane's `Pane::seq` when it happened: the parent has it once it saw that far.
    seq: u64,
    text: String,
}

/// How long the user's last keystroke in the parent's pane keeps news out (they may be typing).
const TYPING: Duration = Duration::from_secs(5);

/// The helper `p` is in `state` now, or ended (None): its parent's news of it. Back at work, what
/// it had of it is old.
pub fn tell(st: &St, p: &Pane, state: Option<PaneState>) {
    let Some(parent) = p.parent else { return };
    if matches!(state, Some(PaneState::Idle)) {
        return;
    }
    let who = || match crate::layout::name_of(st, p.id) {
        Some(name) => format!("Your helper \"{name}\" (pane {}, {})", p.id, p.title),
        None => format!("Your helper pane {} ({})", p.id, p.title),
    };
    let text = match state {
        Some(PaneState::Done) => Some(format!("{} finished: read its answer with `kaptn pane result {}`.", who(), p.id)),
        Some(PaneState::Needs) => {
            let what = p.asking().map_or_else(String::new, |a| format!(" ({a})"));
            Some(format!("{} needs the user{what}. Tell the user, then `kaptn pane wait {}` again.", who(), p.id))
        }
        Some(PaneState::Working | PaneState::Idle) => None,
        None => Some(format!("{} ended.", who())),
    };
    put(st, parent, Child::Pane(p.id), p.seq(), text);
}

/// News of `child` (as of its `seq`) for `parent`, in place of what it had of it; None takes that away.
pub fn put(st: &St, parent: Parent, child: Child, seq: u64, text: Option<String>) {
    set(&mut st.news.lock().unwrap(), parent, child, seq, text);
}

fn set(board: &mut Board, parent: Parent, child: Child, seq: u64, text: Option<String>) {
    match text {
        Some(text) => drop(board.entry(parent).or_default().insert(child, News { seq, text })),
        None => drop(board.get_mut(&parent).map(|n| n.remove(&child))),
    }
}

// The parent has seen helper pane `child` as it is now (its `wait` returned, it read the `result`).
pub fn seen(st: &St, parent: Parent, child: u32) {
    let seq = st.pane(child).map_or(u64::MAX, |c| c.seq());
    st.seen.lock().unwrap().insert((parent, child), seq);
}

/// Every second: the news goes to each parent that can take it now: an agent's pane that's idle
/// (done with its turn) and that the user isn't typing into, or a thread that isn't on a turn.
/// Panes that are gone drop theirs.
pub fn deliver(st: &Arc<St>) {
    let parents: Vec<Parent> = st.news.lock().unwrap().keys().copied().collect();
    for parent in parents {
        match parent {
            Parent::Pane(id) => {
                let Some(p) = st.pane(id) else {
                    st.news.lock().unwrap().remove(&parent);
                    continue;
                };
                let ready = p.agent.is_some() && matches!(p.state(), PaneState::Idle | PaneState::Done) && p.last_input().elapsed() > TYPING;
                if let Some(text) = ready.then(|| fresh(st, parent)).flatten() {
                    p.send_text(&text, true);
                }
            }
            Parent::Thread(t) => {
                // Off the tick: hearing it may start the thread's agent, and writes its log.
                if let Some(text) = (!crate::captain::busy(st, t)).then(|| fresh(st, parent)).flatten() {
                    let st = st.clone();
                    std::thread::spawn(move || crate::captain::hear(&st, t, text));
                }
            }
        }
    }
}

/// Takes `parent`'s news, but what it has seen already: a line each.
fn fresh(st: &St, parent: Parent) -> Option<String> {
    take(&mut st.news.lock().unwrap(), &st.seen.lock().unwrap(), parent)
}

/// Each parent's news, the latest of each helper.
pub type Board = HashMap<Parent, BTreeMap<Child, News>>;

fn take(news: &mut Board, seen: &HashMap<(Parent, u32), u64>, parent: Parent) -> Option<String> {
    let news = news.remove(&parent).unwrap_or_default();
    let fresh: Vec<&str> = news.iter().filter(|(child, n)| !matches!(child, Child::Pane(c) if seen.get(&(parent, *c)).is_some_and(|&s| n.seq <= s))).map(|(_, n)| n.text.as_str()).collect();
    (!fresh.is_empty()).then(|| format!("[kaptn] {}", fresh.join("\n[kaptn] ")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_thread_gets_the_latest_of_each_helper_but_what_it_saw() {
        let mut board = Board::default();
        let mut put = |parent, child, seq, text: Option<&str>| set(&mut board, parent, child, seq, text.map(String::from));
        let (thread, pane) = (Parent::Thread(7), Parent::Pane(1));
        put(thread, Child::Pane(4), 2, Some("pane 4 needs the user"));
        put(thread, Child::Pane(4), 5, Some("pane 4 finished"));
        put(thread, Child::Run("r".into()), 0, Some("flow run r is done"));
        put(thread, Child::Pane(5), 3, Some("pane 5 finished"));
        put(pane, Child::Pane(5), 3, Some("pane 5 finished"));
        // Pane 6 needed the user, then went back to work: that news is old.
        put(thread, Child::Pane(6), 1, Some("pane 6 needs the user"));
        put(thread, Child::Pane(6), 1, None);
        // The thread read pane 5's result (as far as its news); pane 1 didn't.
        let seen = HashMap::from([((thread, 5), 3)]);
        assert_eq!(take(&mut board, &seen, thread).as_deref(), Some("[kaptn] pane 4 finished\n[kaptn] flow run r is done"));
        assert_eq!(take(&mut board, &seen, thread), None, "taken once");
        assert_eq!(take(&mut board, &seen, pane).as_deref(), Some("[kaptn] pane 5 finished"));
    }
}
