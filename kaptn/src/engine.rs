//! What the daemon does: its state (`St`) and the answer to every request (`dispatch`), whoever sends
//! it. Transport-free: server.rs carries requests in (WebSocket, HTTP) and answers out.
use crate::pane::{Pane, Spawn};
use crate::protocol::{AccountInfo, AccountUsage, AgentName, ConfigFile, Msg, PaneState, Req, SpawnReq, Target, TrackerInfo, WaitEnd};
use crate::settings::Settings;
use crate::wake::Parent;
use crate::worktrees::Tree;
use crate::{agents, config, prompt, resume, saved, sessions, usage};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;

pub struct St {
    pub token: String,
    /// A leaf lock: nothing else is locked while it's held (`pane`, `all_panes` copy out of it).
    pub panes: Mutex<HashMap<u32, Arc<Pane>>>,
    pub next_id: AtomicU32,
    /// Events for every connected window, as JSON, tagged with the sending connection (0 = the daemon).
    pub events: broadcast::Sender<(u64, String)>,
    pub next_conn: AtomicU64,
    /// Workspaces, tabs and split trees (layout.rs).
    pub layout: Mutex<crate::layout::Current>,
    pub accounts: agents::Accounts,
    /// Issue trackers' accounts, and which folders use which (trackers.rs).
    pub trackers: crate::trackers::Trackers,
    pub settings: Mutex<Settings>,
    /// Asks the saver thread to write `panes.json` (saved.rs).
    pub save: std::sync::mpsc::SyncSender<()>,
    /// One writer at a time for `panes.json`.
    pub writing: Mutex<()>,
    /// Panes kept in `panes.json` without running (saved.rs).
    pub held: Mutex<HashMap<u32, saved::Saved>>,
    /// The flow runs going now, by id (runner.rs).
    pub runs: Mutex<HashMap<String, crate::runner::Active>>,
    /// The user's clock, minutes east of UTC, as a window last said (watches.rs).
    pub offset: std::sync::atomic::AtomicI32,
    /// Helpers' news for the panes and Captain threads that started them (wake.rs).
    pub news: Mutex<crate::wake::Board>,
    /// How far each parent has seen each of its helper panes: (parent, helper) → the helper's seq.
    pub seen: Mutex<HashMap<(crate::wake::Parent, u32), u64>>,
    /// The Captain's threads that are going, and what they wait on the user for (captain.rs).
    pub captain: crate::captain::Captain,
}

impl St {
    pub fn auto_continue(&self) -> bool {
        self.settings.lock().unwrap().auto_continue
    }

    /// To every window but connection `from` (which has it as its reply).
    pub fn emit(&self, from: u64, m: &Msg) {
        let _ = self.events.send((from, m.to_json(None)));
    }

    pub fn pane(&self, id: u32) -> Option<Arc<Pane>> {
        self.panes.lock().unwrap().get(&id).cloned()
    }

    /// The panes, copied out of the lock: callers lock each pane's fields freely.
    pub fn all_panes(&self) -> Vec<Arc<Pane>> {
        self.panes.lock().unwrap().values().cloned().collect()
    }
}

/// A request's answer: ready now, or later (slow work, which mustn't hold up the sender's other
/// requests and terminal input).
// A reply lives only until it's sent: its size doesn't matter, boxing every one would.
#[allow(clippy::large_enum_variant)]
pub enum Answer {
    Now(Msg),
    Later(Pin<Box<dyn Future<Output = Msg> + Send>>),
}

/// Who sent a request: a window's connection (0: over HTTP), and the pane it came from when that
/// pane's own token signed it (`kaptn pane` or a hook running inside the pane); `parent`: that pane,
/// or the Captain thread whose token signed it: the parent of what it starts, and what has seen a
/// helper it waits on (wake.rs).
#[derive(Clone, Copy)]
pub struct Caller {
    pub conn: u64,
    pub pane: Option<u32>,
    pub parent: Option<crate::wake::Parent>,
}

/// What pane `p`'s agent reports (`Req::Notify`, its hooks): its state, what it asks (`question`: a
/// question of its own, see `Pane::question`), its conversation.
fn notified(st: &St, p: &Pane, state: PaneState, session: Option<&str>, reason: Option<String>, question: bool) -> Msg {
    if session.is_some_and(|s| sessions::valid_id(s) && p.set_session(s)) {
        saved::save(st);
    }
    match state {
        PaneState::Needs => p.set_needs(reason, question),
        _ => p.set_state(state),
    }
    Msg::Ok
}

/// Types `text` into pane `p` (`Req::Send`), if `by` may drive it.
fn send(st: &St, by: Caller, p: &Arc<Pane>, text: &str, enter: bool) -> Msg {
    match may_drive(st, by, p) {
        Err(e) => Msg::error(e),
        // Text typed into a question would answer it (a permission prompt takes Enter as "yes"):
        // that's the user's, from a window or a phone; not an agent's, nor a command's (`kaptn pane
        // send`, which an agent can run too).
        Ok(()) if p.state() == PaneState::Needs && (by.parent.is_some() || by.conn == 0) => Msg::error(format!("pane {} is asking the user something; it needs them, not a message", p.id)),
        Ok(()) => (p.send_text(text, enter), Msg::Ok).1,
    }
}

/// How many levels of helpers: the user's agent starts helpers, which can start their own, no deeper.
const MAX_DEPTH: usize = 2;

/// What a request belongs to, when that's the dev edition's alone (`crate::DEV`).
pub(crate) fn dev_only(req: &Req) -> Option<&'static str> {
    Some(match req {
        Req::Spawn(s) if s.worktree => "a worktree pane",
        Req::Spawn(s) if s.issue.is_some() => "working on an issue",
        Req::Changes { .. } | Req::Commits { .. } | Req::Diff { .. } => "a pane's changes",
        Req::Files { .. } | Req::FileRead { .. } | Req::FileWrite { .. } | Req::Undo { .. } | Req::OpenIn { .. } => "the files pane",
        Req::Trackers { .. } | Req::TrackerAdd { .. } | Req::TrackerRemove { .. } | Req::TrackerLink { .. } | Req::Issues { .. } | Req::MyIssues | Req::Issue { .. } => "issues",
        Req::RemoteStatus | Req::RemoteServe { .. } | Req::PairStart { .. } | Req::DeviceSet { .. } | Req::DeviceRemove { .. } | Req::DeviceMe | Req::PushKey | Req::PushSet { .. } => "remote access",
        Req::WorktreeEnd { .. } | Req::Worktrees | Req::Commit { .. } | Req::Push { .. } | Req::PrCreate { .. } | Req::Ship { .. } => "worktrees",
        Req::Finished | Req::Archive { .. } | Req::Archives | Req::Restore { .. } | Req::ArchivedRemove { .. } | Req::PrKeep { .. } => "worktrees",
        Req::Memory { .. } | Req::MemorySave { .. } => "memory",
        Req::CaptainSend { .. } | Req::CaptainStop { .. } | Req::CaptainEdit { .. } | Req::CaptainDelete { .. } | Req::CaptainRevoke { .. } | Req::Approve { .. } | Req::Plan { .. } => "the Captain",
        Req::Config { .. } | Req::SetConfig { .. } | Req::OpenConfig { .. } => "agent options",
        Req::WatchAdd { .. } | Req::WatchSet { .. } => "watches",
        Req::Roles { .. } | Req::RoleSave { .. } | Req::FlowRun { .. } | Req::FlowRuns | Req::FlowShow { .. } | Req::FlowBudget { .. } => "flows",
        Req::FlowFiles { .. } | Req::FlowGet { .. } | Req::FlowCheck { .. } | Req::FlowSave { .. } | Req::FlowRename { .. } | Req::FlowDelete { .. } => "flows",
        Req::FlowMerge { .. } | Req::FlowDecide { .. } | Req::FlowStop { .. } => "flows",
        _ => return None,
    })
}

/// The refusal of a request this edition doesn't have, if it's one.
pub(crate) fn not_here(req: &Req) -> Option<Msg> {
    dev_only(req).filter(|_| !crate::DEV).map(|what| Msg::error(format!("{what} is in kaptn's dev edition, not this one")))
}

