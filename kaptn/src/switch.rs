//! Usage limits and accounts (settings `switch_*`): an agent that stopped because its account ran out
//! goes on with its conversation in another account of the same agent, in the same place in the
//! layout: offered (`switch_ask`), or by itself (`switch_auto`, among `switch_accounts`). With
//! `switch_prefer_first` that's always the best account with usage left, and a pane goes back to a
//! better one once it resets; without, the next one in turn. The conversation is copied over
//! (sessions.rs `copy_to`): the account it leaves keeps its copy as it was.
//! Helpers (panes an agent started) and flow nodes stay put: whoever drives them knows them by id.
use crate::agents::{self, Account, Store};
use crate::engine::St;
use crate::pane::Pane;
use crate::protocol::{Msg, PaneState, SpawnReq};
use crate::settings::Settings;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// An agent's accounts a pane may go on in, best first: `switch_accounts`, and with `all` its other
/// accounts after them (an offer can be any of them).
fn ranked(st: &St, s: &Settings, agent: &str, all: bool) -> Vec<Account> {
    let mine: Vec<_> = st.accounts.list().into_iter().filter(|a| a.agent == agent).collect();
    let mut out: Vec<_> = s.switch_accounts.iter().filter_map(|id| mine.iter().find(|a| &a.id == id).cloned()).collect();
    if all {
        out.extend(mine.into_iter().filter(|a| !s.switch_accounts.contains(&a.id)));
    }
    out
}

/// Whether the account has usage left, by its agent's last reported numbers (none reported: yes).
fn has_usage(st: &St, agent: &agents::Agent, a: &Account) -> bool {
    crate::resume::exhausted(agent, &st.accounts.resolved_dir(agent, a), &crate::state_dir()).is_none()
}

/// Whether `p` may move at all: an agent's pane the user started, in an account, outside any flow run,
/// with no helpers of its own (they know it by id), whose agent resumes conversations kept in files.
fn movable(st: &St, p: &Pane) -> Option<(&'static agents::Agent, String)> {
    let agent = agents::agent(&p.agent.as_ref()?.0)?;
    let ok = unknown_by_id(st, p) && !agent.resume.is_empty() && agent.store != Store::OpencodeDb;
    Some((agent, p.account.clone().filter(|_| ok)?))
}

/// Whether no one knows `p` by its id, so it may come back as a new pane: the user started it (not
/// an agent's pane or a Captain chat), it's outside any flow run, and it has no helpers of its own.
fn unknown_by_id(st: &St, p: &Pane) -> bool {
    let in_run = st.runs.lock().unwrap().values().any(|a| a.panes.values().any(|&id| id == p.id));
    let helped = st.all_panes().iter().any(|h| h.parent_pane() == Some(p.id));
    p.parent.is_none() && !in_run && !helped
}

/// Where `p`, its account out of usage, goes on: with `auto`, the next of `switch_accounts` in turn
/// (or the best, `switch_prefer_first`) for a pane of one of them; else (an offer) the best of all.
fn next(st: &St, s: &Settings, p: &Pane, auto: bool) -> Option<String> {
    let (agent, cur) = movable(st, p)?;
    let list = ranked(st, s, &agent.id, !auto);
    let ids: Vec<&str> = list.iter().map(|a| a.id.as_str()).collect();
    pick(&ids, &cur, auto && !s.switch_prefer_first, |i| has_usage(st, agent, &list[i])).map(|i| list[i].id.clone())
}

/// Of accounts `ids` (best first; `cur` among them, else none), the one account `cur`, out of usage,
/// goes on in: the first with usage left (`has`), or with `in_turn` the first after `cur`, round from
/// the top.
fn pick(ids: &[&str], cur: &str, in_turn: bool, has: impl Fn(usize) -> bool) -> Option<usize> {
    let at = ids.iter().position(|&i| i == cur)?;
    let start = if in_turn { at + 1 } else { 0 };
    (0..ids.len()).map(|k| (start + k) % ids.len()).find(|&i| ids[i] != cur && has(i))
}

/// A better account than `p`'s (higher in `switch_accounts`) that has usage again (`known`: what
/// this round already found out, by account).
fn better(st: &St, s: &Settings, p: &Pane, known: &mut HashMap<String, bool>) -> Option<String> {
    let (agent, cur) = movable(st, p)?;
    let list = ranked(st, s, &agent.id, false);
    let at = list.iter().position(|a| a.id == cur)?;
    list[..at].iter().find(|a| *known.entry(a.id.clone()).or_insert_with(|| has_usage(st, agent, a))).map(|a| a.id.clone())
}

/// An agent that stopped with its account out of usage: goes on in another by itself (true), or
/// offers to. False: it stays (and may get its "continue" once the limit resets).
pub fn on_limit(st: &Arc<St>, p: &Pane, s: &Settings) -> bool {
    if s.switch_auto
        && let Some(to) = next(st, s, p, true)
    {
        match go(st, p, &to, true) {
            Ok(_) => return true,
            Err(e) => eprintln!("pane {}: going on in account {to}: {e}", p.id),
        }
    }
    if s.switch_ask {
        p.set_switch(next(st, s, p, false));
    }
    false
}

