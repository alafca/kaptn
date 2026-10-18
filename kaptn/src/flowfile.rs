//! Flow files for the editor: which flows there are, one as the editor edits it (its TOML as JSON,
//! roles as written), the checker's problems with a draft, and saving one back as TOML a person can
//! read and edit too (keys in a set order, tasks as multi-line strings).
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const BUILTIN: &[(&str, &str)] = &[("review", include_str!("../../flows/review.toml")), ("review-one", include_str!("../../flows/review-one.toml"))];

/// A flow there is for a folder: built in, the folder's own (`.kaptn/flows/`), or the user's (kaptn's).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct FlowFile {
    pub name: String,
    pub from: &'static str,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<PathBuf>,
}

/// The folder a window means: a workspace with none (`""`) is the home folder, as its panes are.
pub fn folder(cwd: &str) -> PathBuf {
    if cwd.is_empty() { dirs::home_dir().unwrap_or_else(|| ".".into()) } else { PathBuf::from(cwd) }
}

fn dirs(cwd: &Path) -> [(PathBuf, &'static str); 2] {
    [(cwd.join(".kaptn").join("flows"), "folder"), (crate::state_dir().join("flows"), "kaptn")]
}

/// A flow's name: what its file can be called.
pub fn valid(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The folder's flows, then the user's, then the built-in ones (a name earlier in that order hides
/// the same name later, as `runner::find` looks them up).
pub fn list(cwd: &Path) -> Vec<FlowFile> {
    let mut out: Vec<FlowFile> = vec![];
    let describe = |src: &str| toml::from_str::<toml::Table>(src).ok().and_then(|t| t.get("description")?.as_str().map(String::from)).unwrap_or_default();
    for (dir, from) in dirs(cwd) {
        let mut files: Vec<PathBuf> = std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "toml")).collect();
        files.sort();
        for p in files {
            let Some(name) = p.file_stem().and_then(|s| s.to_str()).filter(|n| valid(n)).map(String::from) else { continue };
            if !out.iter().any(|f| f.name == name) {
                out.push(FlowFile { description: describe(&std::fs::read_to_string(&p).unwrap_or_default()), name, from, path: Some(p) });
            }
        }
    }
    for (name, src) in BUILTIN {
        if !out.iter().any(|f| f.name == *name) {
            out.push(FlowFile { name: name.to_string(), from: "builtin", description: describe(src), path: None });
        }
    }
    out
}

/// A flow as the editor edits it: its TOML as JSON, nothing resolved.
pub fn get(name: &str, cwd: &Path) -> anyhow::Result<(FlowFile, Value)> {
    let f = list(cwd).into_iter().find(|f| f.name == name).ok_or_else(|| anyhow::anyhow!("no flow {name:?}"))?;
    let src = match &f.path {
        Some(p) => std::fs::read_to_string(p)?,
        None => BUILTIN.iter().find(|(n, _)| *n == name).map(|(_, s)| s.to_string()).unwrap_or_default(),
    };
    let t: toml::Table = toml::from_str(&src)?;
    Ok((f, serde_json::to_value(t)?))
}

/// What the checker says of a draft (empty: it's fine to run), roles found for `cwd`.
pub fn check(flow: &Value, cwd: &Path) -> Vec<String> {
    match crate::runner::parse(&to_toml(flow), cwd) {
        Ok(_) => vec![],
        Err(e) => e.to_string().lines().map(String::from).collect(),
    }
}

/// Saves `flow` as `name`, in the folder (`.kaptn/flows/`, shared with the repo) or kaptn's (the
/// user's own, every folder); a draft with problems is saved too. Where, and its problems.
pub fn save(name: &str, to_folder: bool, flow: &Value, cwd: &Path) -> anyhow::Result<(PathBuf, Vec<String>)> {
    anyhow::ensure!(valid(name), "a flow's name: letters, digits, - and _ only");
    let mut flow = flow.clone();
    flow["name"] = name.into();
    let (dir, _) = dirs(cwd)[if to_folder { 0 } else { 1 }].clone();
    std::fs::create_dir_all(&dir)?;
    if to_folder {
        crate::prompt::ignore_kaptn(cwd)?;
    }
    let path = dir.join(format!("{name}.toml"));
    crate::files::write_atomic(&path, to_toml(&flow).as_bytes())?;
    Ok((path, check(&flow, cwd)))
}

const TOP: &[&str] = &["name", "description", "minutes", "budget", "input_file"];
const NODE: &[&str] = &["id", "agent", "account", "role", "model", "effort", "access", "run", "ask", "exit", "after", "when", "again", "rounds", "pane", "minutes", "budget", "at", "instructions", "task"];

/// A flow (as JSON) as TOML: the keys in the order a person writes them, `[vars]`, then each
/// `[[node]]`; JSON nulls left out.
pub fn to_toml(flow: &Value) -> String {
    let empty = serde_json::Map::new();
    let obj = flow.as_object().unwrap_or(&empty);
    let mut out = String::new();
    keys(&mut out, obj, TOP, &["vars", "node"]);
    if let Some(vars) = obj.get("vars").and_then(Value::as_object).filter(|v| !v.is_empty()) {
        out += "\n[vars]\n";
        keys(&mut out, vars, &[], &[]);
    }
    for node in obj.get("node").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
        out += "\n[[node]]\n";
        keys(&mut out, node, NODE, &[]);
    }
    out
}