/// Answers a request. Most are answered on the spot, in the order they come; slow ones later.
pub fn dispatch(st: &Arc<St>, req: Req, by: Caller) -> Answer {
    if let Some(no) = not_here(&req) {
        return Answer::Now(no);
    }
    let (st2, from) = (st.clone(), by.conn);
    let on_pane = |id, f: &dyn Fn(&Arc<Pane>) -> Msg| st.pane(id).map_or_else(|| Msg::error(format!("no pane {id}")), |p| f(&p));
    Answer::Now(match req {
        Req::Spawn(s) => return spawn_for(st, *s, by),
        Req::Usage { offset } => return blocking(move || usage_msg(&st2, offset)),
        Req::Projects => return blocking(move || projects_msg(&st2)),
        Req::WorkspaceOpen { path, name } => Msg::Workspace { id: crate::layout::open_workspace(st, &path, name.as_deref()) },
        Req::CaptainSend { thread, text } => return blocking(move || crate::captain::send(&st2, thread, &text).map_or_else(Msg::error, |thread| Msg::Thread { thread })),
        Req::CaptainStop { thread } => (crate::captain::stop(st, thread), Msg::Ok).1,
        Req::CaptainThreads => Msg::CaptainThreads { threads: crate::captain::listed(st) },
        Req::CaptainThread { id } => return blocking(move || crate::captain::log_of(&st2, id)),
        Req::CaptainEdit { id, title, pinned } => crate::captain::edit(st, id, title, pinned).map_or_else(Msg::error, |thread| Msg::Thread { thread }),
        Req::CaptainDelete { id } => crate::captain::delete(st, id).map_or_else(Msg::error, |()| Msg::Ok),
        Req::Approve { id, allow, always, note } => crate::captain::decide(st, id, allow, always, note),
        Req::Plan { .. } => Msg::error("only the Captain shows plans"),
        Req::Alerts => Msg::Alerts { alerts: crate::alerts::list() },
        Req::Alert { text, pane } => (crate::alerts::add(st, &text, by.parent.and_then(crate::wake::Parent::thread), pane), Msg::Ok).1,
        Req::AlertClear { id } => (crate::alerts::clear(st, id), Msg::Ok).1,
        Req::Watches => Msg::Watches { watches: crate::watches::list() },
        // The user's (a window, the Captain once they allowed it): not an agent's in a pane.
        Req::WatchAdd { .. } | Req::WatchSet { .. } if by.pane.is_some() => Msg::error("only the Captain sets up watches"),
        Req::WatchAdd { text, every, at } => crate::watches::add(st, &text, every, at).map_or_else(Msg::error, |w| Msg::Watches { watches: vec![w] }),
        Req::WatchSet { id, paused, remove } => crate::watches::set(st, id, paused, remove).map_or_else(Msg::error, |()| Msg::Ok),
        Req::Notes => Msg::Notes { notes: crate::notes::list() },
        Req::Note { note, pane } => crate::notes::read(st, note.as_deref(), pane, &by).map_or_else(Msg::error, |text| Msg::Text { text }),
        Req::NoteSet { note, pane, text, add } => return blocking(move || crate::notes::write(&st2, note.as_deref(), pane, &by, &text, add).map_or_else(Msg::error, |text| Msg::Text { text })),
        Req::Offset { offset } => (crate::watches::set_offset(st, offset), Msg::Ok).1,
        Req::CaptainRevoke { thread, kind } => (crate::captain::revoke(st, thread, kind), Msg::Ok).1,
        Req::ProjectsSave { groups } => return blocking(move || crate::projects::save(&groups).map_or_else(Msg::error, |()| projects_msg(&st2))),
        Req::Sessions => return blocking(move || sessions_msg(&st2)),
        Req::Worktrees => return blocking(move || Msg::Worktrees { worktrees: crate::worktrees::ahead(left(&st2)) }),
        Req::Diff { of } => return diff(st, of, by),
        // The user's (a window's): not an agent's in a pane.
        Req::Changes { .. } | Req::Commits { .. } | Req::Files { .. } | Req::FileRead { .. } | Req::FileWrite { .. } | Req::Undo { .. } | Req::OpenIn { .. } if by.pane.is_some() => Msg::error("that's for the user, in the window"),
        Req::Changes { of } => return blocking(move || crate::changes::changes(&st2, &of).unwrap_or_else(Msg::error)),
        Req::Commits { of } => return blocking(move || crate::changes::commits(&st2, &of).unwrap_or_else(Msg::error)),
        req @ (Req::Files { .. } | Req::FileRead { .. } | Req::FileWrite { .. } | Req::Undo { .. } | Req::OpenIn { .. }) => return blocking(move || crate::files_pane::answer(&st2, req).unwrap_or_else(Msg::error)),
        Req::WorktreeEnd { of, merge } => return blocking(move || end_tree(&st2, by, &of, merge).map_or_else(Msg::error, |()| Msg::Ok)),
        Req::Commit { of, message } => return on_tree(st, by, of, move |t| crate::ship::commit(&t, &message).map(|()| Msg::Ok)),
        Req::Push { of } => return on_tree(st, by, of, |t| crate::ship::push(&t).map(|()| Msg::Ok)),
        Req::PrCreate { of, title, body } => return on_tree(st, by, of, move |t| crate::ship::pr_create(&t, &title, &body).map(|text| Msg::Text { text })),
        Req::Ship { of } => return on_tree(st, by, of, |t| Ok(Msg::Ship(crate::ship::status(&t)))),
        Req::Finished => return blocking(move || Msg::Finished { worktrees: crate::archive::finished(&st2) }),
        Req::Archives => return blocking(|| Msg::Archives { archived: crate::archive::list() }),
        Req::Archive { of } => return blocking(move || archive_msg(&st2, by, &of)),
        Req::Restore { .. } | Req::ArchivedRemove { .. } if helper(st, by).is_some() => Msg::error("a helper can't restore or forget archived worktrees"),
        Req::Restore { at } => return blocking(move || crate::archive::restore(&st2, at, from).unwrap_or_else(Msg::error)),
        Req::ArchivedRemove { at } => return blocking(move || crate::archive::forget(at).map_or_else(Msg::error, |_| Msg::Ok)),
        Req::PrKeep { pr } => return blocking(move || crate::archive::keep(&pr).map_or_else(Msg::error, |()| Msg::Ok)),
        Req::SwitchAccount { id, account } => return switch_account(st, id, account, by),
        Req::Reload { id } => return reload(st, id, by),
        Req::Memory { cwd } => return blocking(move || Msg::Memory { files: memory_files(&st2, &cwd) }),
        Req::MemorySave { path, was, text, cwd } => return blocking(move || crate::memory::save(&memory_files(&st2, &cwd), &path, &was, &text).map_or_else(Msg::error, |()| Msg::Ok)),
        Req::Models { agent, account } => return blocking(move || models_msg(&st2, &agent, account.as_deref())),
        Req::RoleSave { name, role, to_folder, cwd } => return blocking(move || crate::roles::save(&name, &role, to_folder, &crate::flowfile::folder(&cwd)).map_or_else(Msg::error, |_| Msg::Roles { roles: crate::roles::list(&crate::flowfile::folder(&cwd)) })),
        Req::Roles { cwd } => return blocking(move || Msg::Roles { roles: crate::roles::list(&crate::flowfile::folder(&cwd)) }),
        Req::Wait { id, text, timeout } => return wait_for(st, id, text, timeout, by),
        Req::List => {
            let mut panes: Vec<_> = st.all_panes().iter().map(|p| p.info()).collect();
            panes.sort_by_key(|p| p.id);
            Msg::Panes { panes }
        }
        Req::Input { id, data } => on_pane(id, &|p| (p.input(agent_key(p, &data).as_deref().unwrap_or(&data).as_bytes()), Msg::Ok).1),
        Req::Resize { id, cols, rows } => on_pane(id, &|p| (p.resize(cols, rows), Msg::Ok).1),
        // A view (an orchestrator) is the user's: a helper can't close one.
        Req::Kill { id } if st.pane(id).is_none() && helper(st, by).is_none() && crate::layout::remove_view(st, id) => Msg::Ok,
        Req::Kill { id } => on_pane(id, &|p| may_drive(st, by, p).map_or_else(Msg::error, |()| (close(st, by, p), Msg::Ok).1)),
        Req::FlowFiles { cwd } => return blocking(move || Msg::FlowFiles { flows: crate::flowfile::list(&crate::flowfile::folder(&cwd)) }),
        Req::FlowGet { name, from, cwd } => return blocking(move || crate::flowfile::get(&name, from.as_deref(), &crate::flowfile::folder(&cwd)).map_or_else(Msg::error, |(file, flow)| Msg::FlowSource { file, flow })),
        Req::FlowCheck { flow, cwd } => return blocking(move || Msg::Checked { problems: crate::flowfile::check(&flow, &crate::flowfile::folder(&cwd)) }),
        Req::FlowRename { name, from, to, cwd } => return blocking(move || crate::flowfile::change(&name, &from, Some(&to), &crate::flowfile::folder(&cwd)).map_or_else(Msg::error, |()| Msg::Ok)),
        Req::FlowDelete { name, from, cwd } => return blocking(move || crate::flowfile::change(&name, &from, None, &crate::flowfile::folder(&cwd)).map_or_else(Msg::error, |()| Msg::Ok)),
        Req::FlowSave { name, to_folder, replace, flow, cwd } => return blocking(move || crate::flowfile::save(&name, to_folder, replace, &flow, &crate::flowfile::folder(&cwd)).map_or_else(Msg::error, |(path, problems)| Msg::FlowSaved { path, problems })),
        Req::NewView => Msg::Viewed { id: crate::layout::view_id(st) },
        Req::Send { id, text, enter } => on_pane(id, &|p| send(st, by, p, &text, enter)),
        Req::Read { id, lines } => on_pane(id, &|p| Msg::Text { text: p.text(lines.unwrap_or(200)) }),
        Req::Result { id } => on_pane(id, &|p| result(st, p, by)),
        Req::Seen { id } => on_pane(id, &|p| {
            if p.state() == PaneState::Done {
                p.set_state(PaneState::Idle);
            }
            Msg::Ok
        }),
        // Flows read and write files: on the blocking pool, not the connection's task.
        // A pane's agent may run flows, not raise their budgets or settle their merges (the user's);
        // a helper may not run one at all (its agents would be the user's own, past the helper limits).
        Req::FlowDecide { .. } | Req::FlowStop { .. } | Req::FlowBudget { .. } | Req::FlowMerge { .. } if by.pane.is_some() => Msg::error("that's for the user to decide"),
        Req::FlowRun { .. } if helper(st, by).is_some() => Msg::error("a helper can't start a flow: the agent that started it can"),
        req @ (Req::FlowRun { .. } | Req::FlowBudget { .. } | Req::FlowMerge { .. } | Req::FlowRuns | Req::FlowShow { .. } | Req::FlowDecide { .. } | Req::FlowStop { .. }) => return blocking(move || flows(&st2, req, by.parent)),
        Req::Notify { pane: id, .. } if by.pane.is_some_and(|c| c != id) => Msg::error(format!("a pane reports only its own state, not pane {id}'s")),
        Req::Notify { pane: id, state, session, reason, question } => on_pane(id, &|p| notified(st, p, state, session.as_deref(), reason.clone(), question)),
        Req::Attach { .. } => Msg::error("attach needs a window's connection"),
        Req::Agents => accounts_msg(st),
        Req::AddAccount { agent, name, existing } => match st.accounts.add(&agent, &name, existing) {
            Ok(account) => {
                st.emit(from, &accounts_msg(st));
                Msg::Account { account }
            }
            Err(e) => Msg::error(e),
        },
        Req::RemoveAccount { id } => match st.accounts.remove(&id) {
            Ok(()) => {
                st.emit(from, &accounts_msg(st));
                accounts_msg(st)
            }
            Err(e) => Msg::error(e),
        },
        // The user's to change (a window), not an agent's in a pane.
        Req::TrackerAdd { .. } | Req::TrackerRemove { .. } | Req::TrackerLink { .. } if by.pane.is_some() => Msg::error("that's the user's to change, in Settings"),
        Req::Trackers { users } => return blocking(move || trackers_msg(&st2, users)),
        Req::TrackerAdd { kind, name, host, existing } => st.trackers.add(kind, &name, &host, existing).map_or_else(Msg::error, |account| Msg::TrackerAccount { account }),
        Req::TrackerRemove { id } => st.trackers.remove(&id).map_or_else(Msg::error, |()| Msg::Ok),
        Req::TrackerLink { path, account } => return blocking(move || st2.trackers.link(Path::new(&path), account.as_deref()).map_or_else(Msg::error, |()| Msg::Ok)),
        Req::Issues { cwd, mine, search, label } => return blocking(move || st2.trackers.issues(Path::new(&cwd), mine, search.trim(), label.trim()).map_or_else(Msg::error, |(source, issues)| Msg::Issues { source, issues })),
        Req::MyIssues => {
            let folders: Vec<String> = st.layout.lock().unwrap().layout.workspaces.iter().map(|w| w.path.clone()).filter(|p| !p.is_empty()).collect();
            return blocking(move || Msg::MyIssues { issues: st2.trackers.mine(&folders), accounts: st2.trackers.list().0.len() });
        }
        Req::Issue { cwd, number } => return blocking(move || issue_msg(&st2, by, cwd, number)),
        Req::SessionDelete { .. } if by.pane.is_some() => Msg::error("only the user deletes conversations"),
        Req::SessionDelete { account, id } => return blocking(move || delete_session(&st2, &account, &id).map_or_else(Msg::error, |()| Msg::Ok)),
        Req::RemoteStatus | Req::RemoteServe { .. } | Req::PairStart { .. } | Req::DeviceSet { .. } | Req::DeviceRemove { .. } if by.pane.is_some() => Msg::error("remote access is the user's to set, in Settings"),
        Req::RemoteStatus => return blocking(move || remote_msg(&st2)),
        Req::RemoteServe { on } => {
            let port = st.settings.lock().unwrap().remote_port;
            return blocking(move || crate::remote::tailscale_serve(on, port).map_or_else(Msg::error, |()| remote_msg(&st2)));
        }
        Req::PairStart { perms } => return blocking(move || pairing_msg(&st2, perms)),
        Req::DeviceSet { id, name, perms } => device_set(st, &id, name, perms),
        Req::DeviceRemove { id } => crate::remote::remove(&id).map_or_else(Msg::error, |()| Msg::Ok),
        Req::DeviceMe | Req::PushSet { .. } => Msg::error("only a paired device asks that"),
        Req::PushKey => crate::push::public_key().map_or_else(Msg::error, |key| Msg::PushKey { key }),
        Req::Shells => return blocking(|| Msg::Shells { shells: crate::shells::installed() }),
        Req::Repos { paths } => return blocking(move || Msg::Repos { repos: paths.into_iter().filter_map(|p| Some((st2.trackers.repo(Path::new(&p))?, p)).map(|(r, p)| (p, r))).collect() }),
        Req::Reorder { .. } if by.pane.is_some() => Msg::error("the order is the user's"),
        Req::Reorder { agents, accounts } => reorder(st, from, agents, &accounts),
        Req::Config { account } => config_msg(st, &account),
        Req::SetConfig { account, file, key, value } => match config_file(st, &account, &file).and_then(|f| config::write(&f, &key, &value)) {
            Ok(()) => config_msg(st, &account),
            Err(e) => Msg::error(e),
        },
        Req::OpenConfig { account, file } => match config_file(st, &account, &file).and_then(|f| open_in_editor(&f.path)) {
            Ok(()) => Msg::Ok,
            Err(e) => Msg::error(e),
        },
        Req::OpenFolder { .. } | Req::OpenLink { .. } if by.pane.is_some() => Msg::error("a pane can't open folders or links"),
        Req::OpenFolder { path } => crate::links::open_folder(&path).map_or_else(Msg::error, |()| Msg::Ok),
        Req::OpenLink { id, target } => return open_link(st, id, target),
        Req::LinkPaths { id, paths } => {
            let Some(p) = st.pane(id) else { return Answer::Now(Msg::error(format!("no pane {id}"))) };
            let cwd = PathBuf::from(&*p.cwd.lock().unwrap());
            return blocking(move || Msg::Found { paths: crate::links::existing(&cwd, paths) });
        }
        Req::Restart if by.pane.is_some() => Msg::error("a pane can't restart kaptn"),
        Req::Restart => (crate::lifecycle::restart(), Msg::Ok).1,
        Req::Settings => Msg::Settings { settings: st.settings.lock().unwrap().clone() },
        Req::SetSetting { key, value } => set_setting(st, &key, value),
        Req::Layout => {
            let cur = st.layout.lock().unwrap();
            Msg::Layout { layout: cur.layout.clone(), rev: cur.rev }
        }
        Req::SetLayout { layout, rev } => crate::layout::set(st, layout, rev, from),
    })
}

