//! What a pane shows as links (app/src/links.ts finds them in its text): web addresses, and paths of
//! files and folders that exist. Ctrl+click opens one: an address in the browser, a folder in the
//! file manager, a file in its default app if it's one that only shows (text, images, documents);
//! any other is shown in its folder instead, since a program's or a script's default app runs it,
//! and a click on text a program printed mustn't run anything.
use std::path::{Path, PathBuf};
use std::process::Command;

pub const OPENER: &str = if cfg!(windows) { "explorer" } else if cfg!(target_os = "macos") { "open" } else { "xdg-open" };

/// Files opened in their default app; the rest are shown in their folder.
const SHOWN: &[&str] = &[
    "txt", "md", "markdown", "log", "csv", "tsv", "json", "jsonc", "jsonl", "toml", "yaml", "yml", "ini", "cfg", "conf", "xml", "html", "htm", "css", "scss", "less", "svg", "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff", "pdf", "mp3", "wav", "ogg", "flac", "mp4", "mov", "webm", "mkv", "zip", "rs", "ts", "tsx", "jsx", "go", "java", "kt", "c", "h", "cpp", "hpp", "cc", "cs", "swift", "sql", "graphql", "proto", "lock", "diff", "patch",
];

/// Shows a folder in the OS's file manager ("": home). Only a folder: given a file, the opener
/// would run it.
pub fn open_folder(path: &str) -> anyhow::Result<()> {
    let dir = if path.is_empty() { dirs::home_dir().ok_or_else(|| anyhow::anyhow!("no home folder"))? } else { PathBuf::from(path) };
    anyhow::ensure!(dir.is_dir(), "{} isn't a folder", dir.display());
    Command::new(OPENER).arg(&dir).spawn()?;
    Ok(())
}

/// A web or mail address (the browser or the mail app opens it), not a path.
pub fn is_address(target: &str) -> bool {
    ["https://", "http://", "mailto:"].iter().any(|s| target.starts_with(s))
}

/// Opens link `target`, as the pane in `cwd` shows it.
pub fn open(cwd: &Path, target: &str) -> anyhow::Result<()> {
    if is_address(target) {
        anyhow::ensure!(!target.contains(|c: char| c.is_whitespace() || c == '"'), "{target} isn't a web or mail address");
        Command::new(OPENER).arg(target).spawn()?;
        return Ok(());
    }
    let path = resolve(cwd, target).ok_or_else(|| anyhow::anyhow!("{target} isn't there"))?;
    let shows = path.extension().is_some_and(|e| SHOWN.contains(&e.to_string_lossy().to_lowercase().as_str()));
    if (path.is_dir() && !cfg!(target_os = "macos")) || (path.is_file() && shows) {
        Command::new(OPENER).arg(&path).spawn()?;
    } else {
        reveal(&path)?;
    }
    Ok(())
}

/// Which of `paths` (as the pane in `cwd` shows them) are there.
pub fn existing(cwd: &Path, paths: Vec<String>) -> Vec<String> {
    paths.into_iter().take(200).filter(|p| p.len() < 1024 && resolve(cwd, p).is_some()).collect()
}

/// Shows a file or folder selected in its folder, opening neither (a macOS folder can be an app).
fn reveal(path: &Path) -> anyhow::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer wants `/select,"<path>"` as one argument, unquoted at the front (no path has a ").
        Command::new("explorer").raw_arg(format!("/select,\"{}\"", path.display())).spawn()?;
    }
    #[cfg(target_os = "macos")]
    Command::new("open").arg("-R").arg(path).spawn()?;
    #[cfg(all(unix, not(target_os = "macos")))]
    Command::new(OPENER).arg(path.parent().unwrap_or(path)).spawn()?;
    Ok(())
}

/// `text` as a path that's there: a relative one in `cwd`, `~` home, a `file://` URI's; a line and
/// column after it (`:12:3`, `(12,3)`) dropped. Separators as the OS writes them.
fn resolve(cwd: &Path, text: &str) -> Option<PathBuf> {
    let text = match text.strip_prefix("file://") {
        Some(uri) => decode(uri.strip_prefix('/').filter(|_| cfg!(windows)).unwrap_or(uri))?,
        None => text.to_string(),
    };
    [text.as_str(), without_line(&text)].into_iter().find_map(|t| {
        let p = match t.strip_prefix("~/").or_else(|| t.strip_prefix("~\\")) {
            Some(rest) => dirs::home_dir()?.join(rest),
            None => cwd.join(t),
        };
        let p: PathBuf = p.components().collect();
        p.exists().then_some(p)
    })
}

fn without_line(t: &str) -> &str {
    if let Some(i) = t.rfind('(').filter(|&i| t.ends_with(')') && t[i + 1..t.len() - 1].chars().all(|c| c.is_ascii_digit() || c == ',')) {
        return &t[..i];
    }
    let mut t = t;
    for _ in 0..2 {
        match t.rfind(':') {
            Some(i) if i + 1 < t.len() && t[i + 1..].chars().all(|c| c.is_ascii_digit()) => t = &t[..i],
            _ => break,
        }
    }
    t
}

/// A URI's %XX escapes decoded (None: not UTF-8 after all).
fn decode(s: &str) -> Option<String> {
    let mut out = Vec::with_capacity(s.len());
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match (b[i], s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())) {
            (b'%', Some(v)) => (out.push(v), i += 3).1,
            (c, _) => (out.push(c), i += 1).1,
        };
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_as_panes_show_them() {
        let dir = std::env::temp_dir().join(format!("kaptn-links-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("a b.rs"), "").unwrap();
        std::fs::write(dir.join("src").join("x.rs"), "").unwrap();
        assert_eq!(without_line("src/x.rs:12:3"), "src/x.rs");
        assert_eq!(without_line("src/x.rs(12,3)"), "src/x.rs");
        assert_eq!(without_line(r"C:\x"), r"C:\x");
        assert!(resolve(&dir, "src/x.rs:12").is_some_and(|p| p.ends_with("x.rs")));
        assert!(resolve(&dir, "src\\x.rs").is_some());
        assert!(resolve(&dir, "src/nope.rs").is_none());
        let uri = format!("file://{}{}", if cfg!(windows) { "/" } else { "" }, dir.join("src").join("a%20b.rs").to_string_lossy().replace('\\', "/"));
        assert!(resolve(Path::new("/elsewhere"), &uri).is_some(), "{uri}");
        assert_eq!(existing(&dir, vec!["src".into(), "and/or".into()]), vec!["src".to_string()]);
        std::fs::remove_dir_all(dir).unwrap();
        // What opens outside a pane (the Captain's links, md.tsx's SAFE): web and mail addresses only.
        assert!(is_address("https://x.dev") && is_address("mailto:a@b.c") && !is_address("C:\\x") && !is_address("file:///x"));
        assert!(open(Path::new(""), "mailto:a@b.c\" /x").is_err(), "a quote isn't an address's");
    }
}
