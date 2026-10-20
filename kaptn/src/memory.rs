//! The memory files agents read, to read and edit from the window (agents/*.toml `[[memory]]`): an
//! account's own (Claude's CLAUDE.md in its config dir, Codex's AGENTS.md…), a folder's (CLAUDE.md,
//! AGENTS.md…), and the notes an agent keeps itself for the folder (Claude's auto memory). Which
//! files there are always comes from here: a window names one by its path, and only a path listed
//! here is read or written.
use crate::agents::{Account, Agent};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// One kind of memory file of an agent's.
#[derive(Deserialize, Clone)]
pub struct Spec {
    pub name: String,
    /// What it's for, as the window says it under the file's name.
    #[serde(default)]
    pub about: String,
    /// The account's own: relative to its config dir, or `~/…` (every account's, then).
    #[serde(default)]
    pub paths: Vec<String>,
    /// The folder's, relative to it.
    #[serde(default)]
    pub folder: Vec<String>,
    /// A folder of notes the agent keeps for the folder, relative to the config dir: its `*.md`
    /// files (`{slug}`: the folder as Claude names it under `projects/`).
    #[serde(default)]
    pub auto: Option<String>,
}

#[derive(Serialize, Debug)]
pub struct File {
    pub path: PathBuf,
    pub name: String,
    pub about: String,
    /// Whose: "folder", an account's id, or an agent's id (a file each of its accounts reads).
    pub group: String,
    pub text: String,
    pub exists: bool,
}

/// The first of `candidates` that exists, else the first.
fn first(candidates: Vec<PathBuf>) -> Option<PathBuf> {
    candidates.iter().find(|p| p.exists()).or(candidates.first()).cloned()
}

/// The memory files of `accounts` (each with its agent and config dir) and of the folder `cwd`, each
/// once (agents share a folder's AGENTS.md; an agent's `~/…` file is every account's).
pub fn list(accounts: &[(&Agent, Account, PathBuf)], cwd: &Path) -> Vec<File> {
    let mut out: Vec<File> = vec![];
    let mut add = |path: PathBuf, name: String, about: &str, group: &str| {
        if out.iter().any(|f| crate::sessions::same_dir(&f.path, &path)) {
            return;
        }
        let text = std::fs::read_to_string(&path);
        let exists = text.is_ok();
        // One that's there but can't be read (not text) isn't offered: saving would replace it.
        if text.as_ref().is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound) {
            return;
        }
        out.push(File { path, name, about: about.into(), group: group.into(), text: text.unwrap_or_default(), exists });
    };
    for (agent, account, dir) in accounts {
        for s in &agent.memory {
            let shared = s.paths.iter().any(|p| p.starts_with("~/"));
            if let Some(p) = first(s.paths.iter().map(|p| if p.starts_with("~/") { crate::agents::expand(p) } else { dir.join(p) }).collect()) {
                add(p, s.name.clone(), &s.about, if shared { &agent.id } else { &account.id });
            }
            if let Some(p) = first(s.folder.iter().map(|f| cwd.join(f)).collect()) {
                add(p, s.name.clone(), &s.about, "folder");
            }
            for p in s.auto.as_deref().map(|a| notes(&dir.join(a.replace("{slug}", &crate::sessions::claude_slug(cwd))))).unwrap_or_default() {
                let file = p.file_name().unwrap_or_default().to_string_lossy().to_string();
                add(p, file, &s.about, &account.id);
            }
        }
    }
    out
}

/// The `*.md` files directly in `dir`, by name.
fn notes(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "md")).collect();
    files.sort();
    files
}

/// Saves `text` to the listed file at `path`, unless it changed since the window read it (`was`):
/// agents write their memory too, and that mustn't be lost.
pub fn save(files: &[File], path: &Path, was: &str, text: &str) -> anyhow::Result<()> {
    let f = files.iter().find(|f| crate::sessions::same_dir(&f.path, path)).ok_or_else(|| anyhow::anyhow!("{} isn't a memory file kaptn knows", path.display()))?;
    anyhow::ensure!(f.text == was, "{} changed since you opened it (an agent may have written it): read it again to see what's there now", f.path.display());
    crate::files::write_atomic(&f.path, text.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_files_listed_once_and_saved_only_unchanged() {
        let root = std::env::temp_dir().join(format!("kaptn-memory-{}", std::process::id()));
        let (cwd, a1, a2) = (root.join("repo"), root.join("a1"), root.join("a2"));
        let notes = a1.join("projects").join(crate::sessions::claude_slug(&cwd)).join("memory");
        std::fs::create_dir_all(&notes).unwrap();
        std::fs::create_dir_all(cwd.join(".claude")).unwrap();
        std::fs::write(cwd.join(".claude/CLAUDE.md"), "folder rules").unwrap();
        std::fs::write(notes.join("MEMORY.md"), "- a note").unwrap();
        let agent = crate::agents::agent("claude").unwrap();
        let account = |id: &str| Account { id: id.into(), agent: "claude".into(), name: id.into(), existing: false };
        let all = || list(&[(agent, account("a1"), a1.clone()), (agent, account("a2"), a2.clone())], &cwd);
        let files = all();
        let names: Vec<_> = files.iter().map(|f| (f.name.as_str(), f.group.as_str(), f.exists)).collect();
        assert_eq!(
            names,
            [("CLAUDE.md", "a1", false), ("CLAUDE.md", "folder", true), ("CLAUDE.local.md", "folder", false), ("MEMORY.md", "a1", true), ("CLAUDE.md", "a2", false)],
            "each account's, the folder's once (the one there is), its notes"
        );
        assert_eq!(files[1].path, cwd.join(".claude/CLAUDE.md"));

        save(&files, &a1.join("CLAUDE.md"), "", "mine").unwrap();
        assert_eq!(std::fs::read_to_string(a1.join("CLAUDE.md")).unwrap(), "mine", "a missing one is made");
        std::fs::write(notes.join("MEMORY.md"), "- the agent's new note").unwrap();
        assert!(save(&all(), &notes.join("MEMORY.md"), "- a note", "mine").is_err(), "changed since it was read: refused");
        assert_eq!(std::fs::read_to_string(notes.join("MEMORY.md")).unwrap(), "- the agent's new note");
        assert!(save(&all(), &root.join("elsewhere.md"), "", "x").is_err(), "only a listed file");
        std::fs::remove_dir_all(&root).unwrap();
    }
}
