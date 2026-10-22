//! A pane's worktree out to GitHub: its work committed, its branch pushed, a pull request opened
//! with `gh`, and how CI went on it. As the user would do it: their name on the commit, their hooks,
//! their git and gh sign-ins (kaptn never reads those, and never prompts for them: it would hang).
use crate::worktrees::Tree;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const NO_GH: &str = "GitHub's gh isn't installed: get it from https://cli.github.com, run `gh auth login` in a terminal, then try again";
const NO_LOGIN: &str = "gh isn't signed in to GitHub: run `gh auth login` in a terminal, then try again";
const NO_REMOTE: &str = "this repository has no remote called origin: add one (`git remote add origin <url>`), then push again";

fn tool(program: &str, dir: &Path) -> Command {
    let mut c = Command::new(program);
    c.current_dir(dir).env("GIT_TERMINAL_PROMPT", "0").env("GH_PROMPT_DISABLED", "1").env("NO_COLOR", "1").stdin(Stdio::null());
    c
}

/// What `c` printed, or what it said went wrong, said plainly where it's a known setup problem.
fn out(c: &mut Command) -> anyhow::Result<String> {
    let gh = c.get_program() == "gh";
    let o = c.output().map_err(|e| if gh && e.kind() == std::io::ErrorKind::NotFound { anyhow::anyhow!(NO_GH) } else { e.into() })?;
    let err = String::from_utf8_lossy(&o.stderr);
    anyhow::ensure!(o.status.success(), "{}", plain(gh, err.trim()));
    Ok(String::from_utf8_lossy(&o.stdout).trim().to_string())
}

fn plain(gh: bool, err: &str) -> String {
    if gh && err.contains("gh auth login") {
        NO_LOGIN.into()
    } else if gh && err.contains("no git remotes") {
        NO_REMOTE.into()
    } else {
        format!("{}: {err}", if gh { "gh" } else { "git" })
    }
}

/// Commits everything the pane changed (but what setup copied in) on its branch, as the user.
pub fn commit(t: &Tree, message: &str) -> anyhow::Result<()> {
    anyhow::ensure!(!message.trim().is_empty(), "the commit needs a message");
    anyhow::ensure!(crate::worktrees::stage(t)?, "nothing to commit: {} has no changes", t.branch);
    out(tool("git", &t.path).args(["commit", "-q", "-m", message])).map(drop)
}

pub fn push(t: &Tree) -> anyhow::Result<()> {
    anyhow::ensure!(out(tool("git", &t.path).arg("remote"))?.lines().any(|r| r == "origin"), NO_REMOTE);
    out(tool("git", &t.path).args(["push", "-q", "-u", "origin", &t.branch]))?;
    forget(t);
    Ok(())
}

/// Opens a pull request of the pushed branch into the one it came from (none known: the
/// repository's default); no title: gh fills it from the commits. Its address.
pub fn pr_create(t: &Tree, title: &str, body: &str) -> anyhow::Result<String> {
    let said = out(tool("gh", &t.path).args(pr_args(t, title, body)))?;
    forget(t);
    Ok(said.lines().last().unwrap_or_default().to_string())
}

fn pr_args(t: &Tree, title: &str, body: &str) -> Vec<String> {
    let mut a: Vec<String> = ["pr", "create", "--head", &t.branch].map(String::from).into();
    if !t.base.is_empty() {
        a.extend(["--base".into(), t.base.clone()]);
    }
    if title.trim().is_empty() {
        a.push("--fill".into());
    } else {
        a.extend(["--title".into(), title.trim().into(), "--body".into(), body.into()]);
    }
    a
}

