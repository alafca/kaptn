//! Reading and editing each agent's own settings files, key by key, keeping everything else intact.
//! Which files: the `[[settings]]` entries of the agent's TOML. TOML is edited with comments preserved;
//! JSON with comments (JSONC) is shown read-only.
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Json,
    Toml,
}

/// One settings file of an account: `id` is what the UI refers to ("settings", "config", "tui").
pub struct File {
    pub id: String,
    pub path: PathBuf,
    pub format: Format,
}

/// The agent's settings files for an account whose config dir is `dir`.
pub fn files(agent: &crate::agents::Agent, dir: &Path) -> Vec<File> {
    let resolve = |p: &String| if p.starts_with("~/") { crate::agents::expand(p) } else { dir.join(p) };
    agent
        .settings
        .iter()
        .map(|s| {
            let candidates: Vec<PathBuf> = s.paths.iter().map(resolve).collect();
            let path = candidates.iter().find(|p| p.exists()).or(candidates.last()).cloned().unwrap_or_default();
            File { id: s.id.clone(), path, format: s.format }
        })
        .collect()
}

/// Comments outside strings (`"Read(//c/**)"` isn't one: a common Claude permission pattern).
fn has_comments(text: &str) -> bool {
    strip_comments(text) != text
}

/// The file's settings as JSON, and whether kaptn can edit it safely (JSON files with comments are read-only).
pub fn read(f: &File) -> anyhow::Result<(Value, bool)> {
    let text = match std::fs::read_to_string(&f.path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((serde_json::json!({}), true)),
        Err(e) => return Err(e.into()),
    };
    Ok(match f.format {
        Format::Json => {
            if has_comments(&text) {
                (serde_json::from_str(&strip_comments(&text)).unwrap_or_default(), false)
            } else {
                (serde_json::from_str(&text)?, true)
            }
        }
        Format::Toml => (serde_json::to_value(toml::from_str::<toml::Table>(&text)?)?, true),
    })
}

/// Sets `key` (dotted, e.g. "permissions.defaultMode") to `value`, or removes it when `value` is null.
pub fn write(f: &File, key: &str, value: &Value) -> anyhow::Result<()> {
    let parts: Vec<&str> = key.split('.').collect();
    anyhow::ensure!(!parts.iter().any(|p| p.is_empty()), "bad key {key}");
    // Only a missing file starts empty: one that can't be read now must not be overwritten.
    let old = match std::fs::read_to_string(&f.path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => anyhow::bail!("reading {}: {e}", f.path.display()),
    };
    let new = match f.format {
        Format::Json => {
            anyhow::ensure!(!has_comments(&old), "{} has comments; edit it in your editor", f.path.display());
            edit_json(&old, &parts, value)?
        }
        Format::Toml => edit_toml(&old, &parts, value)?,
    };
    crate::files::write_atomic(&f.path, new.as_bytes())?;
    Ok(())
}

fn edit_json(old: &str, parts: &[&str], value: &Value) -> anyhow::Result<String> {
    let mut root: Value = if old.trim().is_empty() { serde_json::json!({}) } else { serde_json::from_str(old)? };
    set_json(&mut root, parts, value);
    Ok(serde_json::to_string_pretty(&root)? + "\n")
}

/// Edits one key in place, so the rest of the file (comments, order, tables) stays as the user wrote it.
fn edit_toml(old: &str, parts: &[&str], value: &Value) -> anyhow::Result<String> {
    let mut doc: toml_edit::DocumentMut = old.parse()?;
    let (last, path) = parts.split_last().unwrap();
    let mut table = doc.as_table_mut();
    for p in path {
        table = table.entry(p).or_insert(toml_edit::table()).as_table_mut().ok_or_else(|| anyhow::anyhow!("{p} is not a table"))?;
    }
    match to_toml(value) {
        Some(v) => drop(table.insert(last, toml_edit::Item::Value(v))),
        None => drop(table.remove(last)),
    }
    Ok(doc.to_string())
}

