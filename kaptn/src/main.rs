mod agents;
mod cli;
mod config;
mod engine;
mod files;
mod flow;
mod flowfile;
mod layout;
mod lifecycle;
mod pane;
mod prompt;
mod runner;
mod protocol;
mod resume;
mod roles;
mod saved;
mod server;
mod sessions;
mod settings;
mod statusline;
mod usage;
mod wake;
mod worktrees;

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// How to reach the running daemon (`<state>/daemon.json`).
#[derive(Serialize, Deserialize)]
struct DaemonInfo {
    port: u16,
    token: String,
    pid: u32,
}

/// `KAPTN_STATE_DIR` runs a separate daemon with its own state (tests, a second setup).
fn state_dir() -> PathBuf {
    std::env::var_os("KAPTN_STATE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::data_local_dir().expect("no local data dir").join("kaptn"))
}

fn main() -> anyhow::Result<()> {
    let rest = || std::env::args().skip(2).collect::<Vec<_>>();
    match std::env::args().nth(1).as_deref() {
        Some("daemon") => lifecycle::daemon(),
        Some("ensure") => lifecycle::ensure(),
        Some("notify") => cli::notify(&rest()),
        Some("statusline") => statusline::run(&state_dir()),
        Some("pane") => std::process::exit(cli::run(&rest())),
        Some("flow") => std::process::exit(cli::flow(&rest())),
        _ => {
            eprintln!("usage: kaptn pane … (kaptn pane help) | kaptn flow … (kaptn flow help) | kaptn daemon | kaptn ensure | kaptn notify <working|needs|done|idle>");
            std::process::exit(2);
        }
    }
}
