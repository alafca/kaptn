//! A pane's worktree out to GitHub or GitLab: its work committed, its branch pushed, a pull (merge)
//! request opened with `gh` (`glab`), and how CI went on it. As the user would do it: their name on
//! the commit, their hooks, their git and gh/glab sign-ins (kaptn never reads those, and never
//! prompts for them: it would hang).
use crate::trackers::{Forge, Kind};
use crate::worktrees::{as_user, git, run, Tree};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::ffi::OsStr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const NO_REMOTE: &str = "this repository has no remote called origin: add one (`git remote add origin <url>`), then push again";

/// Where the worktree's repository is (trackers.rs), its account's env included; none without an
/// origin (gh, as before, says what's missing).
fn forge(dir: &Path) -> Option<Forge> {
    crate::trackers::Trackers::new(&crate::state_dir()).forge(dir)
}

/// What the forge's tool (gh, or glab for GitLab), run in `dir` as the folder's account, printed.
fn out(dir: &Path, f: Option<&Forge>, args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> anyhow::Result<String> {
    let kind = f.map_or(Kind::Github, |f| f.kind);
    let host = f.map_or(kind.default_host(), |f| &f.host);
    let mut c = crate::trackers::command(kind, host, f.and_then(|f| f.env.clone()))?;
    let said = crate::trackers::output(c.current_dir(dir).args(args), kind, host).map_err(|e| if e.to_string().contains("no git remotes") { anyhow::anyhow!(NO_REMOTE) } else { e })?;
    Ok(String::from_utf8_lossy(&said).trim().to_string())
}

/// The repository for the tool's `--repo`, so it needn't recognise origin's host (an SSH alias like
/// `github-work` it can't): gh takes `HOST/OWNER/REPO`, glab an address.
fn repo_arg(f: &Forge) -> String {
    match f.kind {
        Kind::Github => format!("{}/{}", f.host, f.repo),
        Kind::Gitlab => format!("https://{}/{}", f.host, f.repo),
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

/// Opens a pull request (GitLab: a merge request) of the pushed branch into the one it came from
/// (none known: the repository's default); no title: the issue's it was started for, closing it,
/// else the tool fills it from the commits. Its address.
pub fn pr_create(t: &Tree, title: &str, body: &str) -> anyhow::Result<String> {
    let f = forge(&t.path);
    let said = out(&t.path, f.as_ref(), pr_args(t, title, body, f.as_ref().map_or(Kind::Github, |f| f.kind), f.as_ref().map(repo_arg)))?;
    forget(t);
    let address = said.lines().rev().find(|l| l.contains("://")).map(|l| l.trim().to_string());
    address.ok_or_else(|| anyhow::anyhow!("the request was sent, but no address came back: {said}"))
}

fn pr_args(t: &Tree, title: &str, body: &str, kind: Kind, repo: Option<String>) -> Vec<String> {
    let (branch, base, about) = match kind {
        Kind::Github => (["pr", "create", "--head"], "--base", "--body"),
        Kind::Gitlab => (["mr", "create", "--source-branch"], "--target-branch", "--description"),
    };
    let mut a: Vec<String> = branch.iter().map(|s| s.to_string()).chain([t.branch.clone()]).collect();
    if kind == Kind::Gitlab {
        a.push("--yes".into()); // glab asks to confirm otherwise
    }
    if let Some(r) = repo {
        a.extend(["--repo".into(), r]);
    }
    if !t.base.is_empty() {
        a.extend([base.into(), t.base.clone()]);
    }
    // No title: the issue's it was started for, else the tool's from the commits. An issue's is closed by it.
    let title = Some(title.trim()).filter(|t| !t.is_empty()).or(t.issue.as_ref().map(|i| i.title.as_str()));
    let Some(title) = title else {
        a.push("--fill".into());
        return a;
    };
    let body = match t.issue.as_ref().map(|i| format!("Closes #{}", i.number)) {
        Some(closes) if !body.contains(&closes) => [body.trim(), &closes].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join("\n\n"),
        _ => body.into(),
    };
    a.extend(["--title".into(), title.into(), about.into(), body]);
    a
}

/// Where a pane's branch is on GitHub or GitLab: its pull (merge) request's address and state, its
/// latest CI run.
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
    let f = forge(&t.path);
    let s = match &f {
        Some(f) if f.kind == Kind::Gitlab => on_gitlab(t, f),
        _ => on_github(t, f.as_ref()),
    };
    ASKED.lock().unwrap().insert(key, (Instant::now(), s.clone()));
    s
}

/// The pushed branch's pull request and latest CI run, gh asked for both at once. A pull request
/// whose head isn't in the branch's history is an older branch's of the same name, not this one's.
fn on_github(t: &Tree, f: Option<&Forge>) -> Status {
    let repo = f.map(repo_arg).map(|r| vec!["--repo".to_string(), r]).unwrap_or_default();
    let ask = |args: &[&str]| out(&t.repo, f, args.iter().map(|a| a.to_string()).chain(repo.iter().cloned())).ok();
    std::thread::scope(|s| {
        let pr = s.spawn(|| ask(&["pr", "view", &t.branch, "--json", "url,state,headRefOid"]).and_then(|j| pr_of(&j)).filter(|(.., head)| ours(t, head)));
        let ci = ask(&["run", "list", "--branch", &t.branch, "--limit", "1", "--json", "status,conclusion,url"]).and_then(|j| latest_run(&j));
        let (pr, pr_state) = pr.join().unwrap_or_default().map(|(url, state, _)| (url, state)).unzip();
        Status { pr, pr_state, ci }
    })
}

/// The same from GitLab's API: the branch's newest merge request, and the newest pipeline on its
/// head commit (a merge request's pipelines run on `refs/merge-requests/…`, not the branch), else
/// on the branch.
fn on_gitlab(t: &Tree, f: &Forge) -> Status {
    let project = format!("projects/{}", crate::trackers::encode(&f.repo));
    let branch = crate::trackers::encode(&t.branch);
    let ask = |path: String| out(&t.repo, Some(f), ["api", "--hostname", &f.host, &path]).ok();
    // ponytail: the newest by update time is taken for the branch's (an older one of the same name
    // is filtered out by its head commit, `ours`).
    let mr = ask(format!("{project}/merge_requests?source_branch={branch}&order_by=updated_at&per_page=1")).and_then(|j| mr_of(&j)).filter(|(.., head)| ours(t, head));
    let on = mr.as_ref().map_or_else(|| format!("ref={branch}"), |(.., head)| format!("sha={head}"));
    let ci = ask(format!("{project}/pipelines?{on}&per_page=1")).and_then(|j| latest_pipeline(&j));
    let (pr, pr_state) = mr.map(|(url, state, _)| (url, state)).unzip();
    Status { pr, pr_state, ci }
}

/// GitLab's merge requests for a branch, newest first: the first's address, state and head commit.
fn mr_of(json: &str) -> Option<(String, PrState, String)> {
    let all: serde_json::Value = serde_json::from_str(json).ok()?;
    let v = all.get(0)?;
    let state = match v["state"].as_str()? {
        "merged" => PrState::Merged,
        "closed" | "locked" => PrState::Closed,
        _ => PrState::Open,
    };
    Some((v["web_url"].as_str()?.into(), state, v["sha"].as_str().unwrap_or_default().into()))
}

/// GitLab's pipelines for a branch, newest first: the first's state.
fn latest_pipeline(json: &str) -> Option<Ci> {
    let all: serde_json::Value = serde_json::from_str(json).ok()?;
    let p = all.get(0)?;
    let state = match p["status"].as_str()? {
        "success" | "skipped" => "passing",
        "failed" | "canceled" => "failing",
        _ => "pending",
    };
    Some(Ci { state, url: p["web_url"].as_str()?.into() })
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
        let pr_args = |t: &Tree, title: &str, body: &str| pr_args(t, title, body, Kind::Github, None);
        assert_eq!(pr_args(&t, "  ", ""), ["pr", "create", "--head", "kaptn/claude-1", "--base", "main", "--fill"]);
        assert_eq!(pr_args(&Tree { base: String::new(), ..t.clone() }, "Fix it", "Why;\n`rm -rf`"), ["pr", "create", "--head", "kaptn/claude-1", "--title", "Fix it", "--body", "Why;\n`rm -rf`"]);
        // Started for an issue: its title when none is given, and the issue closed by it either way.
        let t = Tree { issue: Some(crate::trackers::IssueRef { number: 7, title: "Crash".into(), url: "u".into() }), base: String::new(), ..t };
        assert_eq!(pr_args(&t, "", ""), ["pr", "create", "--head", "kaptn/claude-1", "--title", "Crash", "--body", "Closes #7"]);
        assert_eq!(pr_args(&t, "Fix it", "Why "), ["pr", "create", "--head", "kaptn/claude-1", "--title", "Fix it", "--body", "Why\n\nCloses #7"]);
        assert_eq!(pr_args(&t, "Fix it", "Closes #7 too"), ["pr", "create", "--head", "kaptn/claude-1", "--title", "Fix it", "--body", "Closes #7 too"]);
    }

    #[test]
    fn merge_requests_on_gitlab() {
        let t = Tree { repo: "r".into(), path: "p".into(), branch: "kaptn/claude-1".into(), base: "main".into(), issue: None };
        let f = Forge { kind: Kind::Gitlab, host: "gitlab.example.com".into(), repo: "g/p".into(), env: None };
        assert_eq!(pr_args(&t, "", "", Kind::Gitlab, Some(repo_arg(&f))), ["mr", "create", "--source-branch", "kaptn/claude-1", "--yes", "--repo", "https://gitlab.example.com/g/p", "--target-branch", "main", "--fill"]);
        let t = Tree { issue: Some(crate::trackers::IssueRef { number: 7, title: "Crash".into(), url: "u".into() }), ..t };
        assert_eq!(pr_args(&t, "", "", Kind::Gitlab, None)[7..], ["--title", "Crash", "--description", "Closes #7"]);
        assert_eq!(repo_arg(&Forge { kind: Kind::Github, host: "github.com".into(), repo: "o/r".into(), env: None }), "github.com/o/r");
        // As GitLab's API answers (v4).
        assert_eq!(mr_of(r#"[{"state":"merged","web_url":"https://gitlab.com/g/p/-/merge_requests/3","sha":"f00d"}]"#), Some(("https://gitlab.com/g/p/-/merge_requests/3".into(), PrState::Merged, "f00d".into())));
        assert_eq!(mr_of(r#"[{"state":"opened","web_url":"u","sha":"a"}]"#).map(|m| m.1), Some(PrState::Open));
        assert_eq!(mr_of("[]"), None);
        let ci = |j: &str| latest_pipeline(j).map(|c| c.state);
        assert_eq!(ci(r#"[{"status":"success","web_url":"u"}]"#), Some("passing"));
        assert_eq!(ci(r#"[{"status":"failed","web_url":"u"}]"#), Some("failing"));
        assert_eq!(ci(r#"[{"status":"running","web_url":"u"}]"#), Some("pending"));
        assert_eq!(ci(r#"[{"status":"manual","web_url":"u"}]"#), Some("pending"), "waiting for someone to start it");
        assert_eq!(ci("[]"), None);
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