/// Where a pane's branch is on GitHub: pushed, its pull request's address, its latest CI run.
#[derive(serde::Serialize, Clone, Default, Debug, PartialEq)]
pub struct Status {
    pub pushed: bool,
    pub pr: Option<String>,
    pub ci: Option<Ci>,
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Ci {
    /// "pending", "passing" or "failing".
    pub state: &'static str,
    pub url: String,
}

// ponytail: one cache for every window, a minute per branch; gh is asked at most that often per
// pushed branch, whoever polls. A webhook or `gh run watch` if a minute is too slow.
const FRESH: Duration = Duration::from_secs(60);
static ASKED: Mutex<BTreeMap<(PathBuf, String), (Instant, Status)>> = Mutex::new(BTreeMap::new());

fn forget(t: &Tree) {
    ASKED.lock().unwrap().remove(&(t.repo.clone(), t.branch.clone()));
}

/// The branch's status; gh is asked only once it's pushed (a local ref says so), and then at most
/// once a minute. gh missing or signed out: no PR, no CI, as for a branch without them.
pub fn status(t: &Tree) -> Status {
    let key = (t.repo.clone(), t.branch.clone());
    if let Some((_, s)) = ASKED.lock().unwrap().get(&key).filter(|(at, _)| at.elapsed() < FRESH) {
        return s.clone();
    }
    let pushed = out(tool("git", &t.path).args(["rev-parse", "--verify", "-q", &format!("refs/remotes/origin/{}", t.branch)])).is_ok();
    if !pushed {
        return Status::default();
    }
    let pr = out(tool("gh", &t.path).args(["pr", "view", &t.branch, "--json", "url"])).ok().and_then(|j| pr_url(&j));
    let ci = out(tool("gh", &t.path).args(["run", "list", "--branch", &t.branch, "--limit", "1", "--json", "status,conclusion,url"])).ok().and_then(|j| latest_run(&j));
    let s = Status { pushed, pr, ci };
    ASKED.lock().unwrap().insert(key, (Instant::now(), s.clone()));
    s
}

/// `gh pr view --json url`.
fn pr_url(json: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(json).ok()?["url"].as_str().map(String::from)
}

/// `gh run list --json status,conclusion,url`: the first run's state.
fn latest_run(json: &str) -> Option<Ci> {
    let runs: serde_json::Value = serde_json::from_str(json).ok()?;
    let run = runs.get(0)?;
    let state = match (run["status"].as_str()?, run["conclusion"].as_str().unwrap_or_default()) {
        (s, _) if s != "completed" => "pending",
        (_, "success" | "skipped" | "neutral") => "passing",
        _ => "failing",
    };
    Some(Ci { state, url: run["url"].as_str()?.into() })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As gh 2.97 printed them.
    #[test]
    fn gh_json_read() {
        let ci = |j: &str| latest_run(j).map(|c| c.state);
        assert_eq!(latest_run(r#"[{"conclusion":"success","status":"completed","url":"https://github.com/cli/cli/actions/runs/39762728258"},{"conclusion":"failure","status":"completed","url":"x"}]"#), Some(Ci { state: "passing", url: "https://github.com/cli/cli/actions/runs/39762728258".into() }));
        assert_eq!(ci(r#"[{"conclusion":"failure","status":"completed","url":"https://github.com/cli/cli/actions/runs/39574909280"}]"#), Some("failing"));
        assert_eq!(ci(r#"[{"conclusion":"","status":"in_progress","url":"u"}]"#), Some("pending"));
        assert_eq!(ci(r#"[{"conclusion":"","status":"queued","url":"u"}]"#), Some("pending"));
        assert_eq!(ci(r#"[{"conclusion":"cancelled","status":"completed","url":"u"}]"#), Some("failing"));
        assert_eq!(ci("[]"), None, "no runs on the branch");
        assert_eq!(pr_url(r#"{"url":"https://github.com/cli/cli/pull/1"}"#).as_deref(), Some("https://github.com/cli/cli/pull/1"));
        assert_eq!(pr_url("no pull requests found"), None);
    }

    #[test]
    fn pr_request() {
        let t = Tree { repo: "r".into(), path: "p".into(), branch: "kaptn/claude-1".into(), base: "main".into() };
        assert_eq!(pr_args(&t, "  ", ""), ["pr", "create", "--head", "kaptn/claude-1", "--base", "main", "--fill"]);
        assert_eq!(pr_args(&Tree { base: String::new(), ..t.clone() }, "Fix it", "Why;\n`rm -rf`"), ["pr", "create", "--head", "kaptn/claude-1", "--title", "Fix it", "--body", "Why;\n`rm -rf`"]);
    }

    #[test]
    fn setup_problems_said_plainly() {
        assert_eq!(plain(true, "To get started with GitHub CLI, please run:  gh auth login"), NO_LOGIN);
        assert_eq!(plain(true, "no git remotes found"), NO_REMOTE);
        assert_eq!(plain(false, "fatal: x"), "git: fatal: x");
    }

    #[test]
    fn commit_then_push_without_a_remote() {
        let base = std::env::temp_dir().join(format!("kaptn-ship-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let git = |dir: &Path, a: &[&str]| out(tool("git", dir).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(a)).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.name", "the user"]);
        git(&repo, &["config", "user.email", "u@u"]);
        std::fs::write(repo.join("a.txt"), "a\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        let (t, _) = crate::worktrees::for_pane(&repo, "s").unwrap();
        assert!(commit(&t, "x").unwrap_err().to_string().starts_with("nothing to commit"));
        std::fs::write(t.path.join("b.txt"), "b\n").unwrap();
        assert!(commit(&t, " ").is_err(), "a message");
        commit(&t, "Add b").unwrap();
        assert_eq!(git(&t.path, &["log", "-1", "--format=%s %an"]), "Add b the user");
        assert_eq!(push(&t).unwrap_err().to_string(), NO_REMOTE);
        assert_eq!(status(&t), Status::default(), "not pushed: gh isn't asked");
        // Pushed to a bare repository beside it: the branch tracks it.
        let bare = base.join("bare.git");
        git(&base, &["init", "-q", "--bare", bare.to_str().unwrap()]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        push(&t).unwrap();
        assert_eq!(git(&bare, &["rev-parse", &t.branch]), git(&t.path, &["rev-parse", "HEAD"]));
        crate::worktrees::discard(&t);
        let _ = std::fs::remove_dir_all(&base);
    }
}