fn set_json(node: &mut Value, parts: &[&str], value: &Value) {
    let Some(obj) = node.as_object_mut() else { return };
    let (first, rest) = parts.split_first().unwrap();
    if rest.is_empty() {
        if value.is_null() {
            obj.shift_remove(*first);
        } else {
            obj.insert(first.to_string(), value.clone());
        }
        return;
    }
    let child = obj.entry(first.to_string()).or_insert_with(|| serde_json::json!({}));
    if !child.is_object() {
        *child = serde_json::json!({});
    }
    set_json(child, rest, value);
    if child.as_object().is_some_and(|o| o.is_empty()) {
        obj.shift_remove(*first); // don't leave `"permissions": {}` behind after clearing its last key
    }
}

fn to_toml(v: &Value) -> Option<toml_edit::Value> {
    Some(match v {
        Value::Null => return None,
        Value::Bool(b) => (*b).into(),
        Value::Number(n) => match n.as_i64() {
            Some(i) => i.into(),
            None => n.as_f64()?.into(),
        },
        Value::String(s) => s.as_str().into(),
        Value::Array(a) => {
            let mut arr = toml_edit::Array::new();
            a.iter().filter_map(to_toml).for_each(|x| arr.push(x));
            arr.into()
        }
        Value::Object(_) => return None, // ponytail: tables aren't edited from the UI
    })
}

/// Removes `//` and `/* */` comments outside strings (for showing JSONC values read-only).
fn strip_comments(s: &str) -> String {
    let (mut out, mut chars, mut in_str) = (String::new(), s.chars().peekable(), false);
    while let Some(c) = chars.next() {
        if in_str {
            out.push(c);
            if c == '\\' {
                out.extend(chars.next());
            } else if c == '"' {
                in_str = false;
            }
        } else if c == '"' {
            in_str = true;
            out.push(c);
        } else if c == '/' && chars.peek() == Some(&'/') {
            while chars.next_if(|&c| c != '\n').is_some() {}
        } else if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            while let Some(c) = chars.next() {
                if c == '*' && chars.next_if_eq(&'/').is_some() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comments_only_outside_strings() {
        assert!(!has_comments(r#"{"permissions": {"allow": ["Read(//c/**)", "Bash(ls /*)"]}}"#));
        assert!(has_comments("// mine
{}") && has_comments("{ /* x */ }"));
    }

    #[test]
    fn edits_keep_the_rest() {
        let dir = std::env::temp_dir().join(format!("kaptn-cfg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let j = File { id: "settings".into(), path: dir.join("settings.json"), format: Format::Json };
        std::fs::write(&j.path, r#"{"model":"opus","hooks":{"Stop":[]}}"#).unwrap();
        write(&j, "permissions.defaultMode", &serde_json::json!("plan")).unwrap();
        write(&j, "model", &Value::Null).unwrap();
        let (v, ok) = read(&j).unwrap();
        assert!(ok);
        assert_eq!(v, serde_json::json!({"hooks": {"Stop": []}, "permissions": {"defaultMode": "plan"}}));
        write(&j, "permissions.defaultMode", &Value::Null).unwrap();
        assert_eq!(read(&j).unwrap().0, serde_json::json!({"hooks": {"Stop": []}}), "empty parent removed");

        let t = File { id: "config".into(), path: dir.join("config.toml"), format: Format::Toml };
        std::fs::write(&t.path, "# mine\nmodel = \"gpt\"\n\n[projects.'C:\\x']\ntrust_level = \"trusted\"\n").unwrap();
        write(&t, "tui.animations", &serde_json::json!(false)).unwrap();
        write(&t, "model_reasoning_effort", &serde_json::json!("high")).unwrap();
        let text = std::fs::read_to_string(&t.path).unwrap();
        assert!(text.starts_with("# mine\n"), "comment kept: {text}");
        let (v, _) = read(&t).unwrap();
        assert_eq!(v["tui"]["animations"], false);
        assert_eq!(v["model_reasoning_effort"], "high");
        assert_eq!(v["projects"]["C:\\x"]["trust_level"], "trusted");

        let c = File { id: "config".into(), path: dir.join("c.jsonc"), format: Format::Json };
        std::fs::write(&c.path, "{\n  // note\n  \"theme\": \"x\" /* y */\n}").unwrap();
        let (v, ok) = read(&c).unwrap();
        assert!(!ok && v["theme"] == "x");
        assert!(write(&c, "theme", &serde_json::json!("z")).is_err(), "jsonc with comments is read-only");
        let _ = std::fs::remove_dir_all(dir);
    }
}
