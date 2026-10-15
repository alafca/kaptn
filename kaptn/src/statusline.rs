//! `kaptn statusline`: Claude Code's status-line command in sessions kaptn launches.
//! Records the 5-hour/weekly limit usage Claude passes on stdin (the only place Claude reports it),
//! then runs the user's own status line, if they have one, and prints its output unchanged.
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Where the limits for the Claude config dir `config` are kept (one file per account).
pub fn limits_file(state_dir: &Path, config: &Path) -> PathBuf {
    let key: String = config.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    state_dir.join("limits").join(format!("claude-{key}.json"))
}

/// The Claude config dir a session uses: CLAUDE_CONFIG_DIR, else ~/.claude.
pub fn claude_config_dir() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".claude"))
}

pub fn run(state_dir: &Path) -> anyhow::Result<()> {
    let mut input = Vec::new();
    std::io::stdin().read_to_end(&mut input)?;
    let config = claude_config_dir();
    if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&input) {
        if v["rate_limits"].is_object() {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs();
            let file = limits_file(state_dir, &config);
            std::fs::create_dir_all(file.parent().unwrap())?;
            std::fs::write(file, serde_json::json!({"at": now, "rate_limits": v["rate_limits"]}).to_string())?;
        }
    }
    // The user's own status line, from the account's settings (ours only comes in via --settings).
    let theirs = std::fs::read(config.join("settings.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| v.pointer("/statusLine/command").and_then(|c| c.as_str()).map(String::from));
    let Some(cmd) = theirs else { return Ok(()) };
    let mut child = shell(&cmd).stdin(Stdio::piped()).stdout(Stdio::inherit()).stderr(Stdio::null()).spawn()?;
    child.stdin.take().unwrap().write_all(&input)?;
    let status = child.wait()?;
    std::process::exit(status.code().unwrap_or(1));
}

/// The shell Claude Code itself would use for a status line: Git Bash on Windows when installed,
/// else PowerShell; `sh` elsewhere.
fn shell(cmd: &str) -> Command {
    if cfg!(windows) {
        // Git Bash lives next to git (…\Git\cmd\git.exe → …\Git\bin\bash.exe); a bare `bash` could be WSL's.
        let git_bash = which::which("git").ok().and_then(|g| Some(g.parent()?.parent()?.join("bin").join("bash.exe"))).filter(|b| b.exists());
        match git_bash {
            Some(bash) => {
                let mut c = Command::new(bash);
                c.args(["-c", cmd]);
                c
            }
            None => {
                let mut c = Command::new("powershell");
                c.args(["-NoProfile", "-Command", cmd]);
                c
            }
        }
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", cmd]);
        c
    }
}

/// A path to this binary that any shell runs without quoting: forward slashes, and on Windows the
/// short 8.3 form when the path has spaces.
pub fn shell_safe_exe() -> String {
    let exe = std::env::current_exe().unwrap_or_else(|_| "kaptn".into());
    #[cfg(windows)]
    let exe = if exe.to_string_lossy().contains(' ') { short_path(&exe).unwrap_or(exe) } else { exe };
    exe.to_string_lossy().replace('\\', "/")
}

#[cfg(windows)]
fn short_path(p: &Path) -> Option<PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    unsafe extern "system" {
        fn GetShortPathNameW(long: *const u16, short: *mut u16, len: u32) -> u32;
    }
    let wide: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut buf = vec![0u16; 1024];
    let n = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) } as usize;
    (n > 0 && n < buf.len()).then(|| std::ffi::OsString::from_wide(&buf[..n]).into())
}
