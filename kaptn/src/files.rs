//! Reading and writing kaptn's files so that a crash, a reboot or a bad file never costs what was there.
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// A JSON file, parsed; None if it's missing or doesn't parse. For files kaptn only reads.
pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// One of kaptn's own JSON files. None when it's missing. One that doesn't parse is set aside as
/// `<name>.bad` and logged, so the fresh one written next doesn't overwrite it. An Err when it can't be
/// read: the caller must not write over it.
pub fn read_state<T: serde::de::DeserializeOwned>(path: &Path) -> anyhow::Result<Option<T>> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => anyhow::bail!("reading {}: {e}", path.display()),
    };
    match serde_json::from_slice(&bytes) {
        Ok(v) => Ok(Some(v)),
        Err(e) => {
            let mut bad = path.as_os_str().to_owned();
            bad.push(".bad");
            let _ = std::fs::rename(path, &bad);
            eprintln!("{} doesn't parse ({e}); kept as {}", path.display(), Path::new(&bad).display());
            Ok(None)
        }
    }
}

/// Writes the whole file or nothing: into a temporary file beside it, flushed to disk, then renamed
/// over it. Readers see the old contents or the new, never half. On Unix only the user can read it.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    static N: AtomicU64 = AtomicU64::new(0);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let tmp = path.with_file_name(format!(".{name}.{}-{}.tmp", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let written = opts.open(&tmp).and_then(|mut f| f.write_all(bytes).and_then(|_| f.sync_all())).and_then(|_| std::fs::rename(&tmp, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// `value` as `path`'s JSON, written whole (`write_atomic`); a failure is logged, as saving `what`.
pub fn write_json<T: serde::Serialize>(path: &Path, value: &T, what: &str) {
    if let Err(e) = serde_json::to_vec_pretty(value).map_err(std::io::Error::from).and_then(|b| write_atomic(path, &b)) {
        eprintln!("saving {what}: {e}");
    }
}

/// Copies a file the same way: `to` is the whole of `from` or isn't there.
/// Appends one line to a JSON-lines file. A line an earlier write left half done (a crash) is ended
/// first, so it doesn't swallow this one.
pub fn append_line(path: &Path, line: &str) -> std::io::Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let mut f = std::fs::OpenOptions::new().create(true).read(true).append(true).open(path)?;
    let mut last = [0u8];
    let ended = f.metadata()?.len() == 0 || (f.seek(SeekFrom::End(-1)).is_ok() && f.read_exact(&mut last).is_ok() && last[0] == b'\n');
    f.write_all(format!("{}{line}\n", if ended { "" } else { "\n" }).as_bytes())
}

pub fn copy_atomic(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut tmp = to.as_os_str().to_owned();
    tmp.push(format!(".{}.tmp", std::process::id()));
    let copied = std::fs::copy(from, &tmp).and_then(|_| std::fs::rename(&tmp, to));
    if copied.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    copied
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_files_are_kept_and_writes_are_whole() {
        let dir = std::env::temp_dir().join(format!("kaptn-files-{}", std::process::id()));
        let f = dir.join("x.json");
        assert_eq!(read_state::<Vec<u32>>(&f).unwrap(), None, "missing");
        write_atomic(&f, b"[1,2]").unwrap();
        assert_eq!(read_state::<Vec<u32>>(&f).unwrap(), Some(vec![1, 2]));
        write_atomic(&f, b"[1,").unwrap();
        assert_eq!(read_state::<Vec<u32>>(&f).unwrap(), None, "doesn't parse");
        assert_eq!(std::fs::read(dir.join("x.json.bad")).unwrap(), b"[1,", "set aside, not lost");
        assert!(!f.exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "no temporary files left");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
