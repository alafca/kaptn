mod agents;
mod alerts;
mod archive;
mod captain;
mod changes;
mod cli;
mod config;
mod engine;
mod files_pane;
mod files;
mod flow;
mod flowfile;
mod layout;
mod lifecycle;
mod links;
mod memory;
mod notes;
mod pane;
mod projects;
mod prompt;
mod push;
mod runner;
mod protocol;
mod resume;
mod roles;
mod saved;
mod server;
mod sessions;
mod remote;
mod settings;
mod shells;
mod ship;
mod statusline;
mod switch;
mod trackers;
mod usage;
mod wake;
mod watches;
mod worktrees;

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// How to reach the running daemon (`<state>/daemon.json`).
#[derive(Serialize, Deserialize)]
struct DaemonInfo {
    port: u16,
    token: String,
    pid: u32,
    /// The build it runs (see BUILD); empty from a daemon older than this field.
    #[serde(default)]
    version: String,
}

/// This build: what `node release.mjs` stamped (`git describe`), else the crate's version. A window
/// finding a daemon of another build after an update offers to restart it.
const BUILD: &str = match option_env!("KAPTN_BUILD") {
    Some(b) => b,
    None => env!("CARGO_PKG_VERSION"),
};

/// The dev edition (built with `KAPTN_DEV_EDITION` set): everything, the unpolished features too
/// (Home and the Captain, flows, issues, changes and files, watches, remote access, worktree panes,
/// memory, agent options).
/// The public one refuses their requests (`engine::dev_only`) and runs none of their background work.
const DEV: bool = match option_env!("KAPTN_DEV_EDITION") {
    Some(v) => !v.is_empty(),
    None => false,
};

/// `text` (an agent's instructions) for this edition: the public one drops each block from a line
/// `<!-- dev -->` to a line `<!-- /dev -->`; the dev one keeps them, the marker lines aside.
fn edition(text: &str) -> String {
    let mut dev = false;
    let mut out = String::new();
    for line in text.split_inclusive('\n') {
        match line.trim() {
            "<!-- dev -->" => dev = true,
            "<!-- /dev -->" => dev = false,
            _ if DEV || !dev => out.push_str(line),
            _ => {}
        }
    }
    out
}

/// `KAPTN_STATE_DIR` runs a separate daemon with its own state (tests, a second setup). Each edition
/// has its own (`kaptn`, `kaptn-dev`), and a development window, `KAPTN_DEV`, one apart from both.
fn state_dir() -> PathBuf {
    let name = if std::env::var_os("KAPTN_DEV").is_some() {
        "kaptn-local"
    } else if DEV {
        "kaptn-dev"
    } else {
        "kaptn"
    };
    std::env::var_os("KAPTN_STATE_DIR").map(PathBuf::from).unwrap_or_else(|| dirs::data_local_dir().expect("no local data dir").join(name))
}

/// Runs `cmd` (stdin closed) for at most `limit`: whether it exited well, what it printed on stdout
/// and stderr. None: it couldn't start, or it took longer (it's killed). Both outputs are read as
/// it goes, so one that prints a lot never blocks on a full pipe.
fn output_within(cmd: &mut std::process::Command, limit: std::time::Duration) -> Option<(bool, String, String)> {
    use std::process::Stdio;
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let read = |pipe: Option<Box<dyn std::io::Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = vec![];
            let _ = pipe.map(|mut p| p.read_to_end(&mut bytes));
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let (out, err) = (read(child.stdout.take().map(|p| Box::new(p) as _)), read(child.stderr.take().map(|p| Box::new(p) as _)));
    let deadline = std::time::Instant::now() + limit;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    Some((status.success(), out.join().unwrap_or_default(), err.join().unwrap_or_default()))
}

fn main() -> anyhow::Result<()> {
    let rest = || std::env::args().skip(2).collect::<Vec<_>>();
    match std::env::args().nth(1).as_deref() {
        Some("daemon") => lifecycle::daemon(),
        Some("ensure") => lifecycle::ensure(),
        Some("restart") => cli::restart(),
        Some("notify") => cli::notify(&rest()),
        Some("statusline") => statusline::run(&state_dir()),
        Some("pane") => std::process::exit(cli::run(&rest())),
        Some("flow") => std::process::exit(cli::flow(&rest())),
        Some("home") => std::process::exit(cli::home(&rest())),
        Some("plan") => std::process::exit(cli::plan(&rest())),
        Some("alert") => std::process::exit(cli::alert(&rest())),
        Some("watch") => std::process::exit(cli::watch(&rest())),
        Some("note") => std::process::exit(cli::note(&rest())),
        Some("--version" | "version") => {
            println!("kaptn {BUILD}");
            Ok(())
        }
        None => lifecycle::open_window(),
        _ => {
            eprintln!("usage: kaptn (opens the window) | kaptn pane … (kaptn pane help) | kaptn flow … (kaptn flow help) | kaptn home … (kaptn home help) | kaptn note … (kaptn note help) | kaptn daemon | kaptn ensure | kaptn restart | kaptn notify <working|needs|done|idle>");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_edition_keeps_its_own_instructions() {
        let text = "both\n<!-- dev -->\ndev only\n<!-- /dev -->\nboth again\n";
        let want = if super::DEV { "both\ndev only\nboth again\n" } else { "both\nboth again\n" };
        assert_eq!(super::edition(text), want);
        // The shipped ones close every block they open.
        for md in [include_str!("../../skill/CAPTAIN.md"), include_str!("../../skill/SKILL.md")] {
            assert_eq!(md.matches("<!-- dev -->").count(), md.matches("<!-- /dev -->").count());
        }
    }

    #[test]
    fn the_public_edition_refuses_what_is_the_devs() {
        for req in [serde_json::json!({"t": "flowruns"}), serde_json::json!({"t": "captainsend", "text": "hi"})] {
            let req: crate::protocol::Req = serde_json::from_value(req).unwrap();
            assert!(super::engine::dev_only(&req).is_some());
        }
        let req: crate::protocol::Req = serde_json::from_value(serde_json::json!({"t": "list"})).unwrap();
        assert!(super::engine::dev_only(&req).is_none());
    }
}