/// A pane started for the caller: a pane's helper is placed beside it, and no deeper than
/// MAX_DEPTH; what the caller starts has it for its parent (wake.rs).
fn spawn_for(st: &Arc<St>, mut s: SpawnReq, by: Caller) -> Answer {
    if let Some(c) = by.pane {
        if ancestors(st, c).len() >= MAX_DEPTH {
            return Answer::Now(Msg::error(format!("pane {c} is a helper's helper: it can't start more panes")));
        }
        s.near = s.near.or(Some(c));
    }
    s.parent = by.parent;
    let Some(Parent::Thread(thread)) = by.parent else {
        let st = st.clone();
        return blocking(move || spawn_pane(&st, s, by.conn));
    };
    // A Captain's helper is named for its task (the user sees names, not ids), and its chat lists it.
    s.name = s.name.take().or_else(|| s.prompt.as_deref().map(task_name));
    let (st, name) = (st.clone(), s.name.clone().unwrap_or_default());
    blocking(move || {
        let m = spawn_pane(&st, s, by.conn);
        if let Msg::Spawned(info) = &m {
            crate::captain::helper_started(&st, thread, info.id, &name);
        }
        m
    })
}

/// Pane `p`'s answer, for `by`. A Captain's helper is done once its chat has it: its pane closes. One
/// stays that has a worktree of its own (its work isn't merged), that the user typed into (they took
/// it over), or whose agent kaptn reads as done only by its going quiet (it may just be pausing).
fn result(st: &St, p: &Pane, by: Caller) -> Msg {
    by.parent.inspect(|&parent| crate::wake::seen(st, parent, p.id));
    let answer = prompt::read_result(p);
    let mine = by.parent.is_some_and(|b| matches!(b, Parent::Thread(_)) && p.parent == Some(b));
    let finished = matches!(p.state(), PaneState::Done | PaneState::Idle) && !p.watched_by_activity();
    if matches!(answer, Msg::Result { .. }) && mine && finished && p.tree.is_none() && !p.typed_into() {
        p.kill();
    }
    answer
}

/// A short name for a task: its first line, cut at a word to about 48 characters.
fn task_name(task: &str) -> String {
    let line = task.trim().lines().next().unwrap_or("").trim();
    if line.chars().count() <= 48 {
        return line.into();
    }
    // one more: a word that ends right at the cut stays whole
    let cut: String = line.chars().take(49).collect();
    format!("{}…", cut.rsplit_once(' ').map_or(cut.as_str(), |(head, _)| head).trim_end_matches([',', '.', ':', ';']))
}

/// `wait_pane`; what it said, the caller won't be told again (wake.rs).
fn wait_for(st: &Arc<St>, id: u32, text: Option<String>, timeout: Option<u64>, by: Caller) -> Answer {
    let st = st.clone();
    Answer::Later(Box::pin(async move {
        let reply = wait_pane(&st, id, text, timeout).await;
        by.parent.inspect(|&parent| crate::wake::seen(&st, parent, id));
        reply
    }))
}

/// Archives a worktree; the other windows hear of it, as of one kaptn archived by itself.
fn archive_msg(st: &St, by: Caller, of: &Target) -> Msg {
    crate::archive::archive(st, by, of).map_or_else(Msg::error, |a| {
        let m = Msg::Archived(Box::new(a));
        st.emit(by.conn, &m);
        m
    })
}

