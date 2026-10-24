//! A pane's worktree out to GitHub: its work committed, its branch pushed, a pull request opened
//! with `gh`, and how CI went on it. As the user would do it: their name on the commit, their hooks,
//! their git and gh sign-ins (kaptn never reads those, and never prompts for them: it would hang).
use crate::worktrees::{as_user, git, run, Tree};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const NO_GH: &str = "GitHub's gh isn't installed: get it from https://cli.github.com, run `gh auth login` in a terminal, then try again";
const NO_LOGIN: &str = "gh isn't signed in to GitHub: run `gh auth login` in a terminal, then try again";
const NO_REMOTE: &str = "this repository has no remote called origin: add one (`git remote add origin <url>`), then push again";

/// gh in `dir`, as the issue-tracker account its folder uses (trackers.rs), as its panes' gh is.
fn gh(dir: &Path) -> Command {
    let mut c = Command::new("gh");
    c.current_dir(dir).env("GIT_TERMINAL_PROMPT", "0").env("GH_PROMPT_DISABLED", "1").env("NO_COLOR", "1").stdin(Stdio::null());
    c.envs(crate::trackers::Trackers::new(&crate::state_dir()).pane_env(dir));
    c
}

/// What gh printed, or what it said went wrong, said plainly where it's a known setup problem.
fn out(c: &mut Command) -> anyhow::Result<String> {
    let o = c.output().map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { anyhow::anyhow!(NO_GH) } else { e.into() })?;
    anyhow::ensure!(o.status.success(), "{}", plain(String::from_utf8_lossy(&o.stderr).trim()));
    Ok(String::from_utf8_lossy(&o.stdout).trim().to_string())
}

fn plain(err: &str) -> String {
    if err.contains("gh auth login") {
        NO_LOGIN.into()
    } else if err.contains("no git remotes") {
        NO_REMOTE.into()
    } else {
        format!("gh: {err}")
    }
}

/// Commits everything the pane changed (but what setup copied in) on its branch, as the user.
pub fn commit(t: &Tree, message: &str) -> anyhow::Result<()> {
    anyhow::ensure!(!message.trim().is_empty(), "the commit needs a message");
    anyhow::ensure!(crate::worktrees::stage(t)?, "nothing to commit: {} has no changes", t.branch);
    run(as_user(&t.path).args(["commit", "-q", "-m", message])).map(drop)
}

pub fn push(t: &Tree) -> anyhow::Result<()> {
    anyhow::ensure!(run(git(&t.path).arg("remote"))?.lines().any(|r| r == "origin"), NO_REMOTE);
    run(as_user(&t.path).args(["push", "-q", "-u", "origin", &t.branch]))?;
    forget(t);
    Ok(())
}

/// Opens a pull request of the pushed branch into the one it came from (none known: the
/// repository's default); no title: the issue's it was started for, closing it, else gh fills it
/// from the commits. Its address.
pub fn pr_create(t: &Tree, title: &str, body: &str) -> anyhow::Result<String> {
    let said = out(gh(&t.path).args(pr_args(t, title, body)))?;
    forget(t);
    Ok(said.lines().last().unwrap_or_default().to_string())
}

fn pr_args(t: &Tree, title: &str, body: &str) -> Vec<String> {
    let mut a: Vec<String> = ["pr", "create", "--head", &t.branch].map(String::from).into();
    if !t.base.is_empty() {
        a.extend(["--base".into(), t.base.clone()]);
    }
    // No title: the issue's it was started for, else gh's from the commits. An issue's is closed by it.
    let title = Some(title.trim()).filter(|t| !t.is_empty()).or(t.issue.as_ref().map(|i| i.title.as_str()));
    let Some(title) = title else {
        a.push("--fill".into());
        return a;
    };
    let body = match t.issue.as_ref().map(|i| format!("Closes #{}", i.number)) {
        Some(closes) if !body.contains(&closes) => [body.trim(), &closes].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join("\n\n"),
        _ => body.into(),
    };
    a.extend(["--title".into(), title.into(), "--body".into(), body]);
    a
}

