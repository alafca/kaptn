//! The open panes, kept in `<state>/panes.json`, so a daemon that stops (a restart, a reboot, a
//! crash) brings them back when it starts: agents resume their own conversation, shells reopen in
//! their folder, each with its old id so it lands back in its place in the layout. A pane that's
//! closed or exits leaves the file; sign-in panes are never in it.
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

pub fn load(path: &Path) -> Vec<Saved> {
    crate::read_json(path).unwrap_or_default()
}

/// Written whole, through a temporary file, so a daemon killed mid-write leaves the old list.
pub fn store(path: &Path, panes: &[Saved]) {
    let tmp = path.with_extension("json.tmp");
    let written = std::fs::write(&tmp, serde_json::to_vec_pretty(panes).unwrap()).and_then(|_| std::fs::rename(&tmp, path));
    if let Err(e) = written {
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