/// `obj`'s keys as `key = value` lines: those in `first` in that order, then the rest as they come,
/// but not those in `skip`.
fn keys(out: &mut String, obj: &serde_json::Map<String, Value>, first: &[&str], skip: &[&str]) {
    let rest = obj.keys().map(String::as_str).filter(|k| !first.contains(k) && !skip.contains(k));
    for k in first.iter().copied().chain(rest.collect::<Vec<_>>()) {
        if let Some(v) = obj.get(k).and_then(value) {
            *out += &format!("{} = {v}\n", key(k));
        }
    }
}

fn key(k: &str) -> String {
    if !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') { k.to_string() } else { serde_json::to_string(k).unwrap_or_default() }
}

/// A JSON value as TOML; None for null (TOML has none). A string with line breaks is a multi-line one.
fn value(v: &Value) -> Option<String> {
    Some(match v {
        Value::Null => return None,
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        // A literal multi-line string needs no escapes; one that holds ''' gets the escaped kind.
        Value::String(s) if s.contains('\n') && !s.contains("'''") => format!("'''\n{s}'''"),
        Value::String(s) if s.contains('\n') => format!("\"\"\"\n{}\"\"\"", s.replace('\\', "\\\\").replace("\"\"\"", "\"\"\\\"")),
        // JSON's string escapes are TOML's too.
        Value::String(s) => serde_json::to_string(s).ok()?,
        Value::Array(a) => format!("[{}]", a.iter().filter_map(value).collect::<Vec<_>>().join(", ")),
        Value::Object(o) => format!("{{ {} }}", o.iter().filter_map(|(k, v)| Some(format!("{} = {}", key(k), value(v)?))).collect::<Vec<_>>().join(", ")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_flow_goes_to_toml_and_back_the_same() {
        for (name, src) in BUILTIN {
            let t: toml::Table = toml::from_str(src).unwrap();
            let json = serde_json::to_value(&t).unwrap();
            let back: toml::Table = toml::from_str(&to_toml(&json)).unwrap_or_else(|e| panic!("{name}: {e}\n{}", to_toml(&json)));
            assert_eq!(back, t, "{name} survives the round trip");
        }
        let odd = serde_json::json!({"name": "x", "node": [{"id": "a", "agent": "claude", "task": "has ''' and \"\"\" and \\ in it\nsecond line\n", "at": [10.5, 20], "when": null}]});
        let text = to_toml(&odd);
        let back: toml::Table = toml::from_str(&text).unwrap_or_else(|e| panic!("{e}\n{text}"));
        assert_eq!(back["node"].as_array().unwrap()[0]["task"].as_str(), odd["node"][0]["task"].as_str(), "quotes and backslashes in a task stay as they are");
        assert!(text.find("id = ").unwrap() < text.find("agent = ").unwrap() && text.find("agent = ").unwrap() < text.find("task = ").unwrap(), "keys in a person's order:\n{text}");
        assert!(!text.contains("when"), "a null is left out");
    }
}
