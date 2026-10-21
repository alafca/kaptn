//! Home's projects (Recent): every folder you've had a workspace, a pane or a conversation in, newest
//! first, and the groups you put them in (`<state>/projects.json`). A group is every project under
//! one of its `roots`, plus the `folders` picked by hand. Worktrees kaptn made (a `.git` file, not a
//! folder) aren't projects of their own, and nor is the home folder.
use crate::engine::St;
use crate::sessions::{same_dir, within};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(default)]
pub struct Groups {
    pub groups: Vec<Group>,
    /// Folders not to list.
    pub hidden: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
#[serde(default)]
pub struct Group {
    pub name: String,
    pub roots: Vec<String>,
    pub folders: Vec<String>,
}

#[derive(Serialize, Debug)]
pub struct Project {
    pub path: String,
    /// When something last happened there (unix ms): a conversation, or now for an open pane.
    pub updated: i64,
    /// The agents that worked there.
    pub agents: Vec<String>,
    /// Its open panes, and how many of them need you.
    pub panes: u32,
    pub needs: u32,
    pub branch: Option<String>,
    /// The groups it's in, by name.
    pub groups: Vec<String>,
}

fn file() -> PathBuf {
    crate::state_dir().join("projects.json")
}

pub fn load() -> Groups {
    crate::files::read_json(&file()).unwrap_or_default()
}

/// Saves the groups (a window's, or `kaptn home group`'s); refused when they're not sensible.
pub fn save(g: &Groups) -> anyhow::Result<()> {
    let folders = g.groups.iter().flat_map(|x| x.roots.iter().chain(&x.folders)).chain(&g.hidden);
    anyhow::ensure!(g.groups.len() <= 100 && g.groups.iter().all(|x| !x.name.trim().is_empty() && x.name.len() <= 60), "a group needs a name (60 characters at most)");
    anyhow::ensure!(folders.clone().count() <= 2000 && folders.into_iter().all(|f| f.len() < 1024), "too many folders");
    crate::files::write_atomic(&file(), &serde_json::to_vec_pretty(g)?)?;
    Ok(())
}

/// `kaptn home group`: adds `roots` and `folders` to group `name` (made if it's new), or with `remove`
/// takes them out (none given: the group goes). Folders compare as the OS does.
pub fn edit_group(g: &mut Groups, name: &str, roots: Vec<String>, folders: Vec<String>, remove: bool) -> anyhow::Result<()> {
    let at = g.groups.iter().position(|x| x.name.eq_ignore_ascii_case(name));
    let has = |list: &[String], d: &str| list.iter().any(|x| same_dir(Path::new(x), Path::new(d)));
    if remove {
        let i = at.ok_or_else(|| anyhow::anyhow!("no group {name}"))?;
        if roots.is_empty() && folders.is_empty() {
            g.groups.remove(i);
            return Ok(());
        }
        let x = &mut g.groups[i];
        x.roots.retain(|r| !has(&roots, r));
        x.folders.retain(|f| !has(&folders, f));
        return Ok(());
    }
    let i = at.unwrap_or_else(|| (g.groups.push(Group { name: name.into(), ..Default::default() }), g.groups.len() - 1).1);
    let x = &mut g.groups[i];
    for r in roots {
        if !has(&x.roots, &r) {
            x.roots.push(r);
        }
    }
    for f in folders {
        if !has(&x.folders, &f) {
            x.folders.push(f);
        }
    }
    Ok(())
}

/// The projects, newest first.
pub fn list(st: &St) -> Vec<Project> {
    let mut seen: Vec<(String, i64, Option<String>)> = crate::engine::conversations(st).into_iter().map(|c| (c.found.cwd, c.found.updated, Some(c.agent))).collect();
    let now = crate::resume::now() * 1000;
    let panes = st.all_panes();
    for p in panes.iter().filter(|p| !p.login && p.tree.is_none()) {
        seen.push((p.cwd.lock().unwrap().clone(), now, p.agent.as_ref().map(|(a, _)| a.clone())));
    }
    for w in st.layout.lock().unwrap().layout.workspaces.iter() {
        seen.push((w.path.clone(), 0, None));
    }
    let panes: Vec<_> = panes.iter().filter(|p| !p.login).map(|p| (PathBuf::from(&*p.cwd.lock().unwrap()), p.state() == crate::protocol::PaneState::Needs)).collect();
    let g = load();
    let mut out = merge(seen, dirs::home_dir().as_deref(), &g);
    for p in &mut out {
        let here: Vec<_> = panes.iter().filter(|(cwd, _)| within(cwd, Path::new(&p.path))).collect();
        p.panes = here.len() as u32;
        p.needs = here.iter().filter(|(_, needs)| *needs).count() as u32;
        p.branch = branch(Path::new(&p.path));
    }
    out
}

/// One project per folder (as the OS compares them), newest first, its groups named; hidden ones,
/// the home folder and kaptn's worktrees left out.
fn merge(seen: Vec<(String, i64, Option<String>)>, home: Option<&Path>, g: &Groups) -> Vec<Project> {
    let mut out: Vec<Project> = vec![];
    for (path, updated, agent) in seen {
        let p = Path::new(&path);
        let skip = path.is_empty() || home.is_some_and(|h| same_dir(p, h)) || g.hidden.iter().any(|h| same_dir(p, Path::new(h)));
        if skip {
            continue;
        }
        let at = match out.iter().position(|x| same_dir(Path::new(&x.path), p)) {
            Some(i) => i,
            None => {
                out.push(Project { path: path.trim_end_matches(['/', '\\']).into(), updated: 0, agents: vec![], panes: 0, needs: 0, branch: None, groups: vec![] });
                out.len() - 1
            }
        };
        let x = &mut out[at];
        x.updated = x.updated.max(updated);
        if let Some(a) = agent.filter(|a| !x.agents.contains(a)) {
            x.agents.push(a);
        }
    }
    // Once per folder, not per conversation.
    out.retain(|x| !Path::new(&x.path).join(".git").is_file());
    for x in &mut out {
        let p = Path::new(&x.path);
        x.groups = g.groups.iter().filter(|gr| gr.roots.iter().any(|r| within(p, Path::new(r))) || gr.folders.iter().any(|f| same_dir(p, Path::new(f)))).map(|gr| gr.name.clone()).collect();
    }
    out.sort_by_key(|x| std::cmp::Reverse(x.updated));
    out
}

/// The branch checked out in `dir`'s repository (its `.git/HEAD`), if it's one.
fn branch(dir: &Path) -> Option<String> {
    let head = std::fs::read_to_string(dir.join(".git").join("HEAD")).ok()?;
    Some(head.trim().strip_prefix("ref: refs/heads/")?.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_merge_by_folder_newest_first_with_their_groups() {
        let g = Groups { groups: vec![Group { name: "in2ai".into(), roots: vec!["/code/in2ai".into()], folders: vec!["/other/x".into()] }], hidden: vec!["/tmp/scratch".into()] };
        let seen = vec![
            ("/code/in2ai/api".into(), 100, Some("claude".into())),
            ("/code/in2ai/api/".into(), 300, Some("codex".into())),
            ("/other/x".into(), 200, None),
            ("/tmp/scratch".into(), 900, None),
            ("/home/me".into(), 999, None),
            ("".into(), 0, None),
            ("/code/in2ai-site".into(), 50, None),
        ];
        let out = merge(seen, Some(Path::new("/home/me")), &g);
        let rows: Vec<_> = out.iter().map(|p| (p.path.as_str(), p.updated, p.agents.join(","), p.groups.join(","))).collect();
        assert_eq!(rows, vec![("/code/in2ai/api", 300, "claude,codex".into(), "in2ai".into()), ("/other/x", 200, "".into(), "in2ai".into()), ("/code/in2ai-site", 50, "".into(), "".into())]);
    }

    #[test]
    fn groups_edited_as_folders_compare() {
        let mut g = Groups::default();
        edit_group(&mut g, "in2ai", vec!["/code/in2ai".into()], vec!["/x/a".into()], false).unwrap();
        edit_group(&mut g, "IN2AI", vec!["/code/in2ai/".into()], vec![], false).unwrap();
        assert_eq!((g.groups.len(), g.groups[0].roots.len()), (1, 1), "the same group, the same root");
        edit_group(&mut g, "in2ai", vec![], vec!["/x/a/".into()], true).unwrap();
        assert!(g.groups[0].folders.is_empty(), "removed, written differently");
        edit_group(&mut g, "in2ai", vec![], vec![], true).unwrap();
        assert!(g.groups.is_empty() && edit_group(&mut g, "nope", vec![], vec![], true).is_err());
    }
}
