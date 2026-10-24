//! Flow files for the editor: which flows there are, one as the editor edits it (its TOML as JSON,
//! roles as written), the checker's problems with a draft, and saving one back as TOML a person can
//! read and edit too (keys in a set order, tasks as multi-line strings). Also where the user's own
//! files of a kind (flows, roles) are, and how they're named and saved.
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

/// A name for a file of the user's (a flow, a role): letters, digits, - and _.
pub fn valid(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The user's own files of a `kind` ("flows", "roles") for a folder: the folder's
/// (`.kaptn/<kind>/`), then theirs (`<state>/<kind>/`), each with its name and where it's from
/// ("folder", "kaptn"). Both, when both have a name: an earlier one hides a later one.
pub fn own(cwd: &Path, kind: &str) -> Vec<(String, PathBuf, &'static str)> {
    let mut out = vec![];
    for (dir, from) in [(cwd.join(".kaptn").join(kind), "folder"), (crate::state_dir().join(kind), "kaptn")] {
        let mut files: Vec<PathBuf> = std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "toml")).collect();
        files.sort();
        out.extend(files.into_iter().filter_map(|p| Some((p.file_stem()?.to_str().filter(|n| valid(n))?.to_string(), p, from))));
    }
    out
}

/// Saves a file of the user's of a `kind`, called `name`: in the folder (`.kaptn/<kind>/`, shared
/// with the repo) or theirs (every folder). Where it went.
pub fn write_own(cwd: &Path, kind: &str, name: &str, to_folder: bool, text: &str) -> anyhow::Result<PathBuf> {
    let dir = if to_folder { cwd.join(".kaptn").join(kind) } else { crate::state_dir().join(kind) };
    std::fs::create_dir_all(&dir)?;
    if to_folder {
        crate::prompt::ignore_kaptn(cwd)?;
    }
    let path = dir.join(format!("{name}.toml"));
    crate::files::write_atomic(&path, text.as_bytes())?;
    Ok(path)
}

fn describe(src: &str) -> String {
    toml::from_str::<toml::Table>(src).ok().and_then(|t| t.get("description")?.as_str().map(String::from)).unwrap_or_default()
}

/// Every flow there is for a folder: the folder's, the user's, the built-in ones, in that order (a
/// name may be in more than one).
fn all(cwd: &Path) -> Vec<FlowFile> {
    let own = own(cwd, "flows").into_iter().map(|(name, p, from)| FlowFile { description: describe(&std::fs::read_to_string(&p).unwrap_or_default()), name, from, path: Some(p) });
    own.chain(BUILTIN.iter().map(|(name, src)| FlowFile { name: name.to_string(), from: "builtin", description: describe(src), path: None })).collect()
}

/// The flows there are for a folder: a name earlier in `all`'s order hides the same name later.
pub fn list(cwd: &Path) -> Vec<FlowFile> {
    let mut out: Vec<FlowFile> = vec![];
    for f in all(cwd) {
        if !out.iter().any(|o| o.name == f.name) {
            out.push(f);
        }
    }
    out
}

/// The flow called `name`, from where it is (`from`: "folder", "kaptn", "builtin"; None: the first
/// in `all`'s order), and its TOML.
pub fn source(name: &str, from: Option<&str>, cwd: &Path) -> anyhow::Result<(FlowFile, String)> {
    let names = BUILTIN.iter().map(|(n, _)| *n).collect::<Vec<_>>().join(", ");
    let f = all(cwd).into_iter().find(|f| f.name == name && from.is_none_or(|x| f.from == x)).ok_or_else(|| anyhow::anyhow!("no flow {name:?} (in .kaptn/flows/, kaptn's flows, or built in: {names})"))?;
    let src = match &f.path {
        Some(p) => std::fs::read_to_string(p)?,
        None => BUILTIN.iter().find(|(n, _)| *n == name).map(|(_, s)| s.to_string()).unwrap_or_default(),
    };
    Ok((f, src))
}

