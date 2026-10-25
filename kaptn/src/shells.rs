//! The terminals installed here, for a new pane to run one of them (the window's "Terminal…"):
//! on Windows PowerShell (7 and Windows'), Command Prompt, Git Bash and each WSL distro; elsewhere
//! the shells /etc/shells lists.
use serde::Serialize;
use std::path::PathBuf;

/// A terminal: its name, and the command a pane runs for it.
#[derive(Serialize, Debug, PartialEq)]
pub struct Shell {
    pub name: String,
    pub cmd: Vec<String>,
}

fn shell(name: &str, cmd: &[&str]) -> Shell {
    Shell { name: name.into(), cmd: cmd.iter().map(|s| s.to_string()).collect() }
}

/// Git Bash: it lives next to git (Git/cmd/git.exe -> Git/bin/bash.exe); a bare `bash` could be WSL's.
pub fn git_bash() -> Option<PathBuf> {
    which::which("git").ok().and_then(|g| Some(g.parent()?.parent()?.join("bin").join("bash.exe"))).filter(|b| b.exists())
}

/// The shell a pane runs when none is picked: PowerShell (7 if it's there) on Windows, the user's
/// own elsewhere.
pub fn default() -> Vec<String> {
    if cfg!(windows) {
        let sh = if which::which("pwsh").is_ok() { "pwsh" } else { "powershell" };
        vec![sh.into(), "-NoLogo".into()]
    } else {
        vec![std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())]
    }
}

// ponytail: looked for each time the picker asks (a distro just installed shows); a cache if
// `wsl -l` ever makes the picker slow.
pub fn installed() -> Vec<Shell> {
    if !cfg!(windows) {
        return listed(&std::fs::read_to_string("/etc/shells").unwrap_or_default(), |p| std::path::Path::new(p).exists());
    }
    let mut out = vec![];
    let has = |program: &str| which::which(program).is_ok();
    if has("pwsh") {
        out.push(shell("PowerShell", &["pwsh", "-NoLogo"]));
    }
    if has("powershell") {
        out.push(shell("Windows PowerShell", &["powershell", "-NoLogo"]));
    }
    out.push(shell("Command Prompt", &["cmd"]));
    if let Some(bash) = git_bash() {
        out.push(shell("Git Bash", &[&bash.to_string_lossy(), "--login", "-i"]));
    }
    // Each WSL distro, started in the pane's folder (wsl.exe does that by itself); a WSL that
    // doesn't answer within seconds (its service stuck) lists none.
    let mut wsl = std::process::Command::new("wsl.exe");
    wsl.args(["-l", "-q"]);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut wsl, 0x0800_0000); // CREATE_NO_WINDOW
    if let Some((true, text, _)) = crate::output_within(&mut wsl, std::time::Duration::from_secs(5)) {
        out.extend(distros(&text).into_iter().map(|d| shell(&format!("{d} (WSL)"), &["wsl.exe", "-d", &d])));
    }
    out
}

/// The distros `wsl -l -q` names, but Docker's own. It writes UTF-16 (UTF-8 with `WSL_UTF8` set);
/// names are plain ASCII either way, so the NULs UTF-16 puts between letters are dropped. A line
/// with a space isn't a name (a message, such as WSL's own "install me").
// ponytail: only docker-desktop's distros are left out by name; another tool's (rancher-desktop,
// podman) show among the user's.
fn distros(text: &str) -> Vec<String> {
    text.replace('\0', "").lines().map(str::trim).filter(|d| !d.is_empty() && !d.contains(' ') && !d.starts_with("docker-desktop")).map(String::from).collect()
}

/// The shells /etc/shells lists that `exists` finds, once each by name (/bin/bash and /usr/bin/bash
/// are one).
fn listed(etc_shells: &str, exists: impl Fn(&str) -> bool) -> Vec<Shell> {
    let mut out: Vec<Shell> = vec![];
    for path in etc_shells.lines().map(str::trim).filter(|l| l.starts_with('/') && exists(l)) {
        let name = path.rsplit('/').next().unwrap_or(path);
        if !out.iter().any(|s| s.name == name) {
            out.push(shell(name, &[path]));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wsl_distros_from_its_utf16_list() {
        // As read (UTF-8, lossily): UTF-16's NULs between the letters.
        let utf16: Vec<u8> = "Ubuntu\r\ndocker-desktop\r\nDebian\r\n\r\n".encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(distros(&String::from_utf8_lossy(&utf16)), ["Ubuntu", "Debian"]);
        assert_eq!(distros("Ubuntu\nDebian\n"), ["Ubuntu", "Debian"], "WSL_UTF8 set");
        assert!(distros("Windows Subsystem for Linux has no installed distributions.\n").is_empty());
    }

    #[test]
    fn etc_shells_once_each_and_only_those_there() {
        let etc = "# /etc/shells\n/bin/sh\n/bin/bash\n/usr/bin/bash\n/usr/bin/fish\n";
        let got = listed(etc, |p| p != "/usr/bin/fish");
        assert_eq!(got, [shell("sh", &["/bin/sh"]), shell("bash", &["/bin/bash"])]);
    }
}