/// Pane `id` goes on in `account` (offered after a usage limit stopped it), with what it was doing.
fn switch_account(st: &Arc<St>, id: u32, account: String, by: Caller) -> Answer {
    in_place(st, id, by, move |st, p| crate::switch::go(st, p, &account, true))
}

/// Pane `id` started again in its place, on the same conversation.
fn reload(st: &Arc<St>, id: u32, by: Caller) -> Answer {
    in_place(st, id, by, crate::switch::reload)
}

/// A new pane in pane `id`'s place (`then`: switch.rs), if the caller may drive it; off the runtime.
fn in_place(st: &Arc<St>, id: u32, by: Caller, then: impl FnOnce(&Arc<St>, &Pane) -> anyhow::Result<u32> + Send + 'static) -> Answer {
    let Some(p) = st.pane(id) else { return Answer::Now(Msg::error(format!("no pane {id}"))) };
    if let Err(e) = may_drive(st, by, &p) {
        return Answer::Now(Msg::error(e));
    }
    let st = st.clone();
    blocking(move || then(&st, &p).map_or_else(Msg::error, |_| Msg::Ok))
}

/// Opens a link a pane shows (from its folder), or, outside the panes (the Captain's answers), a web
/// or mail address.
fn open_link(st: &St, id: Option<u32>, target: String) -> Answer {
    let cwd = match id.map(|id| st.pane(id).ok_or(id)) {
        Some(Ok(p)) => PathBuf::from(&*p.cwd.lock().unwrap()),
        Some(Err(id)) => return Answer::Now(Msg::error(format!("no pane {id}"))),
        None if crate::links::is_address(&target) => PathBuf::new(),
        None => return Answer::Now(Msg::error("only a web or mail address opens from outside a pane")),
    };
    blocking(move || crate::links::open(&cwd, &target).map_or_else(Msg::error, |()| Msg::Ok))
}

/// What the worktree `of` names changed, to review; a pane without a worktree of its own: what isn't
/// committed in its folder.
fn diff(st: &Arc<St>, of: Target, by: Caller) -> Answer {
    let dir = match &of {
        Target::Pane(id) => match st.pane(*id) {
            Some(p) if p.tree.is_none() => Some(PathBuf::from(&*p.cwd.lock().unwrap())),
            Some(_) => None,
            None => return Answer::Now(Msg::error(format!("no pane {id}"))),
        },
        Target::Path(_) => None,
    };
    let st = st.clone();
    let diff = move || match dir {
        Some(dir) => crate::worktrees::changes(&dir, None),
        None => tree_for(&st, by, &of).and_then(|t| crate::worktrees::changes(&t.path, Some(&t))),
    };
    blocking(move || diff().map_or_else(Msg::error, |(text, against)| Msg::Diff { text, against }))
}

/// The panes above `id`: the one that started it, the one that started that, and so on.
fn ancestors(st: &St, id: u32) -> Vec<u32> {
    let mut up = vec![];
    let mut cur = st.pane(id).and_then(|p| p.parent_pane());
    while let Some(p) = cur.filter(|p| !up.contains(p) && up.len() < 16) {
        up.push(p);
        cur = st.pane(p).and_then(|p| p.parent_pane());
    }
    up
}

/// Whether the caller may type into or close pane `p`. The user's own agents may drive any pane (as
/// the user would); a helper only the panes it started, and theirs: not the user's, not its siblings.
// ponytail: a policy, not a sandbox: anything in a pane runs as the user and can read daemon.json's
// token. With kaptn reachable remotely: the phone's door never takes that token, and every pairing or
// wider permission is said on Home, so one made by a pane doesn't go unseen. Scoped tokens (only the
// window's process gets it, from Tauri) when panes must be kept from the window's powers.
fn may_drive(st: &St, by: Caller, p: &Pane) -> Result<(), String> {
    let Some(c) = helper(st, by) else { return Ok(()) };
    if p.id == c || ancestors(st, p.id).contains(&c) {
        return Ok(());
    }
    Err(format!("pane {c} didn't start pane {}: a helper drives only its own panes", p.id))
}

/// `f` on the worktree `of` names (`tree_for`), off the request loop (git and gh can take a while).
fn on_tree(st: &Arc<St>, by: Caller, of: Target, f: impl FnOnce(Tree) -> anyhow::Result<Msg> + Send + 'static) -> Answer {
    let st = st.clone();
    blocking(move || tree_for(&st, by, &of).and_then(f).unwrap_or_else(Msg::error))
}

/// The worktree `of` names, if the caller may work on it: a pane's own, if it may drive that pane;
/// one left behind, unless it's a helper (those only touch their own panes').
pub(crate) fn tree_for(st: &St, by: Caller, of: &Target) -> anyhow::Result<Tree> {
    match of {
        Target::Pane(id) => {
            let p = st.pane(*id).ok_or_else(|| anyhow::anyhow!("no pane {id}"))?;
            may_drive(st, by, &p).map_err(anyhow::Error::msg)?;
            p.tree.clone().ok_or_else(|| anyhow::anyhow!("pane {id} has no worktree of its own"))
        }
        Target::Path(path) => match helper(st, by) {
            Some(c) => anyhow::bail!("pane {c} is a helper: it works only on its own panes' worktrees"),
            None => left_at(st, path),
        },
    }
}

/// Ends the worktree `of` names: merged back first (`merge`; on a conflict nothing changes, and it
/// stays, to sort out), its pane closed if it has one, then its folder and branch deleted.
pub(crate) fn end_tree(st: &St, by: Caller, of: &Target, merge: bool) -> anyhow::Result<()> {
    let t = tree_for(st, by, of)?;
    if merge {
        crate::worktrees::merge_back(&t)?;
    }
    if let Target::Pane(id) = *of
        && let Some(p) = st.pane(id)
    {
        p.kill();
        // Its program out of the folder before it goes (Windows won't remove a folder in use).
        let ended = (0..100).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(100));
            st.pane(id).is_none()
        });
        anyhow::ensure!(ended, "pane {id} didn't end: its worktree {} stays", t.path.display());
    }
    crate::worktrees::discard(&t);
    crate::worktrees::keep(&t, false);
    Ok(())
}

/// The helper pane (one an agent started) the request comes from, if it does.
fn helper(st: &St, by: Caller) -> Option<u32> {
    by.pane.filter(|&c| st.pane(c).is_some_and(|c| c.parent_pane().is_some()))
}

/// The flow requests (runner.rs); a run started has `parent` for its parent (wake.rs).
fn flows(st: &Arc<St>, req: Req, parent: Option<crate::wake::Parent>) -> Msg {
    match req {
        Req::FlowRun { flow, from, input, input_file, cwd, set, follows } => match crate::runner::find(&flow, from.as_deref(), &crate::flowfile::folder(&cwd)).and_then(|f| {
            let cwd = crate::flowfile::folder(&cwd);
            let input = crate::runner::input_for(&f, &input, input_file.as_deref(), &cwd)?;
            anyhow::ensure!(!input.trim().is_empty(), "the run needs its input: a task, or a file (--file)");
            crate::runner::start(st, f, input, set, cwd, parent, follows.as_deref())
        }) {
            Ok(id) => crate::runner::show(st, &id, Path::new("")).map_or_else(Msg::error, |r| Msg::Run(Box::new(r))),
            Err(e) => Msg::error(e),
        },
        Req::FlowRuns => Msg::Runs { runs: crate::runner::all(st) },
        Req::FlowShow { run, cwd } => crate::runner::show(st, &run, Path::new(&cwd)).map_or_else(Msg::error, |r| Msg::Run(Box::new(r))),
        Req::FlowMerge { run, merged } => crate::runner::resolve(st, &run, merged).map_or_else(Msg::error, |()| Msg::Ok),
        Req::FlowBudget { run, node, tokens } => crate::runner::raise(st, &run, node, tokens).map_or_else(Msg::error, |()| Msg::Ok),
        Req::FlowDecide { run, node, approve, note } => crate::runner::decide(st, &run, &node, approve, note).map_or_else(Msg::error, |()| Msg::Ok),
        Req::FlowStop { run } => match st.runs.lock().unwrap().get_mut(&run) {
            Some(a) => (crate::runner::stop(a, "stopped by the user"), Msg::Ok).1,
            None => Msg::error(format!("no run {run} going")),
        },
        _ => Msg::error("not a flow request"),
    }
}

fn blocking(f: impl FnOnce() -> Msg + Send + 'static) -> Answer {
    Answer::Later(Box::pin(async move { tokio::task::spawn_blocking(f).await.unwrap_or_else(Msg::error) }))
}

/// Until the pane's agent finished what it was last given (`Status::finished`), needs you, or exits;
/// with `text`, until that text shows after what was last sent (`Pane::shows`; for shells, which
/// have no states). Woken by the pane's changes, not polling.
async fn wait_pane(st: &St, id: u32, text: Option<String>, timeout: Option<u64>) -> Msg {
    let Some(p) = st.pane(id) else { return Msg::error(format!("no pane {id}")) };
    let mut changes = p.watch();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout.unwrap_or(20 * 60));
    let state = loop {
        let now = *changes.borrow_and_update();
        if let Some(end) = waited(&p, now, text.as_deref()) {
            break end;
        }
        if text.is_some() {
            // Reading the screen isn't free: look again at most every 100 ms however fast output comes.
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        match tokio::time::timeout_at(deadline, changes.changed()).await {
            Err(_) => break WaitEnd::Timeout,
            Ok(Err(_)) => break WaitEnd::Exited,
            Ok(Ok(())) => {}
        }
    };
    let asking = (state == WaitEnd::Needs).then(|| p.asking()).flatten();
    Msg::Waited { state, asking }
}