/// Every minute, with `switch_prefer_first`: a pane resting (finished, untouched for a minute) in a
/// lesser account goes back to a better one that has usage again.
pub fn tick(st: &Arc<St>) {
    static LAST: AtomicI64 = AtomicI64::new(0);
    let now = crate::resume::now();
    if now - LAST.load(Ordering::Relaxed) < 60 {
        return;
    }
    LAST.store(now, Ordering::Relaxed);
    let s = st.settings.lock().unwrap().clone();
    if !(s.switch_auto && s.switch_prefer_first) {
        return;
    }
    let st = st.clone();
    std::thread::spawn(move || {
        let mut known = HashMap::new();
        for p in st.all_panes() {
            let resting = matches!(p.state(), PaneState::Done | PaneState::Idle) && p.last_input().elapsed() > Duration::from_secs(60) && p.resume_at.lock().unwrap().is_none() && p.session().is_some();
            if resting
                && let Some(to) = better(&st, &s, &p, &mut known)
                && let Err(e) = go(&st, &p, &to, false)
            {
                eprintln!("pane {}: back to account {to}: {e}", p.id);
            }
        }
    });
}

/// Goes on with `p`'s conversation in account `to`, in a new pane in `p`'s place; `go_on`: told to
/// "continue" (it stopped mid-task). The new pane's id.
pub fn go(st: &Arc<St>, p: &Pane, to: &str, go_on: bool) -> anyhow::Result<u32> {
    let (agent, _) = movable(st, p).ok_or_else(|| anyhow::anyhow!("pane {} can't move to another account", p.id))?;
    let from = p.agent.as_ref().map(|(_, dir)| dir.clone()).unwrap_or_default();
    let acct = st.accounts.get(to).filter(|a| a.agent == agent.id).ok_or_else(|| anyhow::anyhow!("no {} account {to}", agent.id))?;
    let dir = st.accounts.resolved_dir(agent, &acct);
    anyhow::ensure!(!crate::sessions::same_dir(&from, &dir), "pane {} is in that account already", p.id);
    let session = p.session().ok_or_else(|| anyhow::anyhow!("kaptn doesn't know pane {}'s conversation yet", p.id))?;
    let cwd = PathBuf::from(&*p.cwd.lock().unwrap());
    crate::sessions::copy_to(agent.store, &from, &dir, &cwd, &session)?;
    let id = respawn(st, p, Some(acct.id), Some(session), go_on)?;
    eprintln!("pane {}: its conversation goes on in pane {id}, account {to}", p.id);
    Ok(id)
}

/// Starts `p` again in its place (so an update takes effect): its agent in the same account, folder
/// and conversation; a shell, a new one in its folder. The new pane's id.
pub fn reload(st: &Arc<St>, p: &Pane) -> anyhow::Result<u32> {
    anyhow::ensure!(unknown_by_id(st, p), "pane {} can't restart: the pane, chat or flow run that drives it, or its helpers, know it by its id", p.id);
    let resumes = p.agent.as_ref().and_then(|(a, _)| agents::agent(a)).is_some_and(|a| !a.resume.is_empty());
    let session = p.session();
    // A conversation kaptn hasn't learned yet would start again blank.
    anyhow::ensure!(!resumes || session.is_some(), "kaptn doesn't know pane {}'s conversation yet: it can't restart on it", p.id);
    respawn(st, p, p.account.clone(), session.filter(|_| resumes), false)
}

/// `p`'s agent ended to restart (`Pane::restarting`): it starts again in its place, on its
/// conversation (one kaptn hasn't learned yet: as a new pane would, the folder's newest).
pub fn restarted(st: &Arc<St>, p: &Pane) -> anyhow::Result<u32> {
    anyhow::ensure!(unknown_by_id(st, p), "pane {} is known by its id", p.id);
    respawn(st, p, p.account.clone(), p.session(), false)
}

/// A new pane in `p`'s place, as `p` (its agent, folder, size, options and worktree), in `account`
/// on conversation `session`; then `p` ends.
fn respawn(st: &Arc<St>, p: &Pane, account: Option<String>, session: Option<String>, go_on: bool) -> anyhow::Result<u32> {
    let was = p.saved();
    let req = SpawnReq {
        agent: was.agent,
        account,
        cwd: Some(was.cwd),
        cols: was.cols,
        rows: was.rows,
        session,
        opts: was.opts,
        tree: was.tree.map(Box::new),
        start: was.start,
        instead: Some(p.id),
        go_on,
        ..Default::default()
    };
    match crate::engine::spawn_pane(st, req, 0) {
        Msg::Spawned(info) => {
            p.kill();
            Ok(info.id)
        }
        Msg::Error { error } => anyhow::bail!(error),
        _ => anyhow::bail!("no pane"),
    }
}

#[cfg(test)]
mod tests {
    use super::pick;

    #[test]
    fn which_account_comes_next() {
        let ids = ["a", "b", "c", "d"];
        let all = |_| true;
        assert_eq!(pick(&ids, "b", false, all), Some(0), "the best first");
        assert_eq!(pick(&ids, "b", true, all), Some(2), "in turn: the next");
        assert_eq!(pick(&ids, "d", true, all), Some(0), "in turn: round from the top");
        assert_eq!(pick(&ids, "b", true, |i| i != 2), Some(3), "the next with usage left");
        assert_eq!(pick(&ids, "a", false, |i| i == 0), None, "none left but its own");
        assert_eq!(pick(&ids, "x", false, all), None, "an account not ticked stays");
    }
}
