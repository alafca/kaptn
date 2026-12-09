//! Notepads: Home's, the Captain's, and one per workspace (by its id), in `<state>/notes.json`.
//! Windows show and edit them; agents read and write them with `kaptn note` (a pane's own
//! workspace's, the Captain's own). A workspace closed keeps its note under its folder, and the
//! next workspace on that folder takes it back (`follow`).
use crate::engine::{Caller, St};
use crate::layout::Workspace;
use crate::protocol::Msg;
use crate::sessions::same_dir;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The notes by key: "home", "captain", a workspace's id, or "dir:<folder>" (a closed workspace's).
pub type Notes = BTreeMap<String, String>;

// ponytail: a note is at most 1 MB; it's a notepad.
const MAX: usize = 1 << 20;
const DIR: &str = "dir:";

static CHANGING: Mutex<()> = Mutex::new(());

fn file() -> PathBuf {
    crate::state_dir().join("notes.json")
}

pub fn list() -> Notes {
    crate::files::read_json(&file()).unwrap_or_default()
}

/// The note `which` names, for a caller in pane `pane`: "home", "captain", or a workspace (its id,
/// its name as the window shows it, or its folder); none: the caller's (its pane's workspace; the
/// Captain's own).
fn resolve(st: &St, which: Option<&str>, pane: Option<u32>, by: &Caller) -> anyhow::Result<String> {
    let which = which.map(str::trim).filter(|w| !w.is_empty());
    let captain = by.parent.and_then(crate::wake::Parent::thread).is_some() && by.pane.is_none();
    match which {
        Some("home" | "captain") if !crate::DEV => anyhow::bail!("Home's and the Captain's notepads are in kaptn's dev edition, not this one"),
        Some(k @ ("home" | "captain")) => return Ok(k.into()),
        None if captain => return Ok("captain".into()),
        _ => {}
    }
    let l = &st.layout.lock().unwrap().layout;
    match which {
        Some(w) => find(&l.workspaces, w),
        None => {
            let pane = pane.ok_or_else(|| anyhow::anyhow!("which notepad? --home or --workspace <name>"))?;
            let w = l.workspaces.iter().find(|w| w.tabs.iter().any(|t| t.root.as_ref().is_some_and(|r| r.leaves().contains(&pane))));
            Ok(w.ok_or_else(|| anyhow::anyhow!("this pane is in no workspace: say which, --workspace <name>"))?.id.clone())
        }
    }
}

/// The workspace `w` names (its id, name or folder): its id. Refused when it names several.
fn find(all: &[Workspace], w: &str) -> anyhow::Result<String> {
    let named: Vec<_> = all.iter().filter(|x| x.id == w || x.display_name().eq_ignore_ascii_case(w) || (!x.path.is_empty() && same_dir(Path::new(&x.path), Path::new(w)))).collect();
    match named[..] {
        [one] => Ok(one.id.clone()),
        [] => anyhow::bail!("no workspace {w}"),
        _ => anyhow::bail!("several workspaces are called {w}: give its folder"),
    }
}

/// The note `which` names (`resolve`).
pub fn read(st: &St, which: Option<&str>, pane: Option<u32>, by: &Caller) -> anyhow::Result<String> {
    let key = resolve(st, which, pane, by)?;
    Ok(list().remove(&key).unwrap_or_default())
}

/// The note `which` names set to `text` (added to it, on a line of its own, with `add`), to every
/// window: what it says now. The Captain's isn't a pane's to write: it reads it as the user's.
pub fn write(st: &St, which: Option<&str>, pane: Option<u32>, by: &Caller, text: &str, add: bool) -> anyhow::Result<String> {
    let key = resolve(st, which, pane, by)?;
    anyhow::ensure!(!(key == "captain" && by.pane.is_some()), "the Captain's notepad is the user's and the Captain's");
    change(st, |all| {
        let new = if add { added(all.get(&key).map_or("", String::as_str), text) } else { text.into() };
        anyhow::ensure!(new.len() <= MAX, "a note is 1 MB at most");
        if new.trim().is_empty() {
            all.remove(&key);
        } else {
            all.insert(key, new.clone());
        }
        Ok(new)
    })
}