fn waited(p: &Pane, now: crate::pane::Status, text: Option<&str>) -> Option<WaitEnd> {
    if now.exited {
        return Some(WaitEnd::Exited);
    }
    if let Some(t) = text {
        return p.shows(t).then_some(WaitEnd::Text);
    }
    if now.finished {
        return Some(WaitEnd::Done);
    }
    (now.state == PaneState::Needs).then_some(WaitEnd::Needs)
}

/// Every second: activity timeouts, automatic "continue"s that are due, and panes going back to a
/// better account (switch.rs).
pub fn tick(st: &Arc<St>) {
    crate::switch::tick(st);
    crate::captain::tick(st);
    if crate::DEV {
        crate::watches::tick(st);
    }
    let panes = st.all_panes();
    panes.iter().for_each(|p| p.tick());
    crate::wake::deliver(st);
    for p in panes.into_iter().filter(|p| p.resume_at.lock().unwrap().is_some_and(|at| at <= resume::now())) {
        p.set_resume(None);
        // Only into a finished agent (a pane waiting on a permission prompt would take the Enter as
        // "yes"), and only if the setting is still on.
        let finished = matches!(p.state(), PaneState::Done | PaneState::Idle);
        if st.auto_continue() && finished {
            tokio::spawn(async move {
                p.input(b"\x1b[200~continue\x1b[201~");
                tokio::time::sleep(Duration::from_millis(300)).await;
                p.input(b"\r");
            });
        }
    }
}

/// Ctrl+Z / Ctrl+Y (undo / redo; the window sends the same for Cmd+Z / Cmd+Shift+Z) as the pane's
/// agent's own undo / redo keys, from its TOML. Shells, and agents without them, get the key as typed
/// (a shell's Ctrl+Z is its own: PowerShell undoes, a Unix shell suspends the job).
fn agent_key(p: &Pane, data: &str) -> Option<String> {
    let redo = match data {
        "\u{1a}" => false,
        "\u{19}" => true,
        _ => return None,
    };
    let keys = &agents::agent(&p.agent.as_ref()?.0)?.keys;
    if redo { keys.redo.clone() } else { keys.undo.clone() }
}

/// What to run for a spawn request: command, extra env, title, whether to infer state from output,
/// and (for agents, not sign-ins) the agent id and config dir its limits are recorded under.
struct LaunchSpec {
    cmd: Vec<String>,
    env: Vec<(String, String)>,
    title: Option<String>,
    activity: bool,
    agent: Option<(String, PathBuf)>,
    login: bool,
    account: Option<String>,
    /// A flow node's own arguments (agents.rs `opts_launch`), after all the others.
    tail: Vec<String>,
}

fn launch_spec(st: &St, s: &SpawnReq) -> anyhow::Result<LaunchSpec> {
    if let (true, Some(id)) = (s.login, &s.tracker) {
        let a = st.trackers.get(id).ok_or_else(|| anyhow::anyhow!("no tracker account {id}"))?;
        let (cmd, env) = st.trackers.login(&a);
        return Ok(LaunchSpec { cmd, env, title: Some(format!("sign in · {}", a.name)), activity: false, agent: None, login: true, account: None, tail: vec![] });
    }
    let Some(agent) = &s.agent else {
        let cmd = s.cmd.clone().filter(|c| !c.is_empty()).unwrap_or_else(crate::shells::default);
        let env = crate::shells::reports_folder(&cmd);
        return Ok(LaunchSpec { cmd, env, title: None, activity: false, agent: None, login: false, account: None, tail: vec![] });
    };
    let login = s.login;
    let a = agents::agent(agent).ok_or_else(|| anyhow::anyhow!("unknown agent {agent}"))?;
    // A pane brought back keeps "no account" (the agent's default config), not "the only one".
    let restoring = s.id.is_some();
    let acct = if restoring && s.account.is_none() { None } else { pick_account(st, &a.id, s.account.as_deref())? };
    // "Claude Code · work": the agent and the name the user gave the account.
    let title = acct.as_ref().map_or_else(|| a.name.clone(), |x| format!("{} · {}", a.name, x.name));
    let dir = acct.as_ref().and_then(|x| st.accounts.config_dir(x));
    if login {
        return Ok(LaunchSpec { cmd: a.login.clone(), env: agents::account_env(a, dir), title: Some(format!("sign in · {title}")), activity: false, agent: None, login: true, account: None, tail: vec![] });
    }
    let config = dir.clone().unwrap_or_else(|| agents::expand(&a.default_dir));
    let extra = agents::opts_launch(a, &s.opts, &start_of(s))?;
    let (cmd, mut env) = agents::launch(a, dir, &crate::state_dir(), extra.settings.as_ref());
    env.extend(extra.env);
    let tail = extra.args;
    // Agents that don't report work starting are watched for it in their output.
    let activity = matches!(a.state, agents::StateSource::CodexNotify | agents::StateSource::Activity);
    Ok(LaunchSpec { cmd, env, title: Some(title), activity, agent: Some((a.id.clone(), config)), login: false, account: acct.map(|x| x.id), tail })
}

/// An agent's models, for an account (by id or name; none: its only one, or its default config).
fn models_msg(st: &St, agent: &str, account: Option<&str>) -> Msg {
    let Some(a) = agents::agent(agent) else { return Msg::error(format!("unknown agent {agent}")) };
    let acct = match pick_account(st, agent, account) {
        Ok(x) => x,
        Err(e) => return Msg::error(e),
    };
    let dir = acct.as_ref().and_then(|x| st.accounts.config_dir(x));
    let config = dir.clone().unwrap_or_else(|| agents::expand(&a.default_dir));
    let (models, free) = agents::models(a, &config, &agents::account_env(a, dir));
    Msg::Models { agent: agent.into(), models, free }
}

/// The account a spawn means: by id or (case-insensitive) name; none given, the agent's only
/// account, or none at all (the agent's default config).
pub fn pick_account(st: &St, agent: &str, wanted: Option<&str>) -> anyhow::Result<Option<agents::Account>> {
    let mine: Vec<_> = st.accounts.list().into_iter().filter(|x| x.agent == agent).collect();
    match wanted {
        Some(w) => mine.iter().find(|x| x.id == w || x.name.eq_ignore_ascii_case(w)).cloned().map(Some).ok_or_else(|| {
            let names: Vec<_> = mine.iter().map(|x| x.name.as_str()).collect();
            anyhow::anyhow!("no {agent} account \"{w}\" (there are: {})", if names.is_empty() { "none".into() } else { names.join(", ") })
        }),
        None if mine.len() == 1 => Ok(mine.into_iter().next()),
        None => Ok(None),
    }
}

