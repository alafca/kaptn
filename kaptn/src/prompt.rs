//! A helper agent's first instructions (`kaptn pane spawn --prompt`), and where its answer goes.
use crate::pane::Pane;
use crate::protocol::{Msg, PaneState};
use std::path::{Path, PathBuf};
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

/// Hands a new helper its task: written to `.kaptn/in/<id>.md` in its folder, with where to put the
/// answer, and a short pointer to it for the agent's command line (its TOML `prompt`). The task
/// itself never goes on the command line: Windows' `.cmd` shims mangle quotes, newlines and `&`.
/// An answer left by an earlier pane with this id (before a restart) is removed first.
pub fn hand_off(cwd: &Path, id: u32, prompt: &str) -> std::io::Result<String> {
    let dir = cwd.join(".kaptn");
    let _ = std::fs::remove_file(dir.join("out").join(format!("{id}.md")));
    if !dir.join(".gitignore").exists() {
        crate::files::write_atomic(&dir.join(".gitignore"), b"# kaptn's hand-offs between agents\n*\n")?;
    }
    let task = format!("{prompt}\n\nWhen you're done, write your complete answer to .kaptn/out/{id}.md in this folder (create the folder if needed).\n");
    crate::files::write_atomic(&dir.join("in").join(format!("{id}.md")), task.as_bytes())?;
    Ok(format!("Your task is in the file .kaptn/in/{id}.md in this folder. Read it and do it."))
}

/// Until the agent starts on its task: while one of its own questions is on screen (`asks` in its
/// TOML, e.g. trust this folder?), the pane needs the user. Agents ask these before any hook runs.
// ponytail: reads the screen every half second until the first turn starts (30 minutes at most).
pub fn watch_asks(p: Arc<Pane>, asks: Vec<String>) {
    if asks.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        let mut asked = false;
        for _ in 0..(30 * 60 * 2) {
            std::thread::sleep(Duration::from_millis(500));
            let status = *p.watch().borrow();
            if status.exited || matches!(status.state, PaneState::Working | PaneState::Done) {
                return;
            }
            let screen = p.text(60);
            let asking = asks.iter().any(|a| screen.contains(a.as_str()));
            if asking != asked {
                asked = asking;
                match asks.iter().find(|a| screen.contains(a.as_str())) {
                    Some(a) => p.set_needs(Some(format!("it asks: {a}"))),
                    None => p.set_state(PaneState::Idle),
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn hand_off_writes_the_task_beside_the_answer() {
        let dir = std::env::temp_dir().join(format!("kaptn-prompt-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".kaptn/out")).unwrap();
        std::fs::write(dir.join(".kaptn/out/7.md"), "an old answer").unwrap();
        let arg = super::hand_off(&dir, 7, "Review \"this\" & that\nline two").unwrap();
        assert!(!arg.contains(['"', '&', '\n', '%', '^', '<', '>', '|', '(']), "safe through cmd.exe: {arg}");
        let task = std::fs::read_to_string(dir.join(".kaptn/in/7.md")).unwrap();
        assert!(task.starts_with("Review \"this\" & that\nline two") && task.contains(".kaptn/out/7.md"));
        assert!(!dir.join(".kaptn/out/7.md").exists(), "the old answer is gone");
        assert!(dir.join(".kaptn/.gitignore").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
