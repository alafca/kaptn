//! A helper agent's first instructions (`kaptn pane spawn --prompt`), and where its answer goes.
use crate::pane::Pane;
use crate::protocol::{Msg, PaneState};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// `.kaptn/out/<id>.md` in the pane's folder: where a helper agent writes its answer.
pub fn result_file(p: &Pane) -> PathBuf {
    PathBuf::from(&*p.cwd.lock().unwrap()).join(".kaptn").join("out").join(format!("{}.md", p.id))
}

/// The helper's answer, if it's a plain file inside the pane's folder: not a link to somewhere else
/// (whatever runs in the pane can make one, and the answer goes to the agent that asked).
pub fn read_result(p: &Pane) -> Msg {
    let file = result_file(p);
    let inside = |f: &std::path::Path| {
        let dir = std::fs::canonicalize(&*p.cwd.lock().unwrap()).ok()?;
        let real = std::fs::canonicalize(f).ok()?;
        (real.starts_with(dir) && std::fs::symlink_metadata(f).ok()?.is_file()).then_some(real)
    };
    if !file.exists() {
        return Msg::error(format!("no answer yet: {} doesn't exist", file.display()));
    }
    match inside(&file).map(std::fs::read_to_string) {
        Some(Ok(text)) => Msg::Result { text, path: file },
        Some(Err(e)) => Msg::error(format!("reading {}: {e}", file.display())),
        None => Msg::error(format!("{} isn't a file in the pane's folder", file.display())),
    }
}

/// Types the first instructions into a new agent pane. Typed rather than passed on the command line,
/// which mangles quotes, newlines and `&` through Windows' `.cmd` shims.
pub fn deliver(p: Arc<Pane>, prompt: String, asks: Vec<String>) {
    // An answer from an earlier pane with this id (after a restart) mustn't pass for this one's.
    let _ = std::fs::remove_file(result_file(&p));
    let text = format!("{prompt}\n\nWhen you're done, write your complete answer to .kaptn/out/{}.md in this folder (create the folder if needed).", p.id);
    std::thread::spawn(move || {
        for attempt in 1..=5 {
            if !wait_until_ready(&p, &asks) {
                return eprintln!("pane {}: gave up waiting for the agent's input", p.id);
            }
            eprintln!("pane {}: typing its prompt (try {attempt})", p.id);
            p.send_text(&text, false);
            if in_input_box(&p, &prompt) {
                std::thread::sleep(Duration::from_millis(150));
                return p.input(b"\r");
            }
        }
        eprintln!("pane {}: the agent didn't take its prompt after 5 tries", p.id);
    });
}

/// Until the agent can take a prompt: bracketed paste is on (its input is up), none of its own
/// questions is on screen (`asks` in its TOML; while one is, the pane needs you), and the screen has
/// been still for a second. False if the pane is gone or 30 minutes pass.
fn wait_until_ready(p: &Pane, asks: &[String]) -> bool {
    let (mut last, mut steady, mut asked) = (String::new(), 0, false);
    for i in 0..(30 * 60 * 4) {
        if i % 40 == 0 {
            eprintln!("pane {}: waiting for its input (paste {}, still {steady}, asking {asked})", p.id, p.accepts_paste());
        }
        std::thread::sleep(Duration::from_millis(250));
        let screen = p.text(60);
        let asking = asks.iter().any(|a| screen.contains(a.as_str()));
        if asking != asked {
            asked = asking;
            p.set_state(if asking { PaneState::Needs } else { PaneState::Idle });
        }
        steady = if screen == last { steady + 1 } else { 0 };
        last = screen;
        if !asking && steady >= 4 && p.accepts_paste() {
            return true;
        }
    }
    false
}

/// Whether the prompt just typed (without Enter) shows in the agent's input box within 3 seconds.
/// An agent still starting up can drop what's typed even with its input box drawn; then the caller
/// types it again. Checked on the box rather than on states: startup animations look like work.
fn in_input_box(p: &Pane, prompt: &str) -> bool {
    // Long pastes show as a "[Pasted …]" marker in all three agents' input boxes, short ones as text.
    let head: String = prompt.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default().chars().take(30).collect();
    (0..12).any(|_| {
        std::thread::sleep(Duration::from_millis(250));
        let screen = p.text(60);
        screen.contains("[Pasted") || screen.contains(head.trim())
    })
}