/// Starts a pane. Blocking (it may look up conversations and start a process): from the blocking
/// pool, or at startup.
pub fn spawn_pane(st: &Arc<St>, mut s: SpawnReq, from: u64) -> Msg {
    if s.prompt.as_deref().is_some_and(|p| p.trim().is_empty()) {
        return Msg::error("the prompt is empty");
    }
    if s.read_only {
        match read_only_answers(&s) {
            Ok(dir) => s.opts.read_only = Some(dir.to_string_lossy().into()),
            Err(e) => return Msg::error(e),
        }
    }
    // `_starting`: the issue is taken until this pane is listed (dropped at the end of this).
    let (issue, _starting) = match s.issue.map(|n| for_issue(st, &mut s, n)).transpose() {
        Ok(i) => i.unzip(),
        Err(e) => return Msg::error(e),
    };
    let mut spec = match launch_spec(st, &s) {
        Ok(s) => s,
        Err(e) => return Msg::error(e),
    };
    // `kaptn` inside the pane reaches this daemon (also when it runs with its own state dir).
    spec.env.push(("KAPTN_STATE_DIR".into(), crate::state_dir().to_string_lossy().into()));
    // Two panes on one conversation would both write it.
    if let Some(open) = s.session.as_deref().and_then(|id| open_in(st, id)).filter(|&o| Some(o) != s.id && Some(o) != s.instead) {
        return Msg::error(format!("that conversation is open in pane {open} already"));
    }
    let id = s.id.unwrap_or_else(|| st.next_id.fetch_add(1, Ordering::Relaxed));
    // Undone if the pane doesn't start after all.
    let mut made = match new_worktree(&mut s, id) {
        Ok(m) => m,
        Err(e) => return Msg::error(e),
    };
    if let Some(t) = s.tree.as_mut().filter(|t| t.issue.is_none()) {
        t.issue = issue;
    }
    let st2 = st.clone();
    let on_exit = move |ok: bool| {
        if let Some(p) = st2.pane(id).filter(|p| p.restarting()) {
            match crate::switch::restarted(&st2, &p) {
                Ok(new) => eprintln!("pane {id}: its agent closed to restart, it goes on in pane {new}"),
                Err(e) => eprintln!("pane {id}: its agent closed to restart, but it can't: {e}"),
            }
        }
        let pane = st2.pane(id);
        let closed = pane.as_ref().is_some_and(|p| p.was_killed());
        // In the log: why a pane is gone is what's asked after it went (an agent that ended by itself).
        let what = pane.as_ref().map_or_else(|| "pane".into(), |p| format!("{} \"{}\" in {}", p.agent.as_ref().map_or("shell", |(a, _)| a), p.title, p.cwd.lock().unwrap()));
        eprintln!("{} pane {id} ({what}) {}{}", crate::resume::stamp(), if closed { "was closed" } else { "ended on its own" }, if ok { "" } else { ", exiting with an error" });
        // A helper that ended on its own (not closed): the pane or thread that started it hears of it.
        if let Some(p) = pane.filter(|_| !closed) {
            crate::wake::tell(&st2, &p, None);
        }
        saved::ended(&st2, id);
        st2.emit(0, &Msg::Exit { id, ok, closed });
    };
    let st3 = st.clone();
    let emit = move |m: Msg| {
        // A helper finished, needs the user, or works again: the pane or Captain thread that started
        // it hears of it (wake.rs).
        if let (Msg::State { state, .. }, Some(p)) = (&m, st3.pane(id)) {
            crate::wake::tell(&st3, &p, Some(*state));
        }
        match &m {
            Msg::State { state: PaneState::Done, .. } => {
                let st = st3.clone();
                std::thread::spawn(move || learn_session(&st, id));
                after_turn(st3.clone(), id);
            }
            // On the phones that asked for notifications too.
            Msg::State { state: PaneState::Needs, asking, .. } => {
                let name = st3.pane(id).map_or_else(|| format!("pane {id}"), |p| crate::alerts::pane_called(&st3, &p));
                crate::push::tell(&st3, &format!("{name} needs you"), asking.as_deref().unwrap_or(""), crate::push::Open::Pane(id));
            }
            Msg::Cwd { cwd, .. } => {
                saved::save(&st3);
                crate::layout::follow_cd(&st3, id, cwd);
            }
            _ => {}
        }
        st3.emit(0, &m)
    };
    let start_dir = start_of(&s);
    // The folder's tracker account, for gh or glab run in it.
    if !spec.login {
        spec.env.extend(st.trackers.pane_env(&start_dir));
    }
    let mut resumed = None;
    if let Some((agent, config)) = &spec.agent {
        resumed = s.session.as_deref().filter(|id| resume_session(agent, config, &start_dir, id, &mut spec.cmd)).map(String::from);
        // One the window asked for by name is that one or none (a pane brought back starts anew; an
        // agent that can't resume one starts anew too).
        let resumes = agents::agent(agent).is_some_and(|a| !a.resume.is_empty());
        if let (Some(asked), None, None, true) = (&s.session, &resumed, s.id, resumes) {
            return Msg::error(format!("conversation {asked} isn't there to continue any more"));
        }
        if resumed.is_none() && !s.fresh && s.prompt.is_none() {
            resumed = resume_last_session(st, agent, config, &start_dir, &mut spec.cmd);
        }
        if st.settings.lock().unwrap().kaptn_skill {
            agents::install_skill(agent, config);
        }
        // Going on in another account after a usage limit stopped it mid-task (switch.rs).
        s.go_on &= resumed.is_some();
        if let (true, Some(a)) = (s.go_on, agents::agent(agent)) {
            spec.cmd.extend(a.prompt.iter().map(|p| p.replace("{prompt}", "continue")));
        }
        if let Some(text) = &s.prompt {
            let a = agents::agent(agent).filter(|a| !a.prompt.is_empty());
            let Some(a) = a else { return Msg::error(format!("{agent} can't be given a first prompt")) };
            match prompt::hand_off(&start_dir, id, text, s.answer.is_some(), &prompt::answers_in(&start_dir, &s.opts)) {
                Ok(arg) => spec.cmd.extend(a.prompt.iter().map(|p| p.replace("{prompt}", &arg))),
                Err(e) => return Msg::error(format!("writing the task into {}: {e}", start_dir.display())),
            }
        }
    }
    let tail = std::mem::take(&mut spec.tail);
    spec.cmd.extend(tail);
    let start = start_dir.to_string_lossy();
    // An agent in a folder it shares (not a worktree of its own): where it started, for its
    // changes to be told against (a pane brought back keeps the one it had, pinned again). A flow's
    // node takes none: its run has one.
    let begun = s.start.clone().inspect(|b| crate::worktrees::pin_start(Path::new(start.as_ref()), b)).or_else(|| (spec.agent.is_some() && s.tree.is_none() && s.answer.is_none()).then(|| crate::worktrees::start_snapshot(Path::new(start.as_ref()))).flatten());
    let fresh = begun.clone().filter(|_| s.start.is_none());
    let spawn = Spawn { id, title: spec.title, cmd: &spec.cmd, env: &spec.env, cwd: Some(&start), cols: s.cols, rows: s.rows, activity: spec.activity, agent: spec.agent, login: spec.login, account: spec.account, parent: s.parent, token: crate::lifecycle::secret(), opts: s.opts.clone(), tree: s.tree.as_deref().cloned(), start: begun, cmd_kept: s.cmd.clone().filter(|c| s.terminal && s.agent.is_none() && !c.is_empty()), scrollback: st.settings.lock().unwrap().scrollback as usize };
    let p = match Pane::spawn(spawn, on_exit, emit) {
        Ok(p) => p,
        Err(e) => {
            if let Some(b) = &fresh {
                crate::worktrees::unpin_start(Path::new(start.as_ref()), b);
            }
            return Msg::error(format!("Couldn't start {}: {e}", spec.cmd[0]));
        }
    };
    made.0 = None; // started: the worktree is the pane's now
    // Kept, so it's listed as left behind if the pane goes without ending it (one brought back
    // after a restart is kept again: worktrees from before the list was kept get on it so).
    if let Some(t) = &s.tree {
        crate::worktrees::keep(t, true);
    }
    if let Some(sess) = &resumed {
        p.set_session(sess);
    }
    st.panes.lock().unwrap().insert(id, p.clone());
    // Its program may have ended already (in its first 100 ms), before it was listed: its exit
    // found nothing to take off the list then, so it's taken off now.
    if p.exited() {
        saved::ended(st, id);
    }
    saved::save(st);
    st.emit(from, &Msg::Pane(p.info()));
    place(st, &p, &s, from);
    if let (true, Some((agent, _))) = (s.prompt.is_some() || s.go_on, &p.agent) {
        p.began();
        prompt::watch_asks(p.clone(), agents::agent(agent).map(|a| a.asks.clone()).unwrap_or_default());
    }
    Msg::Spawned(p.info())
}

