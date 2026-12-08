//! A helper agent's first instructions (`kaptn pane spawn --prompt`), and where its answer goes.
use crate::pane::Pane;
use crate::protocol::{Msg, PaneState};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// The folder a helper in `cwd` writes its answer in: `.kaptn/out`, or a read-only one's writable
/// folder (outside `cwd` when its rules close all of it).
pub fn answers_in(cwd: &Path, opts: &crate::protocol::AgentOpts) -> PathBuf {
    opts.read_only.as_ref().map_or_else(|| cwd.join(".kaptn").join("out"), PathBuf::from)
}

/// `<id>.md` in the pane's answers folder: where a helper agent writes its answer.
pub fn result_file(p: &Pane) -> PathBuf {
    answers_in(Path::new(&*p.cwd.lock().unwrap()), &p.opts).join(format!("{}.md", p.id))
}

/// The helper's answer, if it's a plain file in its answers folder: not a link to somewhere else
/// (whatever runs in the pane can make one, and the answer goes to the agent that asked).
pub fn read_result(p: &Pane) -> Msg {
    let file = result_file(p);
    let inside = |f: &std::path::Path| {
        let dir = std::fs::canonicalize(file.parent()?).ok()?;
        let real = std::fs::canonicalize(f).ok()?;
        (real.starts_with(dir) && std::fs::symlink_metadata(f).ok()?.is_file()).then_some(real)
    };
    if !file.exists() {
        return Msg::error(format!("no answer yet: {} doesn't exist", file.display()));
    }
    match inside(&file).map(std::fs::read_to_string) {
        Some(Ok(text)) => Msg::Result { text, path: file },
        Some(Err(e)) => Msg::error(format!("reading {}: {e}", file.display())),
        None => Msg::error(format!("{} isn't a file in the pane's answers folder", file.display())),
    }
}

/// Hands a new helper its task: written to `.kaptn/in/<id>.md` in its folder, with where to put the
/// answer, and a short pointer to it for the agent's command line (its TOML `prompt`). The task
/// itself never goes on the command line: Windows' `.cmd` shims mangle quotes, newlines and `&`.
/// An answer left by an earlier pane with this id (before a restart) is removed first.
/// `own_answer`: the prompt says where its result goes itself (a flow's node); else it goes in
/// `answers` (`answers_in`).
pub fn hand_off(cwd: &Path, id: u32, prompt: &str, own_answer: bool, answers: &Path) -> std::io::Result<String> {
    let dir = cwd.join(".kaptn");
    let _ = std::fs::remove_file(answers.join(format!("{id}.md")));
    ignore_kaptn(cwd)?;
    let to = if answers == dir.join("out") { format!(".kaptn/out/{id}.md in this folder") } else { answers.join(format!("{id}.md")).display().to_string() };
    let task = if own_answer { format!("{prompt}\n") } else { format!("{prompt}\n\nWhen you're done, write your complete answer to {to} (create the folder if needed).\n") };
    crate::files::write_atomic(&dir.join("in").join(format!("{id}.md")), task.as_bytes())?;
    Ok(format!("{HANDED}{id}.md in this folder. Read it and do it."))
}

/// How a helper's conversation opens: kaptn started it, not you (sessions.rs leaves those out).
pub const HANDED: &str = "Your task is in the file .kaptn/in/";

/// What an agent asks, from its screen: the line with the marker, unless that's one of the answers
/// ("❯ 1. Yes, I trust this folder"): then the marker.
pub fn question(screen: &str, marker: &str) -> String {
    let line = screen.lines().rfind(|l| l.contains(marker)).unwrap_or(marker);
    let option = line.trim_start_matches(|c: char| c.is_whitespace() || "│┃║|❯›>".contains(c)).split_once(['.', ')']).is_some_and(|(n, _)| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()));
    if option { format!("it asks: {marker}") } else { line.to_string() }
}

/// While one of the agent's own questions is on screen (`asks` in its TOML, e.g. trust this folder?),
/// the pane needs the user: agents ask these before any hook runs, and a question on screen looks
/// to activity tracking like work that went quiet. Once it's answered, the agent starts on its task
/// as if it had just been given it (`Pane::began`).
// ponytail: reads the screen every half second, until 20 s pass with no question on it (30 minutes
// at most).
pub fn watch_asks(p: Arc<Pane>, asks: Vec<String>) {
    if asks.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        let (mut asked, mut quiet) = (false, 0);
        for _ in 0..(30 * 60 * 2) {
            std::thread::sleep(Duration::from_millis(500));
            if p.watch().borrow().exited {
                return;
            }
            let screen = p.text(60);
            let ask = asks.iter().find(|a| screen.contains(a.as_str()));
            match (ask, asked) {
                (Some(a), false) => p.set_needs(Some(question(&screen, a)), false),
                (None, true) => {
                    p.set_state(PaneState::Idle);
                    p.began();
                }
                _ => {}
            }
            asked = ask.is_some();
            quiet = if asked { 0 } else { quiet + 1 };
            if quiet >= 40 {
                return;
            }
        }
    });
}

/// `<cwd>/.kaptn/` stays out of git: its own `.gitignore`, ignoring everything in it.
pub fn ignore_kaptn(cwd: &Path) -> std::io::Result<()> {
    let dir = cwd.join(".kaptn");
    if !dir.join(".gitignore").exists() {
        crate::files::write_atomic(&dir.join(".gitignore"), b"# kaptn's hand-offs between agents\n*\n")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn hand_off_writes_the_task_beside_the_answer() {
        let dir = std::env::temp_dir().join(format!("kaptn-prompt-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".kaptn/out")).unwrap();
        std::fs::write(dir.join(".kaptn/out/7.md"), "an old answer").unwrap();
        let arg = super::hand_off(&dir, 7, "Review \"this\" & that\nline two", false, &dir.join(".kaptn").join("out")).unwrap();
        assert!(!arg.contains(['"', '&', '\n', '%', '^', '<', '>', '|', '(']), "safe through cmd.exe: {arg}");
        let task = std::fs::read_to_string(dir.join(".kaptn/in/7.md")).unwrap();
        assert!(task.starts_with("Review \"this\" & that\nline two") && task.contains(".kaptn/out/7.md"));
        assert!(!dir.join(".kaptn/out/7.md").exists(), "the old answer is gone");
        assert!(dir.join(".kaptn/.gitignore").exists());
        // A read-only one whose rules close the folder: its answer goes where they leave writable.
        let elsewhere = dir.join("elsewhere");
        super::hand_off(&dir, 8, "look", false, &elsewhere).unwrap();
        assert!(std::fs::read_to_string(dir.join(".kaptn/in/8.md")).unwrap().contains(&elsewhere.join("8.md").display().to_string()));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
