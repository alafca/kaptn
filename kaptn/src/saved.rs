//! The open panes, kept in `<state>/panes.json`, so a daemon that stops (a restart, a reboot, a
//! crash) brings them back when it starts: agents resume their own conversation, shells reopen in
//! their folder, each with its old id so it lands back in its place in the layout. A pane the user
//! closes leaves the file at once; one whose program ends on its own leaves it a few seconds later
//! (a reboot ends programs before the daemon: `EXIT_GRACE` in main.rs). Sign-in panes are never in it.
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Saved {
    pub id: u32,
    /// None: a shell.
    pub agent: Option<String>,
    pub account: Option<String>,
    /// Where it was: a shell's folder follows `cd`.
    pub cwd: String,
    /// The agent's conversation, once kaptn has learned it (see `Pane::set_session`).
    pub session: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

/// The saved panes. A conversation id that isn't one (`sessions::valid_id`) is dropped: the pane
/// comes back as a new conversation.
pub fn load(path: &Path) -> Vec<Saved> {
    let mut panes: Vec<Saved> = crate::files::read_state(path).unwrap_or_else(|e| {
        eprintln!("{e}");
        None
    }).unwrap_or_default();
    for p in &mut panes {
        p.session = p.session.take().filter(|s| crate::sessions::valid_id(s));
    }
    panes
}

/// Written whole (`write_atomic`), so a daemon killed mid-write leaves the old list.
pub fn store(path: &Path, panes: &[Saved]) {
    if let Err(e) = crate::files::write_atomic(path, &serde_json::to_vec_pretty(panes).unwrap()) {
        eprintln!("saving the open panes: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let path = std::env::temp_dir().join(format!("kaptn-saved-{}.json", std::process::id()));
        assert_eq!(load(&path), vec![], "no file yet: nothing to restore");
        let panes = vec![Saved { id: 3, agent: Some("claude".into()), account: Some("claude-work".into()), cwd: "/w".into(), session: Some("s1".into()), cols: 120, rows: 32 }];
        store(&path, &panes);
        assert_eq!(load(&path), panes);
        std::fs::remove_file(&path).unwrap();
    }
}