/// Where a read-only agent writes its answer, made: `.kaptn/out` in its folder, or (its rules close
/// the whole folder: Claude's) kaptn's own `out` folder.
fn read_only_answers(s: &SpawnReq) -> anyhow::Result<PathBuf> {
    let a = s.agent.as_deref().ok_or_else(|| anyhow::anyhow!("a shell can't be read-only"))?;
    let a = agents::agent(a).ok_or_else(|| anyhow::anyhow!("unknown agent {a}"))?;
    let ro = a.read_only.as_ref().ok_or_else(|| anyhow::anyhow!("{} can't be made read-only", a.name))?;
    anyhow::ensure!(!s.worktree, "a read-only agent needs no worktree");
    let dir = answers_of(ro.results_outside, &start_of(s), &crate::state_dir())?;
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// That folder, for an agent starting in `start`. Rules that close all of `start` close kaptn's own
/// `out` too when it's inside (the home folder, say), and the agent couldn't write its answer.
fn answers_of(outside: bool, start: &Path, state: &Path) -> anyhow::Result<PathBuf> {
    if !outside {
        return Ok(start.join(".kaptn").join("out"));
    }
    anyhow::ensure!(!crate::sessions::within(state, start), "a read-only agent in {} couldn't write its answer: kaptn keeps its files inside that folder. Start it in a folder further in (it can still read elsewhere)", start.display());
    Ok(state.join("out"))
}

/// The folder a pane starts in: the one asked for, else home.
fn start_of(s: &SpawnReq) -> PathBuf {
    s.cwd.clone().map(PathBuf::from).or_else(dirs::home_dir).unwrap_or_else(|| ".".into())
}

/// The pane that has conversation `session`, running or being brought back.
fn open_in(st: &St, session: &str) -> Option<u32> {
    let running = st.all_panes().into_iter().find(|p| p.session().as_deref() == Some(session)).map(|p| p.id);
    running.or_else(|| st.held.lock().unwrap().iter().find(|(_, h)| h.session.as_deref() == Some(session)).map(|(&id, _)| id))
}

/// A worktree made for a pane that then didn't start: removed again when this goes.
struct Unmade(Option<crate::worktrees::Tree>);
impl Drop for Unmade {
    fn drop(&mut self) {
        if let Some(t) = self.0.take() {
            crate::worktrees::discard(&t);
        }
    }
}

/// A new pane asked to be in a worktree of its own: it's made, and the pane starts there.
fn new_worktree(s: &mut SpawnReq, id: u32) -> anyhow::Result<Unmade> {
    if !s.worktree || s.tree.is_some() {
        return Ok(Unmade(None));
    }
    let issue = s.issue.map_or_else(String::new, |n| format!("-issue-{n}"));
    let (tree, start) = crate::worktrees::for_pane(&start_of(s), &format!("{}-{id}{issue}", s.agent.as_deref().unwrap_or("shell")))?;
    s.cwd = Some(start.to_string_lossy().into());
    s.tree = Some(Box::new(tree.clone()));
    Ok(Unmade(Some(tree)))
}

/// An agent pane for issue `n` of the folder's repository: in a worktree of its own, the issue for
/// its first prompt. The issue, for the worktree to keep.
fn for_issue(st: &St, s: &mut SpawnReq, n: u64) -> anyhow::Result<(crate::trackers::IssueRef, Starting)> {
    anyhow::ensure!(s.agent.is_some(), "an issue is worked on by an agent: say which");
    anyhow::ensure!(s.prompt.is_none() && s.session.is_none(), "an issue's pane starts with the issue, not a prompt or a past conversation");
    anyhow::ensure!(!s.read_only, "an issue's pane changes files: it can't be read-only");
    let folder = start_of(s);
    let root = crate::trackers::repo_root(&folder).map_err(|_| anyhow::anyhow!("{} isn't in a git repository", folder.display()))?;
    if let Some(pane) = issue_pane(st, &root, n) {
        anyhow::bail!("issue #{n} has an agent already, in pane {pane}");
    }
    let starting = Starting::take(root, n)?;
    let (source, d) = st.trackers.issue(&folder, n)?;
    s.prompt = Some(crate::trackers::task(&source, &d));
    s.worktree = true;
    s.name.get_or_insert_with(|| format!("#{n} {}", d.issue.title));
    Ok((crate::trackers::IssueRef { number: n, title: d.issue.title, url: d.issue.url }, starting))
}

/// An issue an agent is being started on (its repository's main folder, its number), until its
/// pane is listed: a second start meanwhile (two clicks, a watch) is refused, not let through.
struct Starting((PathBuf, u64));
static STARTING: std::sync::Mutex<Vec<(PathBuf, u64)>> = std::sync::Mutex::new(Vec::new());

impl Starting {
    fn take(root: PathBuf, n: u64) -> anyhow::Result<Self> {
        let mut all = STARTING.lock().unwrap();
        anyhow::ensure!(!all.iter().any(|(r, m)| *m == n && sessions::same_dir(r, &root)), "issue #{n} has an agent starting already");
        all.push((root.clone(), n));
        Ok(Starting((root, n)))
    }
}

impl Drop for Starting {
    fn drop(&mut self) {
        STARTING.lock().unwrap().retain(|x| x != &self.0);
    }
}

/// The pane working on issue `n` of the repository at `root`, running or kept to come back.
fn issue_pane(st: &St, root: &Path, n: u64) -> Option<u32> {
    // A worktree's `repo` is the folder it was made from, itself maybe a worktree: compared by its
    // main folder (git, only for a pane on an issue of that number).
    let main = |t: &crate::worktrees::Tree| crate::trackers::repo_root(&t.repo).unwrap_or_else(|_| t.repo.clone());
    let on = |t: &crate::worktrees::Tree| t.issue.as_ref().is_some_and(|i| i.number == n) && sessions::same_dir(&main(t), root);
    let running = st.all_panes().into_iter().find(|p| p.tree.as_ref().is_some_and(on)).map(|p| p.id);
    running.or_else(|| st.held.lock().unwrap().iter().find(|(_, h)| h.tree.as_ref().is_some_and(on)).map(|(&id, _)| id))
}

/// Resumes conversation `id` (a pane brought back after a restart) when it still exists; false
/// otherwise, and the pane starts as a new one would.
fn resume_session(agent: &str, config: &Path, cwd: &Path, id: &str, cmd: &mut Vec<String>) -> bool {
    let Some(a) = agents::agent(agent).filter(|a| !a.resume.is_empty() && sessions::valid_id(id)) else { return false };
    if !sessions::exists(a.store, config, cwd, id) {
        return false;
    }
    cmd.extend(a.resume.iter().map(|s| s.replace("{id}", id)));
    true
}

/// Picks up the folder's newest conversation (kaptn setting `resume_last`; from before kaptn too, see
/// sessions.rs), unless a pane of the same agent and account already runs in that folder, or another
/// pane has that conversation (one being brought back, say): two panes on one conversation would both
/// write it. The conversation it picked up, if any.
fn resume_last_session(st: &St, agent: &str, config: &Path, cwd: &Path, cmd: &mut Vec<String>) -> Option<String> {
    let a = agents::agent(agent).filter(|a| !a.resume.is_empty())?;
    if !st.settings.lock().unwrap().resume_last {
        return None;
    }
    let panes = st.all_panes();
    let same = |p: &Pane| p.agent.as_ref().is_some_and(|(id, dir)| id == agent && dir == config);
    if panes.iter().any(|p| same(p) && sessions::same_dir(Path::new(&*p.cwd.lock().unwrap()), cwd)) {
        return None;
    }
    let id = sessions::last(a.store, config, &agents::expand(&a.default_dir), cwd)?;
    if open_in(st, &id).is_some() {
        return None;
    }
    cmd.extend(a.resume.iter().map(|s| s.replace("{id}", &id)));
    Some(id)
}

/// opencode doesn't say which conversation it's in: after each of its turns, the newest one in its
/// folder since the pane started is the one, unless another pane is in it (Claude's hooks and
/// Codex's notification report theirs).
// ponytail: two opencode panes of one account in one folder can still take each other's when the
// other's isn't known yet (it hasn't finished a turn) and was the newer one; a per-pane session
// marker if that bites.
fn learn_session(st: &St, id: u32) {
    let Some(p) = st.pane(id) else { return };
    let Some((agent, config)) = &p.agent else { return };
    let Some(a) = agents::agent(agent).filter(|a| a.session == agents::SessionSource::Newest) else { return };
    let cwd = PathBuf::from(&*p.cwd.lock().unwrap());
    if let Some(s) = sessions::newest_since(a.store, config, &cwd, p.started_ms, |s| open_in(st, s).is_some_and(|other| other != id)).filter(|s| sessions::valid_id(s) && p.set_session(s)) {
        eprintln!("pane {id}: in conversation {s}");
        saved::save(st);
    }
}

/// An agent that just finished may have stopped on a usage limit: if so, it goes on in another
/// account (or offers to, switch.rs), or its "continue" is scheduled for when the limit resets.
fn after_turn(st: Arc<St>, id: u32) {
    let s = st.settings.lock().unwrap().clone();
    let finished = std::time::Instant::now();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500)); // let the agent record its limits
        let Some(p) = st.pane(id) else { return };
        // The user may have typed a new prompt during the delay: then it's theirs, not ours.
        let untouched = p.state() == PaneState::Done && p.last_input() < finished;
        if !untouched || resume::exhausted_until(&p, &crate::state_dir()).is_none() {
            return;
        }
        let switched = crate::switch::on_limit(&st, &p, &s);
        let said = if switched { "ran out of usage and went on in another account" } else { "ran out of usage" };
        crate::alerts::add(&st, &format!("\"{}\" {said}", crate::alerts::pane_called(&st, &p)), None, Some(p.id));
        if switched {
            return;
        }
        if let Some(at) = resume::limited_until(&p, &crate::state_dir()).filter(|_| s.auto_continue) {
            p.set_resume(Some(at));
        }
    });
}

/// Every account's memory files and the folder's (a window's workspace: none is the home folder).
fn memory_files(st: &St, cwd: &str) -> Vec<crate::memory::File> {
    let accounts: Vec<_> = st
        .accounts
        .list()
        .into_iter()
        .filter_map(|a| {
            let agent = agents::agent(&a.agent)?;
            let dir = st.accounts.resolved_dir(agent, &a);
            Some((agent, a, dir))
        })
        .collect();
    crate::memory::list(&accounts, &crate::flowfile::folder(cwd))
}

/// The panes' worktrees left behind: kept, and no open or held pane's (worktrees.rs `left`).
pub(crate) fn left(st: &St) -> Vec<crate::worktrees::Tree> {
    let mut live: Vec<PathBuf> = st.all_panes().iter().filter_map(|p| p.tree.as_ref().map(|t| t.path.clone())).collect();
    live.extend(st.held.lock().unwrap().values().filter_map(|h| h.tree.as_ref().map(|t| t.path.clone())));
    crate::worktrees::left(crate::worktrees::kept(), &live)
}

/// The worktree left behind at `path`: only those, never any folder a request names.
fn left_at(st: &St, path: &Path) -> anyhow::Result<crate::worktrees::Tree> {
    left(st).into_iter().find(|t| crate::sessions::same_dir(&t.path, path)).ok_or_else(|| anyhow::anyhow!("{} isn't a worktree left behind", path.display()))
}

fn projects_msg(st: &St) -> Msg {
    Msg::Projects { projects: crate::projects::list(st), groups: crate::projects::load() }
}

/// Every account's newest conversations, newest first.
pub fn conversations(st: &St) -> Vec<crate::protocol::Conversation> {
    let mut all: Vec<_> = st
        .accounts
        .list()
        .into_iter()
        .filter_map(|a| Some((agents::agent(&a.agent)?, a)))
        .flat_map(|(agent, a)| sessions::browse(agent.store, &st.accounts.resolved_dir(agent, &a)).into_iter().map(move |found| crate::protocol::Conversation { agent: a.agent.clone(), account: a.id.clone(), found }))
        .collect();
    all.sort_unstable_by_key(|a| std::cmp::Reverse(a.found.updated));
    all
}

/// Deletes `account`'s conversation `id`, unless a pane has it open (it would write it again).
fn delete_session(st: &St, account: &str, id: &str) -> anyhow::Result<()> {
    if let Some(pane) = open_in(st, id) {
        anyhow::bail!("that conversation is open in pane {pane}: close the pane first");
    }
    let (agent, dir) = account_dir(st, account)?;
    sessions::delete(agent.store, &dir, id)
}

fn sessions_msg(st: &St) -> Msg {
    Msg::Sessions { sessions: conversations(st) }
}

fn usage_msg(st: &St, offset: i32) -> Msg {
    let accounts = st
        .accounts
        .list()
        .into_iter()
        .map(|a| {
            let usage = agents::agent(&a.agent).map(|agent| usage::read(agent.store, &st.accounts.resolved_dir(agent, &a), &crate::state_dir(), offset));
            AccountUsage { id: a.id, agent: a.agent, name: a.name, usage }
        })
        .collect();
    Msg::Usage { days: usage::DAYS, accounts }
}