/// A flow as the editor edits it: its TOML as JSON, nothing resolved.
pub fn get(name: &str, from: Option<&str>, cwd: &Path) -> anyhow::Result<(FlowFile, Value)> {
    let (f, src) = source(name, from, cwd)?;
    let mut t: toml::Table = toml::from_str(&src)?;
    crate::flow::upgrade(&mut t);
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
/// `replace`: write over a flow of that name there (the one being edited); else one there is kept,
/// and saving says so (`ALREADY`).
pub fn save(name: &str, to_folder: bool, replace: bool, flow: &Value, cwd: &Path) -> anyhow::Result<(PathBuf, Vec<String>)> {
    anyhow::ensure!(valid(name), "a flow's name: letters, digits, - and _ only");
    let from = if to_folder { "folder" } else { "kaptn" };
    let taken = own(cwd, "flows").into_iter().any(|(n, _, x)| n.eq_ignore_ascii_case(name) && x == from);
    anyhow::ensure!(replace || !taken, "{ALREADY} {name} there: save it under another name, or replace it");
    let mut flow = flow.clone();
    flow["name"] = name.into();
    let path = write_own(cwd, "flows", name, to_folder, &to_toml(&flow))?;
    Ok((path, check(&flow, cwd)))
}

/// What saving over a flow that's there says (the window asks whether to replace it).
pub const ALREADY: &str = "there's a flow called";

/// The user's flow `name` in `from` ("folder", "kaptn"; a built-in one is kaptn's) renamed `to`
/// there, or deleted (`to`: None). Renaming changes its `name` and nothing else in the file. A name
/// any flow has is refused: another place's would hide one of the two, and Windows' files ignore case.
pub fn change(name: &str, from: &str, to: Option<&str>, cwd: &Path) -> anyhow::Result<()> {
    anyhow::ensure!(from != "builtin", "a built-in flow can't be renamed or deleted (save a copy of it instead)");
    let (_, path, _) = own(cwd, "flows").into_iter().find(|(n, _, x)| n == name && *x == from).ok_or_else(|| anyhow::anyhow!("no flow {name:?} there"))?;
    if let Some(to) = to {
        anyhow::ensure!(valid(to), "a flow's name: letters, digits, - and _ only");
        anyhow::ensure!(!all(cwd).iter().any(|f| f.name.eq_ignore_ascii_case(to)), "there's a flow called {to} already");
        let mut doc: toml_edit::DocumentMut = std::fs::read_to_string(&path)?.parse()?;
        doc["name"] = toml_edit::value(to);
        crate::files::write_atomic(&path.with_file_name(format!("{to}.toml")), doc.to_string().as_bytes())?;
    }
    std::fs::remove_file(path)?;
    Ok(())
}

const TOP: &[&str] = &["name", "description", "minutes", "budget", "input_file"];
const NODE: &[&str] = &["id", "agent", "account", "role", "model", "effort", "access", "run", "ask", "exit", "after", "if_approved", "if_rejected", "route_from", "again", "rounds", "pane", "minutes", "budget", "at", "instructions", "task"];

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
    fn saving_keeps_a_flow_of_that_name_unless_told_to_replace_it() {
        let cwd = std::env::temp_dir().join(format!("kaptn-flowsave-{}", std::process::id()));
        std::fs::create_dir_all(&cwd).unwrap();
        let flow = serde_json::json!({"node": [{"id": "a", "agent": "claude", "task": "do it"}]});
        save("mine", true, false, &flow, &cwd).unwrap();
        let again = save("Mine", true, false, &flow, &cwd).unwrap_err().to_string();
        assert!(again.starts_with(ALREADY), "{again}");
        save("mine", true, true, &flow, &cwd).unwrap();
        std::fs::remove_dir_all(&cwd).ok();
    }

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

    #[test]
    fn a_flow_of_the_folder_renamed_then_deleted() {
        let cwd = std::env::temp_dir().join(format!("kaptn-flowfile-{}", std::process::id()));
        let flows = cwd.join(".kaptn").join("flows");
        std::fs::create_dir_all(&flows).unwrap();
        std::fs::write(flows.join("one.toml"), "# mine
name = \"one\"

[[node]]
id = \"a\"
agent = \"claude\"
").unwrap();
        std::fs::write(flows.join("two.toml"), "name = \"two\"
").unwrap();
        for taken in ["two", "TWO", "review"] {
            assert!(change("one", "folder", Some(taken), &cwd).is_err(), "{taken}: a name taken (in any case, built in too) is refused");
        }
        change("one", "folder", Some("three"), &cwd).unwrap();
        assert!(!flows.join("one.toml").exists());
        assert_eq!(std::fs::read_to_string(flows.join("three.toml")).unwrap(), "# mine
name = \"three\"

[[node]]
id = \"a\"
agent = \"claude\"
", "only its name changed");
        std::fs::write(flows.join("broken.toml"), "name = ").unwrap();
        change("broken", "folder", None, &cwd).unwrap();
        assert!(!flows.join("broken.toml").exists(), "a file that doesn't parse still goes");
        assert!(change("review", "builtin", None, &cwd).is_err(), "a built-in one stays");
        std::fs::remove_dir_all(&cwd).unwrap();
    }

}