/// Workspaces closed (in `before`, not `after`) keep their note under their folder; one new on a
/// folder takes the note kept there. Called as the layout changes.
pub fn follow(st: &St, before: &[(String, String)], after: &[Workspace]) {
    let gone: Vec<_> = before.iter().filter(|(id, _)| !after.iter().any(|w| &w.id == id)).cloned().collect();
    let new: Vec<_> = after.iter().filter(|w| !before.iter().any(|(id, _)| id == &w.id)).map(|w| (w.id.clone(), w.path.clone())).collect();
    // Nothing to move (most changes): the file isn't written.
    let all = list();
    if !gone.iter().any(|(id, _)| all.contains_key(id)) && (new.is_empty() || !all.keys().any(|k| k.starts_with(DIR))) {
        return;
    }
    if let Err(e) = change(st, |all| {
        moved(all, &gone, &new);
        Ok(())
    }) {
        eprintln!("notes: {e}");
    }
}

/// `follow`'s moves: `gone` and `new` as (id, folder).
fn moved(all: &mut Notes, gone: &[(String, String)], new: &[(String, String)]) {
    for (id, path) in gone.iter().filter(|(_, p)| !p.is_empty()) {
        if let Some(text) = all.remove(id) {
            let key = all.keys().find(|k| k.strip_prefix(DIR).is_some_and(|d| same_dir(Path::new(d), Path::new(path)))).cloned().unwrap_or(format!("{DIR}{path}"));
            let kept = all.remove(&key).unwrap_or_default();
            all.insert(key, added(&kept, &text));
        }
    }
    for (id, path) in new.iter().filter(|(_, p)| !p.is_empty()) {
        let key = all.keys().find(|k| k.strip_prefix(DIR).is_some_and(|d| same_dir(Path::new(d), Path::new(path)))).cloned();
        if let Some(text) = key.and_then(|k| all.remove(&k)) {
            all.insert(id.clone(), text);
        }
    }
}

/// The notes changed by `f` (never written over a file that couldn't be read), to every window.
fn change<R>(st: &St, f: impl FnOnce(&mut Notes) -> anyhow::Result<R>) -> anyhow::Result<R> {
    let (all, said) = crate::files::change_list(&file(), &CHANGING, f)?;
    let said = said?;
    st.emit(0, &Msg::Notes { notes: all });
    Ok(said)
}

/// `text` on a line of its own under `old`.
fn added(old: &str, text: &str) -> String {
    if old.trim().is_empty() { text.trim_end().into() } else { format!("{}\n{}", old.trim_end(), text.trim_end()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adding_puts_a_line_under_what_there_is() {
        assert_eq!(added("a\n\n", "b\n"), "a\nb");
        assert_eq!(added("  ", "b"), "b");
    }

    #[test]
    fn a_closed_workspace_keeps_its_note_for_the_next_on_its_folder() {
        let s = |a: &str, b: &str| (a.to_string(), b.to_string());
        let mut all: Notes = [s("w1", "milk"), s("w2", "eggs"), s("w3", "scratch")].into();
        moved(&mut all, &[s("w1", "/code/api"), s("w2", "/code/api/"), s("w3", "")], &[]);
        assert_eq!(all.get("dir:/code/api").map(String::as_str), Some("milk\neggs"), "two closed on one folder: both kept");
        assert_eq!(all.get("w3").map(String::as_str), Some("scratch"), "no folder: left as it was");
        moved(&mut all, &[], &[s("w9", "/code/api"), s("w8", "/code/web")]);
        assert_eq!((all.get("w9").map(String::as_str), all.len()), (Some("milk\neggs"), 2));
    }

    #[test]
    fn a_workspace_named_by_id_name_or_folder_and_never_two() {
        let ws = |id: &str, name: Option<&str>, path: &str| Workspace { id: id.into(), name: name.map(Into::into), path: path.into(), tabs: vec![], tab: String::new() };
        let all = [ws("a", None, "/code/api"), ws("b", Some("API"), "/x"), ws("c", None, "/code/web")];
        assert_eq!(find(&all, "c").unwrap(), "c");
        assert_eq!(find(&all, "/code/web/").unwrap(), "c");
        assert!(find(&all, "api").unwrap_err().to_string().contains("several"));
        assert!(find(&all, "nope").is_err());
    }
}