/// Where a pane's branch is on GitHub: its pull request's address and state, its latest CI run.
#[derive(serde::Serialize, Clone, Default, Debug, PartialEq)]
pub struct Status {
    pub pr: Option<String>,
    pub pr_state: Option<PrState>,
    pub ci: Option<Ci>,
}

/// A pull request's state; closed is without merging.
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PrState {
    Open,
    Merged,
    Closed,
}

impl Status {
    /// Its pull request is merged or closed: it won't change again.
    pub fn pr_done(&self) -> bool {
        matches!(self.pr_state, Some(PrState::Merged | PrState::Closed))
    }
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Ci {
    /// "pending", "passing" or "failing".
    pub state: &'static str,
    pub url: String,
}

// ponytail: one cache for every window, per branch: a minute while it may change (not pushed, CI
// running, a PR open: its merge is noticed within the minute), ten once it's settled (the PR merged
// or closed, or no PR and no CI running: one opened outside kaptn shows up to ten minutes late);
// pushing or opening a PR forgets it. gh is asked at most that often per pushed branch, whoever
// polls. A webhook or `gh run watch` if that's too slow.
const FRESH: Duration = Duration::from_secs(60);
const SETTLED: Duration = Duration::from_secs(10 * 60);
static ASKED: Mutex<BTreeMap<(PathBuf, String), (Instant, Status)>> = Mutex::new(BTreeMap::new());

fn forget(t: &Tree) {
    ASKED.lock().unwrap().remove(&(t.repo.clone(), t.branch.clone()));
}

/// The branch's status; gh is asked only once it's pushed (a local ref says so), and then at most
/// as often as the cache says. gh missing or signed out: no PR, no CI, as for a branch without them.
pub fn status(t: &Tree) -> Status {
    let key = (t.repo.clone(), t.branch.clone());
    let settled = |s: &Status| s.pr_done() || s.pr.is_none() && s.ci.as_ref().is_none_or(|c| c.state != "pending");
    let fresh = |(at, s): &&(Instant, Status)| at.elapsed() < if settled(s) { SETTLED } else { FRESH };
    if let Some((_, s)) = ASKED.lock().unwrap().get(&key).filter(fresh) {
        return s.clone();
    }
    // Not pushed: nothing to ask, and nothing kept (a push from a terminal shows at the next look).
    if crate::worktrees::commit_of(&t.repo, &format!("refs/remotes/origin/{}", t.branch)).is_none() {
        return Status::default();
    }
    let s = on_github(t);
    ASKED.lock().unwrap().insert(key, (Instant::now(), s.clone()));
    s
}

/// The pushed branch's pull request and latest CI run, gh asked for both at once. A pull request
/// whose head isn't in the branch's history is an older branch's of the same name, not this one's.
fn on_github(t: &Tree) -> Status {
    let ask = |args: &[&str]| out(gh(&t.repo).args(args)).ok();
    std::thread::scope(|s| {
        let pr = s.spawn(|| ask(&["pr", "view", &t.branch, "--json", "url,state,headRefOid"]).and_then(|j| pr_of(&j)).filter(|(.., head)| ours(t, head)));
        let ci = ask(&["run", "list", "--branch", &t.branch, "--limit", "1", "--json", "status,conclusion,url"]).and_then(|j| latest_run(&j));
        let (pr, pr_state) = pr.join().unwrap_or_default().map(|(url, state, _)| (url, state)).unzip();
        Status { pr, pr_state, ci }
    })
}

/// Commit `head` is the branch's, or in its history, here or on origin.
fn ours(t: &Tree, head: &str) -> bool {
    ["refs/heads", "refs/remotes/origin"].iter().any(|at| run(git(&t.repo).args(["merge-base", "--is-ancestor", head, &format!("{at}/{}", t.branch)])).is_ok())
}

/// `gh pr view --json url,state,headRefOid`: its address, state and head commit.
fn pr_of(json: &str) -> Option<(String, PrState, String)> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let state = match v["state"].as_str()? {
        "MERGED" => PrState::Merged,
        "CLOSED" => PrState::Closed,
        _ => PrState::Open,
    };
    Some((v["url"].as_str()?.into(), state, v["headRefOid"].as_str().unwrap_or_default().into()))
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
        assert_eq!(pr_of(r#"{"headRefOid":"f00d","state":"MERGED","url":"https://github.com/cli/cli/pull/1"}"#), Some(("https://github.com/cli/cli/pull/1".into(), PrState::Merged, "f00d".into())));
        assert_eq!(pr_of(r#"{"state":"CLOSED","url":"https://github.com/cli/cli/pull/14765"}"#).map(|p| p.1), Some(PrState::Closed));
        assert_eq!(pr_of(r#"{"state":"OPEN","url":"https://github.com/cli/cli/pull/14783"}"#).map(|p| p.1), Some(PrState::Open));
        assert_eq!(serde_json::json!(PrState::Merged), "merged", "as the window reads it");
        assert_eq!(pr_of("no pull requests found"), None);
    }

    #[test]
    fn pr_request() {
        let t = Tree { repo: "r".into(), path: "p".into(), branch: "kaptn/claude-1".into(), base: "main".into(), issue: None };
        assert_eq!(pr_args(&t, "  ", ""), ["pr", "create", "--head", "kaptn/claude-1", "--base", "main", "--fill"]);
        assert_eq!(pr_args(&Tree { base: String::new(), ..t.clone() }, "Fix it", "Why;\n`rm -rf`"), ["pr", "create", "--head", "kaptn/claude-1", "--title", "Fix it", "--body", "Why;\n`rm -rf`"]);
        // Started for an issue: its title when none is given, and the issue closed by it either way.
        let t = Tree { issue: Some(crate::trackers::IssueRef { number: 7, title: "Crash".into(), url: "u".into() }), base: String::new(), ..t };
        assert_eq!(pr_args(&t, "", ""), ["pr", "create", "--head", "kaptn/claude-1", "--title", "Crash", "--body", "Closes #7"]);
        assert_eq!(pr_args(&t, "Fix it", "Why "), ["pr", "create", "--head", "kaptn/claude-1", "--title", "Fix it", "--body", "Why\n\nCloses #7"]);
        assert_eq!(pr_args(&t, "Fix it", "Closes #7 too"), ["pr", "create", "--head", "kaptn/claude-1", "--title", "Fix it", "--body", "Closes #7 too"]);
    }

    #[test]
    fn setup_problems_said_plainly() {
        assert_eq!(plain("To get started with GitHub CLI, please run:  gh auth login"), NO_LOGIN);
        assert_eq!(plain("no git remotes found"), NO_REMOTE);
        assert_eq!(plain("x"), "gh: x");
    }

    #[test]
    fn commit_then_push_without_a_remote() {
        let base = std::env::temp_dir().join(format!("kaptn-ship-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let git = |dir: &Path, a: &[&str]| run(as_user(dir).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(a)).unwrap();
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
        let head = git(&t.path, &["rev-parse", "HEAD"]);
        assert_eq!(git(&bare, &["rev-parse", &t.branch]), head);
        // A pull request by this branch's name is its own only if its head is in its history: one an
        // older branch of that name had (here, a commit on main since) isn't.
        assert!(ours(&t, &head) && ours(&t, &git(&t.path, &["rev-parse", "HEAD~1"])));
        std::fs::write(repo.join("c.txt"), "c\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-q", "-m", "elsewhere"]);
        assert!(!ours(&t, &git(&repo, &["rev-parse", "HEAD"])), "not in its history");
        assert!(!ours(&t, "0123456789abcdef0123456789abcdef01234567"), "not known here");
        crate::worktrees::discard(&t);
        let _ = std::fs::remove_dir_all(&base);
    }
}