/// The settings file `file` of `account`; the path always comes from the account, never the client.
fn config_file(st: &St, account: &str, file: &str) -> anyhow::Result<config::File> {
    account_files(st, account)?.into_iter().find(|f| f.id == file).ok_or_else(|| anyhow::anyhow!("no settings file {file}"))
}

fn account_files(st: &St, account: &str) -> anyhow::Result<Vec<config::File>> {
    let (agent, dir) = account_dir(st, account)?;
    Ok(config::files(agent, &dir))
}

/// An account's agent and the config folder it uses.
fn account_dir(st: &St, account: &str) -> anyhow::Result<(&'static agents::Agent, PathBuf)> {
    let a = st.accounts.get(account).ok_or_else(|| anyhow::anyhow!("no account {account}"))?;
    let agent = agents::agent(&a.agent).ok_or_else(|| anyhow::anyhow!("unknown agent {}", a.agent))?;
    Ok((agent, st.accounts.resolved_dir(agent, &a)))
}

fn config_msg(st: &St, account: &str) -> Msg {
    let files = match account_files(st, account) {
        Ok(f) => f,
        Err(e) => return Msg::error(e),
    };
    let files = files
        .into_iter()
        .map(|f| match config::read(&f) {
            Ok((values, editable)) => ConfigFile { id: f.id, path: f.path, values, editable, error: None },
            Err(e) => ConfigFile { id: f.id, path: f.path, values: serde_json::json!({}), editable: false, error: Some(e.to_string()) },
        })
        .collect();
    Msg::Config { account: account.into(), files }
}

/// Opens a file with the OS's default app for it (creating it first, so there's something to open).
fn open_in_editor(path: &Path) -> anyhow::Result<()> {
    if !path.exists() {
        std::fs::create_dir_all(path.parent().unwrap())?;
        std::fs::write(path, if path.extension().is_some_and(|e| e == "toml") { "" } else { "{}\n" })?;
    }
    std::process::Command::new(crate::links::OPENER).arg(path).spawn()?;
    Ok(())
}

/// The trackers' accounts; `users`: with who each is signed in as (each asks its tool, all at once).
fn trackers_msg(st: &St, users: bool) -> Msg {
    let (accounts, links) = st.trackers.list();
    let accounts = std::thread::scope(|s| {
        let asks: Vec<_> = accounts.into_iter().map(|a| s.spawn(move || TrackerInfo { user: users.then(|| st.trackers.user(&a)).flatten(), account: a })).collect();
        asks.into_iter().map(|h| h.join().expect("asking a tracker")).collect()
    });
    Msg::Trackers { accounts, links }
}

/// An issue with its comments: `number` in `cwd`'s repository, or else the one the asking pane's
/// worktree was started for (`kaptn home issue` inside it).
fn issue_msg(st: &St, by: Caller, cwd: Option<String>, number: Option<u64>) -> Msg {
    let pane = by.pane.and_then(|id| st.pane(id));
    let mine = pane.as_ref().and_then(|p| p.tree.as_ref()?.issue.as_ref().map(|i| i.number));
    let Some(n) = number.or(mine) else { return Msg::error("which issue? Give its number (this pane wasn't started for one)") };
    // A pane's own issue is its worktree's (wherever in it the pane has gone since).
    let at = |p: Arc<Pane>| p.tree.as_ref().map_or_else(|| p.cwd.lock().unwrap().clone(), |t| t.path.to_string_lossy().into_owned());
    let Some(cwd) = cwd.or_else(|| pane.map(at)) else { return Msg::error("which folder's issue?") };
    st.trackers.issue(Path::new(&cwd), n).map_or_else(Msg::error, |(source, issue)| Msg::Issue { source, issue })
}

/// Remote access as it is: the door, Tailscale (asked: on the blocking pool), the devices.
fn remote_msg(st: &St) -> Msg {
    let port = st.settings.lock().unwrap().remote_port;
    Msg::Remote { open: crate::remote::is_open(), port, tailscale: crate::remote::tailscale_status(port), devices: crate::remote::devices() }
}

/// A pairing on offer, as the link a device opens on this computer's private address.
fn pairing_msg(st: &St, perms: crate::remote::Perms) -> Msg {
    let port = st.settings.lock().unwrap().remote_port;
    // Not served on Tailscale yet: a link for this computer only (to try it in a browser here).
    let ts = crate::remote::tailscale_status(port);
    let name = ts.name.filter(|_| ts.serving);
    let (link, svg) = crate::remote::pairing_link(name.as_deref(), port, &crate::remote::offer(perms));
    Msg::Pairing { link, svg, minutes: 5, private: name.is_some() }
}

/// Closes a pane; asked from outside a window (`kaptn pane close`, the Captain), its own tab too.
fn close(st: &St, by: Caller, p: &Arc<Pane>) {
    if by.conn == 0 {
        crate::layout::close_tab_of(st, p.id);
    }
    p.kill();
}

/// A device renamed or allowed other things; more than before is said on Home (see pair_request).
fn device_set(st: &St, id: &str, name: Option<String>, perms: Option<crate::remote::Perms>) -> Msg {
    let before = crate::remote::devices().into_iter().find(|d| d.id == id);
    if let Err(e) = crate::remote::set(id, name, perms) {
        return Msg::error(e);
    }
    let more = |b: crate::remote::Perms, a: crate::remote::Perms| (a.answer && !b.answer) || (a.drive && !b.drive) || (a.typing && !b.typing);
    if let (Some(d), Some(p)) = (before, perms)
        && more(d.perms, p)
    {
        crate::alerts::add(st, &format!("{} may now: {}", d.name, crate::remote::said(&p)), None, None);
    }
    Msg::Ok
}

fn set_setting(st: &Arc<St>, key: &str, value: serde_json::Value) -> Msg {
    let m = crate::settings::set(st, key, value);
    // The door opens or closes as `remote` says (the dev edition's: the public one has no remote
    // access, whatever settings it was handed).
    if crate::DEV {
        crate::remote::apply(st);
    }
    // Each pane's terminal keeps as many lines back as the setting now says.
    if key == "scrollback" && !matches!(m, Msg::Error { .. }) {
        let n = st.settings.lock().unwrap().scrollback as usize;
        st.all_panes().iter().for_each(|p| p.set_scrollback(n));
    }
    m
}

/// The user's order of the agents (a setting) and of the accounts (accounts.json), to every window.
fn reorder(st: &St, from: u64, agents: Vec<String>, accounts: &[String]) -> Msg {
    let set = crate::settings::set(st, "agent_order", serde_json::json!(agents));
    if matches!(set, Msg::Error { .. }) {
        return set;
    }
    match st.accounts.reorder(accounts) {
        Ok(()) => (st.emit(from, &accounts_msg(st)), accounts_msg(st)).1,
        Err(e) => Msg::error(e),
    }
}

fn accounts_msg(st: &St) -> Msg {
    let order = st.settings.lock().unwrap().agent_order.clone();
    let mut agents: Vec<&agents::Agent> = agents::agents().iter().collect();
    // In the user's order; one not in it after, as built in (a stable sort keeps that).
    agents.sort_by_key(|a| order.iter().position(|id| id == &a.id).unwrap_or(usize::MAX));
    let agents = agents.into_iter().map(|a| AgentName { id: a.id.clone(), name: a.name.clone(), captain: a.headless.is_some(), accounts: a.account_env.is_some(), limits_help: a.limits_help.clone() }).collect();
    let accounts = st.accounts.list().into_iter().map(|a| AccountInfo { dir: st.accounts.config_dir(&a), account: a }).collect();
    Msg::Agents { agents, accounts }
}

/// Where a new pane goes. A window places the panes it starts itself (it knows where: a split, a
/// tab); a Captain chat's agents go in no workspace (they're its, shown under it), only named.
fn place(st: &St, p: &Pane, s: &SpawnReq, from: u64) {
    if p.parent_thread().is_some() {
        return crate::layout::name(st, p.id, s.name.as_deref());
    }
    if let Some(old) = s.instead {
        crate::layout::replace(st, old, p.id);
    } else if from == 0 && !p.login {
        // A worktree's pane goes where its repository's would (no workspace is on the worktree).
        let folder = s.tree.as_ref().map(|t| t.repo.to_string_lossy().into_owned()).or_else(|| s.cwd.clone());
        crate::layout::place_new(st, p.id, s.near, s.tab, s.name.as_deref(), folder.as_deref());
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_read_only_agent_starts_where_it_can_write_its_answer() {
        use super::answers_of;
        use std::path::Path;
        let (home, docs, state) = (Path::new("/home/me"), Path::new("/home/me/docs"), Path::new("/home/me/.local/kaptn"));
        assert_eq!(answers_of(true, docs, state).unwrap(), state.join("out"));
        assert!(answers_of(true, home, state).is_err(), "its rules close the folder kaptn's files are in");
        assert_eq!(answers_of(false, home, state).unwrap(), home.join(".kaptn").join("out"));
    }

    #[test]
    fn a_helper_is_named_for_its_task() {
        assert_eq!(super::task_name("  List my open ClickUp tasks\nmore detail"), "List my open ClickUp tasks");
        assert_eq!(super::task_name("Using the ClickUp MCP, list my open tasks in the acme workspace, assigned to me"), "Using the ClickUp MCP, list my open tasks in the…");
    }
}
