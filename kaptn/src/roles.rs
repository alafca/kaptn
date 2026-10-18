//! Roles for flow nodes: the built-in ones (coder, reviewer, planner), and the user's own, files of
//! a name, instructions, and the built-in role whose result they give (`shape`), so conditions on
//! verdicts still work. A flow names a role; when it's read, the role's shape and instructions go
//! into the node, so a run keeps the role as it was when it started.
use crate::flow::Role;
use crate::flowfile::{own, valid};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// A role file: `.kaptn/roles/<name>.toml` in the folder, or `<state>/roles/<name>.toml`.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct RoleFile {
    #[serde(default)]
    pub description: String,
    /// The result it gives: a coder's, a reviewer's or a planner's.
    pub shape: Role,
    /// What every node in this role is told, before its own task.
    pub instructions: String,
}

/// A role there is: its file's name, what's in it, and where it's from: "folder" or "kaptn" (the
/// user's own).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct RoleDef {
    pub name: String,
    #[serde(flatten)]
    pub file: RoleFile,
    pub from: String,
}

pub const BUILTIN: [&str; 3] = ["coder", "reviewer", "planner"];

/// The role called `name`: the folder's, else the user's own.
pub fn find(name: &str, cwd: &Path) -> anyhow::Result<RoleDef> {
    anyhow::ensure!(valid(name), "role {name:?}: letters, digits, - and _ only");
    let (_, path, from) = own(cwd, "roles").into_iter().find(|(n, _, _)| n == name).ok_or_else(|| anyhow::anyhow!("no role {name:?} (in .kaptn/roles/, kaptn's roles, or built in: {})", BUILTIN.join(", ")))?;
    let file: RoleFile = toml::from_str(&std::fs::read_to_string(&path)?).map_err(|e| anyhow::anyhow!("role {name}: {e}"))?;
    Ok(RoleDef { name: name.into(), file, from: from.into() })
}

/// Every role there is for a folder: the folder's own first, then the user's (one the folder has
/// already is left out). Files that don't parse are left out too.
pub fn list(cwd: &Path) -> Vec<RoleDef> {
    let mut out: Vec<RoleDef> = vec![];
    for (name, _, _) in own(cwd, "roles") {
        if !out.iter().any(|r| r.name == name)
            && let Ok(r) = find(&name, cwd)
        {
            out.push(r);
        }
    }
    out
}

/// Saves a new role, in the folder (`.kaptn/roles/`, shared with the repo) or the user's own (every
/// folder); where it went. Not over one there is: another file of that name would replace it, or
/// hide it (the folder's hides the user's).
pub fn save(name: &str, r: &RoleFile, to_folder: bool, cwd: &Path) -> anyhow::Result<PathBuf> {
    anyhow::ensure!(valid(name) && !BUILTIN.contains(&name), "a role's name: letters, digits, - and _, and not a built-in one's");
    anyhow::ensure!(!r.instructions.trim().is_empty(), "a role needs its instructions");
    if let Some((_, path, _)) = own(cwd, "roles").into_iter().find(|(n, _, _)| n == name) {
        anyhow::bail!("there's a role {name} already ({}): give this one another name", path.display());
    }
    crate::flowfile::write_own(cwd, "roles", name, to_folder, &toml::to_string(r)?)
}

/// A flow's TOML with its nodes' own roles resolved: `role` becomes the role's shape, and the node
/// keeps the role's name and instructions (`role_name`, `instructions`).
pub fn resolve(flow: &mut toml::Table, cwd: &Path) -> anyhow::Result<()> {
    let Some(nodes) = flow.get_mut("node").and_then(|n| n.as_array_mut()) else { return Ok(()) };
    for node in nodes.iter_mut().filter_map(|n| n.as_table_mut()) {
        let Some(name) = node.get("role").and_then(|r| r.as_str()).filter(|r| !BUILTIN.contains(r)).map(String::from) else { continue };
        let r = find(&name, cwd)?;
        let shape = toml::Value::try_from(r.file.shape)?;
        node.insert("role".into(), shape);
        node.insert("role_name".into(), name.into());
        node.entry("instructions").or_insert(r.file.instructions.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_flow_names_a_role_and_gets_its_shape_and_instructions() {
        let cwd = std::env::temp_dir().join(format!("kaptn-roles-{}", std::process::id()));
        let dir = cwd.join(".kaptn").join("roles");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("security.toml"), "shape = \"reviewer\"\ninstructions = \"Look for injection and secrets.\"\ndescription = \"Security\"\n").unwrap();
        std::fs::write(dir.join("broken.toml"), "nope").unwrap();
        let mut t: toml::Table = toml::from_str("name = \"x\"\n[[node]]\nid = \"a\"\nagent = \"claude\"\nrole = \"security\"\ntask = \"t\"\n[[node]]\nid = \"b\"\nagent = \"claude\"\nrole = \"coder\"\ntask = \"t\"\n").unwrap();
        resolve(&mut t, &cwd).unwrap();
        let f: crate::flow::Flow = t.try_into().unwrap();
        assert_eq!((f.nodes[0].role, f.nodes[0].role_name.as_deref(), f.nodes[0].instructions.as_str()), (Role::Reviewer, Some("security"), "Look for injection and secrets."));
        assert_eq!((f.nodes[1].role, f.nodes[1].role_name.as_deref()), (Role::Coder, None), "a built-in one stays as it is");
        assert_eq!(list(&cwd).iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), ["security"], "a file that doesn't parse is left out");
        let mine = RoleFile { description: String::new(), shape: Role::Planner, instructions: "Plan small steps.".into() };
        save("stepper", &mine, true, &cwd).unwrap();
        assert_eq!(find("stepper", &cwd).unwrap().file, mine, "saved, it reads back the same");
        assert!(save("coder", &mine, true, &cwd).is_err(), "a built-in role's name is taken");
        assert!(save("stepper", &mine, false, &cwd).is_err(), "so is one there is: saved, it would be hidden");
        let mut unknown: toml::Table = toml::from_str("name = \"x\"\n[[node]]\nid = \"a\"\nrole = \"nobody\"\n").unwrap();
        assert!(resolve(&mut unknown, &cwd).unwrap_err().to_string().contains("no role \"nobody\""));
        std::fs::remove_dir_all(&cwd).unwrap();
    }
}
