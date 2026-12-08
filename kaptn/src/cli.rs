//! `kaptn pane …`: drives the panes of the running kaptn from a terminal, or from an agent inside a
//! pane (the kaptn skill, skill/SKILL.md). Each command is one request to the daemon's `/cli` (the
//! same requests a window sends), and prints plain text an agent can read, or with `--json` the
//! daemon's reply as is. `kaptn notify` (agents' hooks) sends its request the same way.
use crate::files::read_json;
use crate::lifecycle::info_path;
use crate::DaemonInfo;
use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::time::Duration;

/// Other agents and shells in kaptn panes.
#[derive(Parser)]
#[command(name = "kaptn pane", disable_version_flag = true)]
struct Pane {
    /// Print the daemon's reply as JSON instead of text.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Every pane: id, state, agent, title, folder.
    List,
    /// A new pane (a shell without --agent); prints its id.
    Spawn {
        #[arg(long)]
        agent: Option<String>,
        /// The agent's account, by name (default: its only one).
        #[arg(long)]
        account: Option<String>,
        /// Where it starts (default: here).
        #[arg(long)]
        cwd: Option<String>,
        /// Its task, handed over in .kaptn/in/<id>.md; its answer goes to .kaptn/out/<id>.md.
        #[arg(long)]
        prompt: Option<String>,
        /// A new conversation, even where kaptn would continue the folder's last one.
        #[arg(long)]
        fresh: bool,
        /// The pane's name in the window.
        #[arg(long)]
        name: Option<String>,
        /// In a new tab, instead of beside the pane that asked.
        #[arg(long)]
        tab: bool,
        /// In a new worktree of the folder's repository, on a branch of its own (kaptn/<agent>-<id>).
        #[arg(long)]
        worktree: bool,
        /// It can't change files, but for its answer (its agent's own sandbox).
        #[arg(long)]
        read_only: bool,
        /// Continues this past conversation (`kaptn home sessions`) instead of starting one.
        #[arg(long)]
        session: Option<String>,
        /// Works on this issue of the folder's repository (`kaptn home issues`), in a worktree of
        /// its own, the issue for its task. One agent per issue.
        #[arg(long)]
        issue: Option<u64>,
    },
    /// Types text into the pane, then Enter.
    Send {
        id: u32,
        #[arg(required = true, num_args = 1..)]
        text: Vec<String>,
        #[arg(long)]
        no_enter: bool,
    },
    /// The pane's screen as text.
    Read {
        id: u32,
        #[arg(long, default_value_t = 200)]
        lines: usize,
    },
    /// Until the pane's agent finished (exit 0), needs you (2), the time's up (3), or the pane closed (4).
    /// Several panes: until all of them, or with --any the first.
    Wait {
        #[arg(required = true, num_args = 1..)]
        ids: Vec<u32>,
        /// Like 90s, 20m or 1h (default 20m).
        #[arg(long, value_parser = seconds)]
        timeout: Option<u64>,
        /// Until this text shows after what was last sent (for shells).
        #[arg(long)]
        text: Option<String>,
        /// Until the first of the panes, not all of them.
        #[arg(long)]
        any: bool,
    },
    /// The answer it wrote to .kaptn/out/<id>.md.
    Result { id: u32 },
    /// Ends the pane's program.
    Close { id: u32 },
    /// What the pane changed: its worktree's work, or its folder's uncommitted changes.
    Diff { id: u32 },
    /// A pane in a worktree of its own: closes it, then merges its branch back (--merge) or deletes it
    /// with its work (--delete).
    End {
        id: u32,
        #[arg(long, conflicts_with = "delete", required_unless_present = "delete")]
        merge: bool,
        #[arg(long)]
        delete: bool,
    },
    /// A pane in a worktree of its own: commits all it changed on its branch, as you.
    Commit {
        id: u32,
        #[arg(short, long)]
        message: String,
    },
    /// Pushes the pane's worktree branch to origin.
    Push { id: u32 },
    /// Opens a pull request of the pane's pushed branch (gh); prints its address. No --title: gh
    /// fills it in from the commits.
    Pr {
        id: u32,
        #[arg(long)]
        title: Option<String>,
        #[arg(long, default_value = "")]
        body: String,
    },
    /// The agents' accounts: agent, name, id.
    Accounts,
    /// Each account's usage limits, as its agent last reported them.
    Usage,
}

/// Runs one `kaptn pane` command; the process exit code. 1: error; `wait`: 2 the pane needs you,
/// 3 timeout, 4 the pane closed.
pub fn run(args: &[String]) -> i32 {
    let p = match Pane::try_parse_from(std::iter::once("kaptn pane".to_string()).chain(args.iter().cloned())) {
        Ok(p) => p,
        // Help asked for: exit 0. A mistake: 1, never 2 (that's "needs you").
        Err(e) => {
            let _ = e.print();
            return if e.use_stderr() { 1 } else { 0 };
        }
    };
    match command(p.cmd, p.json) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("kaptn pane: {e}");
            1
        }
    }
}

fn command(cmd: Cmd, as_json: bool) -> anyhow::Result<i32> {
    let out = |reply: &Value, text: &dyn Fn(&Value) -> String| println!("{}", if as_json { reply.to_string() } else { text(reply) });
    let field = |k: &'static str| move |r: &Value| r[k].as_str().unwrap_or_default().trim_end().to_string();
    match cmd {
        Cmd::List => out(&ask(json!({"t": "list"}))?, &list_text),
        Cmd::Spawn { agent, account, cwd, prompt, fresh, name, tab, worktree, read_only, session, issue } => {
            let cwd = cwd.or_else(|| std::env::current_dir().ok().map(|d| d.to_string_lossy().into_owned()));
            let near = std::env::var("KAPTN_PANE_ID").ok().and_then(|s| s.parse::<u32>().ok());
            let req = json!({"t": "spawn", "agent": agent, "account": account, "cwd": cwd, "prompt": prompt, "near": near, "fresh": fresh, "name": name, "tab": tab, "worktree": worktree, "read_only": read_only, "session": session, "issue": issue});
            out(&ask(req)?, &|r| r["id"].to_string());
        }
        Cmd::Send { id, text, no_enter } => quiet(ask(json!({"t": "send", "id": id, "text": text.join(" "), "enter": !no_enter}))?, as_json),
        Cmd::Read { id, lines } => out(&ask(json!({"t": "read", "id": id, "lines": lines}))?, &field("text")),
        Cmd::Wait { ids, timeout, text, any } => return wait(&ids, timeout, text.as_deref(), any, as_json),
        Cmd::Result { id } => out(&ask(json!({"t": "result", "id": id}))?, &field("text")),
        Cmd::Close { id } => quiet(ask(json!({"t": "kill", "id": id}))?, as_json),
        Cmd::Diff { id } => {
            let r = ask(json!({"t": "diff", "pane": id}))?;
            out(&r, &|r| format!("{}\n\n{}", r["against"].as_str().unwrap_or_default(), r["text"].as_str().unwrap_or("(no changes)")));
        }
        Cmd::End { id, merge, .. } => quiet(ask(json!({"t": "worktreeend", "pane": id, "merge": merge}))?, as_json),
        Cmd::Commit { id, message } => quiet(ask(json!({"t": "commit", "pane": id, "message": message}))?, as_json),
        Cmd::Push { id } => quiet(ask(json!({"t": "push", "pane": id}))?, as_json),
        Cmd::Pr { id, title, body } => out(&ask(json!({"t": "prcreate", "pane": id, "title": title.unwrap_or_default(), "body": body}))?, &field("text")),
        Cmd::Accounts => out(&ask(json!({"t": "agents"}))?, &accounts_text),
        Cmd::Usage => out(&ask(json!({"t": "usage"}))?, &usage_text),
    }
    Ok(0)
}

/// A command with nothing to say when it worked (but its reply, with --json).
fn quiet(reply: Value, as_json: bool) {
    if as_json {
        println!("{reply}");
    }
}

fn list_text(reply: &Value) -> String {
    let panes = reply["panes"].as_array().into_iter().flatten().filter(|p| p["login"] != true);
    let s = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let rows: Vec<_> = panes.map(|p| [p["id"].to_string(), s(&p["state"]), p["agent"].as_str().unwrap_or("shell").into(), s(&p["title"]), s(&p["cwd"])].join("\t")).collect();
    rows.join("\n")
}

fn accounts_text(reply: &Value) -> String {
    let s = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let rows: Vec<_> = reply["accounts"].as_array().into_iter().flatten().map(|a| [s(&a["agent"]), s(&a["name"]), s(&a["id"])].join("\t")).collect();
    rows.join("\n")
}

/// One line per limit: agent, account, window, % used, when it resets (unix seconds).
fn usage_text(reply: &Value) -> String {
    let mut rows = vec![];
    for a in reply["accounts"].as_array().into_iter().flatten() {
        let (agent, name) = (a["agent"].as_str().unwrap_or_default(), a["name"].as_str().unwrap_or_default());
        let limits = a["usage"]["limits"].as_array().cloned().unwrap_or_default();
        if limits.is_empty() {
            rows.push(format!("{agent}\t{name}\tno limits reported"));
        }
        for l in limits {
            let used = l["used_percent"].as_f64().unwrap_or(0.0);
            rows.push(format!("{agent}\t{name}\t{}\t{used:.0}%\t{}", l["label"].as_str().unwrap_or_default(), l["resets_at"]));
        }
    }
    rows.join("\n")
}

/// How a pane's wait ended, as an exit code: 0 done, 2 needs you, 3 timeout, 4 closed.
fn code(state: &str) -> i32 {
    match state {
        "needs" => 2,
        "timeout" => 3,
        "exited" => 4,
        _ => 0,
    }
}

/// Waits on each pane at once (one request each). With one pane prints its state (and, when it
/// needs you, what it asks); with several, `<id> <state>` per pane as each ends, or only the first
/// with `any`. The exit code is the most urgent outcome: needs you, then timeout, then closed.
fn wait(ids: &[u32], timeout: Option<u64>, text: Option<&str>, any: bool, as_json: bool) -> anyhow::Result<i32> {
    // The daemon answers when the wait ends; give it that long, and a margin.
    let patience = Duration::from_secs(timeout.unwrap_or(20 * 60) + 30);
    let (tx, rx) = std::sync::mpsc::channel();
    for &id in ids {
        let (tx, req) = (tx.clone(), json!({"t": "wait", "id": id, "text": text, "timeout": timeout}));
        std::thread::spawn(move || tx.send((id, ask_within(req, patience))));
    }
    drop(tx);
    let mut codes = vec![];
    for (id, reply) in rx {
        let reply = reply?;
        let state = reply["state"].as_str().unwrap_or_default();
        let shown = match reply["asking"].as_str() {
            Some(why) => format!("{state}\t{why}"),
            None => state.to_string(),
        };
        match (as_json, ids.len()) {
            (true, _) => println!("{}", json!({"id": id, "state": state, "asking": reply["asking"]})),
            (false, 1) => println!("{shown}"),
            (false, _) => println!("{id}\t{shown}"),
        }
        codes.push(code(state));
        if any {
            break;
        }
    }
    Ok([2, 3, 4].into_iter().find(|c| codes.contains(c)).unwrap_or(0))
}

/// Flows: teams of agents run by kaptn (docs/FLOWS.md).
#[derive(Parser)]
#[command(name = "kaptn flow", disable_version_flag = true)]
struct FlowCli {
    /// Print the daemon's reply as JSON instead of text.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    cmd: FlowCmd,
}

#[derive(Subcommand)]
enum FlowCmd {
    /// Checks a flow file: what's wrong with it, or "ok".
    Check { file: String },
    /// Starts a run of a flow (a file, a name in .kaptn/flows/, or built in: review) here; prints its id.
    Run {
        flow: String,
        /// What it's for: the task its nodes get as {input} (with --file, or a flow that names an
        /// input file, it's added to that file's text).
        input: Vec<String>,
        /// A file whose text is the input (a spec, an issue saved as a file).
        #[arg(long)]
        file: Option<String>,
        /// A value for one of the flow's vars, like --set check="cargo test" (repeat for more).
        #[arg(long = "set", value_name = "NAME=VALUE")]
        set: Vec<String>,
        /// The folder it runs in (default: here).
        #[arg(long)]
        cwd: Option<String>,
    },
    /// The runs going now.
    List,
    /// A run's nodes: state, round, verdict, pane.
    Show { run: String },
    /// Until the run ends (exit 0 if it went well, 1 if not), or a node needs you (2).
    Wait {
        run: String,
        #[arg(long, value_parser = seconds)]
        timeout: Option<u64>,
    },
    /// Approves a checkpoint the run is waiting at.
    Approve {
        run: String,
        node: String,
        #[arg(long, default_value = "")]
        note: String,
    },
    /// Rejects a checkpoint the run is waiting at.
    Reject {
        run: String,
        node: String,
        #[arg(long, default_value = "")]
        note: String,
    },
    /// Ends a run now.
    Stop { run: String },
    /// Answers a merge conflict: you resolved it in its merge folder; or, with --leave, the node's
    /// work stays on its branch and isn't brought in.
    Merge {
        run: String,
        #[arg(long)]
        leave: bool,
    },
    /// Raises the run's token budget (or a node's, with --node) to TOKENS: a run paused on it goes on.
    Budget {
        run: String,
        tokens: u64,
        #[arg(long)]
        node: Option<String>,
    },
}

/// kaptn's projects, workspaces and past conversations (Home's, and the Captain's to use).
#[derive(Parser)]
#[command(name = "kaptn home", disable_version_flag = true)]
struct HomeCli {
    /// Print the daemon's reply as JSON instead of text.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    cmd: HomeCmd,
}

#[derive(Subcommand)]
enum HomeCmd {
    /// Projects, newest first: folder, last active, agents, panes (needing you), branch, groups.
    Projects {
        #[arg(long)]
        group: Option<String>,
    },
    /// Project groups: name, root folders, folders.
    Groups,
    /// Makes or changes a group: its projects are those under a --root, and each --folder.
    Group {
        name: String,
        #[arg(long)]
        root: Vec<String>,
        #[arg(long)]
        folder: Vec<String>,
        /// Takes the given roots and folders out of it (none given: the group goes).
        #[arg(long)]
        remove: bool,
    },
    /// Workspaces: id, name, folder; the user's is marked.
    Workspaces,
    /// The workspace for a folder: the one there is, else a new one; prints its id.
    Open {
        folder: String,
        #[arg(long)]
        name: Option<String>,
    },
    /// Pane worktrees left behind (their pane closed without merging or deleting them), newest
    /// first: folder, branch, repository, commits ahead, files changed but not committed.
    Worktrees,
    /// Worktrees archived once their pull request was done, newest first: when (unix ms), branch,
    /// repository, pull request, workspace, title.
    Archived,
    /// Past conversations, newest first: agent, account, id, when (unix ms), folder, first message.
    Sessions {
        #[arg(long)]
        folder: Option<String>,
    },
    /// The open issues of this folder's repository (GitHub, GitLab), latest change first: number,
    /// title, labels, assignees, address.
    Issues {
        /// Only those assigned to you.
        #[arg(long)]
        mine: bool,
        #[arg(long, default_value = "")]
        search: String,
        /// Only those with this label.
        #[arg(long, default_value = "")]
        label: String,
        /// The repository's folder (default: here).
        #[arg(long)]
        folder: Option<String>,
    },
    /// An issue with its comments. No number: the one this pane was started for.
    Issue {
        number: Option<u64>,
        /// The repository's folder (default: here).
        #[arg(long)]
        folder: Option<String>,
    },
    /// The open issues assigned to you in every repository, each tracker account's: number,
    /// title, repository, account, the folder of its workspace (if one), address.
    MyIssues,
}

/// Runs one `kaptn home` command; the exit code.
pub fn home(args: &[String]) -> i32 {
    let h = match HomeCli::try_parse_from(std::iter::once("kaptn home".to_string()).chain(args.iter().cloned())) {
        Ok(h) => h,
        Err(e) => {
            let _ = e.print();
            return if e.use_stderr() { 1 } else { 0 };
        }
    };
    match home_command(h.cmd, h.json) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("kaptn home: {e}");
            1
        }
    }
}

fn home_command(cmd: HomeCmd, as_json: bool) -> anyhow::Result<()> {
    let out = |req: Value, text: &dyn Fn(&Value) -> String| ask(req).map(|reply| println!("{}", if as_json { reply.to_string() } else { text(&reply) }));
    match cmd {
        HomeCmd::Projects { group } => out(json!({"t": "projects"}), &|r| projects_text(r, group.as_deref())),
        HomeCmd::Groups => out(json!({"t": "projects"}), &groups_text),
        HomeCmd::Group { name, root, folder, remove } => group_command(&name, &root, &folder, remove, as_json),
        HomeCmd::Workspaces => out(json!({"t": "layout"}), &workspaces_text),
        HomeCmd::Worktrees => out(json!({"t": "worktrees"}), &worktrees_text),
        HomeCmd::Archived => out(json!({"t": "archives"}), &archived_text),
        HomeCmd::Open { folder, name } => out(json!({"t": "workspaceopen", "path": absolute(&folder), "name": name}), &|r| text_of(&r["id"])),
        HomeCmd::Sessions { folder } => out(json!({"t": "sessions"}), &|r| sessions_text(r, folder.as_deref())),
        HomeCmd::Issues { mine, search, label, folder } => out(json!({"t": "issues", "cwd": absolute(folder.as_deref().unwrap_or(".")), "mine": mine, "search": search, "label": label}), &issues_text),
        HomeCmd::MyIssues => out(json!({"t": "myissues"}), &my_issues_text),
        // Inside a pane started for an issue, no number and no folder: the daemon knows which.
        HomeCmd::Issue { number, folder } => out(json!({"t": "issue", "cwd": (number.is_some() || folder.is_some()).then(|| absolute(folder.as_deref().unwrap_or("."))), "number": number}), &issue_text),
    }
}

fn issues_text(r: &Value) -> String {
    let all = |v: &Value| v.as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
    lines(&r["issues"], |i| vec![format!("#{}", i["number"]), text_of(&i["title"]), all(&i["labels"]), all(&i["assignees"]), text_of(&i["url"])])
}

fn my_issues_text(r: &Value) -> String {
    lines(&r["issues"], |i| vec![format!("#{}", i["number"]), text_of(&i["title"]), text_of(&i["repo"]), text_of(&i["account"]), text_of(&i["folder"]), text_of(&i["url"])])
}

fn issue_text(r: &Value) -> String {
    let i = &r["issue"];
    let mut t = format!("#{} {}\n{}\nby {}\n\n{}\n", i["number"], text_of(&i["title"]), text_of(&i["url"]), text_of(&i["author"]), text_of(&i["body"]).trim());
    for c in i["comments"].as_array().into_iter().flatten() {
        t.push_str(&format!("\n--- {} ({})\n{}\n", text_of(&c["author"]), text_of(&c["at"]), text_of(&c["body"]).trim()));
    }
    t
}

fn text_of(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn absolute(d: &str) -> String {
    std::path::absolute(d).map_or_else(|_| d.to_string(), |p| p.to_string_lossy().into_owned())
}

/// Lines of tab-separated fields, one per item of `list`.
fn lines(list: &Value, row: impl Fn(&Value) -> Vec<String>) -> String {
    list.as_array().into_iter().flatten().map(|x| row(x).join("\t")).collect::<Vec<_>>().join("\n")
}

fn projects_text(r: &Value, group: Option<&str>) -> String {
    let now = crate::resume::now_ms();
    let ago = |ms: i64| if ms == 0 { "-".into() } else { format!("{}h ago", (now - ms) / 3_600_000) };
    let join = |v: &Value| v.as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(",");
    let rows = r["projects"].as_array().into_iter().flatten().filter(|p| group.is_none_or(|g| p["groups"].as_array().is_some_and(|gs| gs.iter().any(|x| x == g))));
    rows.map(|p| [text_of(&p["path"]), ago(p["updated"].as_i64().unwrap_or(0)), join(&p["agents"]), format!("{} panes, {} need you", p["panes"], p["needs"]), text_of(&p["branch"]), join(&p["groups"])].join("\t")).collect::<Vec<_>>().join("\n")
}

fn groups_text(r: &Value) -> String {
    lines(&r["groups"]["groups"], |g| vec![text_of(&g["name"]), format!("roots: {}", g["roots"]), format!("folders: {}", g["folders"])])
}

fn group_command(name: &str, root: &[String], folder: &[String], remove: bool, as_json: bool) -> anyhow::Result<()> {
    let mut groups: crate::projects::Groups = serde_json::from_value(ask(json!({"t": "projects"}))?["groups"].take())?;
    crate::projects::edit_group(&mut groups, name, root.iter().map(|d| absolute(d)).collect(), folder.iter().map(|d| absolute(d)).collect(), remove)?;
    quiet(ask(json!({"t": "projectssave", "groups": groups}))?, as_json);
    Ok(())
}

fn workspaces_text(r: &Value) -> String {
    let l = &r["layout"];
    lines(&l["workspaces"], |w| vec![text_of(&w["id"]), text_of(&w["name"]), text_of(&w["path"]), if w["id"] == l["workspace"] { "the user's".into() } else { String::new() }])
}

fn worktrees_text(r: &Value) -> String {
    lines(&r["worktrees"], |w| vec![text_of(&w["path"]), text_of(&w["branch"]), text_of(&w["repo"]), format!("{} commits, {} uncommitted", w["commits"], w["changed"])])
}

fn archived_text(r: &Value) -> String {
    lines(&r["archived"], |a| vec![a["at"].to_string(), text_of(&a["branch"]), text_of(&a["repo"]), text_of(&a["pr"]), text_of(&a["workspace_name"]), text_of(&a["title"])])
}

fn sessions_text(r: &Value, folder: Option<&str>) -> String {
    let here = |c: &Value| folder.is_none_or(|f| crate::sessions::same_dir(std::path::Path::new(&text_of(&c["cwd"])), std::path::Path::new(&absolute(f))));
    let rows = r["sessions"].as_array().into_iter().flatten().filter(|c| here(c));
    rows.map(|c| [text_of(&c["agent"]), text_of(&c["account"]), text_of(&c["id"]), c["updated"].to_string(), text_of(&c["cwd"]), text_of(&c["title"])].join("\t")).collect::<Vec<_>>().join("\n")
}

/// Runs one `kaptn flow` command; the exit code.
pub fn flow(args: &[String]) -> i32 {
    let f = match FlowCli::try_parse_from(std::iter::once("kaptn flow".to_string()).chain(args.iter().cloned())) {
        Ok(f) => f,
        Err(e) => {
            let _ = e.print();
            return if e.use_stderr() { 1 } else { 0 };
        }
    };
    match flow_command(f.cmd, f.json) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("kaptn flow: {e}");
            1
        }
    }
}

fn here() -> String {
    std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default()
}

fn flow_command(cmd: FlowCmd, as_json: bool) -> anyhow::Result<i32> {
    let out = |reply: &Value| println!("{}", if as_json { reply.to_string() } else { run_text(reply) });
    match cmd {
        FlowCmd::Check { file } => {
            // Checked here, with the same rules the daemon runs it by.
            crate::runner::parse_file(&std::fs::read_to_string(&file)?, &std::env::current_dir()?)?;
            println!("ok");
        }
        FlowCmd::Run { flow, input, file, set, cwd } => {
            let set: serde_json::Map<String, Value> = set
                .iter()
                .map(|kv| kv.split_once('=').map(|(k, v)| (k.to_string(), Value::from(v))).ok_or_else(|| anyhow::anyhow!("--set {kv}: like name=value")))
                .collect::<anyhow::Result<_>>()?;
            // A file given relative to here: the daemon runs elsewhere, so it gets the whole path.
            let flow = std::path::absolute(&flow).ok().filter(|p| p.is_file()).map_or(flow, |p| p.to_string_lossy().into());
            let reply = ask(json!({"t": "flowrun", "flow": flow, "input": input.join(" "), "input_file": file, "cwd": cwd.unwrap_or_else(here), "set": set}))?;
            println!("{}", if as_json { reply.to_string() } else { reply["id"].as_str().unwrap_or_default().to_string() });
        }
        FlowCmd::List => {
            let reply = ask(json!({"t": "flowruns"}))?;
            let rows: Vec<String> = reply["runs"].as_array().into_iter().flatten().map(|r| format!("{}\t{}\t{}", r["id"].as_str().unwrap_or_default(), r["flow"].as_str().unwrap_or_default(), r["cwd"].as_str().unwrap_or_default())).collect();
            println!("{}", if as_json { reply.to_string() } else { rows.join("\n") });
        }
        FlowCmd::Show { run } => out(&ask(json!({"t": "flowshow", "run": run, "cwd": here()}))?),
        FlowCmd::Wait { run, timeout } => {
            let deadline = std::time::Instant::now() + Duration::from_secs(timeout.unwrap_or(2 * 3600));
            loop {
                let reply = ask(json!({"t": "flowshow", "run": run, "cwd": here()}))?;
                let needs = reply["nodes"].as_array().into_iter().flatten().any(|n| n["state"] == "needs") || !reply["paused"].is_null() || !reply["conflict"].is_null();
                if !reply["ended"].is_null() || needs || std::time::Instant::now() >= deadline {
                    out(&reply);
                    return Ok(match (reply["ended"][0].as_bool(), needs) {
                        (Some(true), _) => 0,
                        (Some(false), _) => 1,
                        (None, true) => 2,
                        (None, false) => 3,
                    });
                }
                std::thread::sleep(Duration::from_secs(2));
            }
        }
        FlowCmd::Approve { run, node, note } => quiet(ask(json!({"t": "flowdecide", "run": run, "node": node, "approve": true, "note": note}))?, as_json),
        FlowCmd::Reject { run, node, note } => quiet(ask(json!({"t": "flowdecide", "run": run, "node": node, "approve": false, "note": note}))?, as_json),
        FlowCmd::Stop { run } => quiet(ask(json!({"t": "flowstop", "run": run}))?, as_json),
        FlowCmd::Merge { run, leave } => quiet(ask(json!({"t": "flowmerge", "run": run, "merged": !leave}))?, as_json),
        FlowCmd::Budget { run, tokens, node } => quiet(ask(json!({"t": "flowbudget", "run": run, "node": node, "tokens": tokens}))?, as_json),
    }
    Ok(0)
}

/// A run as text: how it ended (or "going"), then a line per node.
fn run_text(r: &Value) -> String {
    let head = match r["ended"].as_array() {
        Some(e) => format!("{} {}: {}", r["id"].as_str().unwrap_or_default(), if e[0] == true { "done" } else { "failed" }, e[1].as_str().unwrap_or_default()),
        None => match r["paused"].as_str() {
            Some(why) => format!("{} paused: {why} (the user raises its budget or stops it, in Flows or with kaptn flow budget {} <tokens>)", r["id"].as_str().unwrap_or_default(), r["id"].as_str().unwrap_or_default()),
            None => format!("{} going", r["id"].as_str().unwrap_or_default()),
        },
    };
    let c = &r["conflict"];
    let head = match c["node"].as_str() {
        Some(node) => format!(
            "{head}\nconflict: {node}'s work and the folder changed the same lines in {}. Resolve them in {}, then: kaptn flow merge {} (or --leave)",
            c["files"].as_array().into_iter().flatten().filter_map(|f| f.as_str()).collect::<Vec<_>>().join(", "),
            c["folder"].as_str().unwrap_or_default(),
            r["id"].as_str().unwrap_or_default()
        ),
        None => head,
    };
    let used = crate::runner::tokens(r["spent"].as_u64().unwrap_or(0));
    let head = match r["budget"].as_u64() {
        Some(b) => format!("{head}\ntokens: {used} of {}", crate::runner::tokens(b)),
        None => format!("{head}\ntokens: {used}"),
    };
    let s = |v: &Value| v.as_str().unwrap_or("-").to_string();
    let rows = r["nodes"].as_array().into_iter().flatten().map(|n| {
        let pane = n["pane"].as_u64().map_or("-".into(), |p| format!("pane {p}"));
        format!("{}\t{}\tround {}\t{}\t{}\t{}", s(&n["id"]), s(&n["state"]), n["round"], s(&n["verdict"]), pane, s(&n["why"]))
    });
    std::iter::once(head).chain(rows).collect::<Vec<_>>().join("\n")
}

/// `kaptn notify <state> [--hook | <codex's JSON>]`: an agent's hook or notification reports its
/// pane's state (the pane: KAPTN_PANE_ID), the conversation it's in, and when it needs the user, what
/// for. Claude's hooks give `session_id` (and a `message`, or the `tool_name` asked about) on stdin
/// (`--hook`); Codex appends a JSON argument with `thread-id`. Never fails loudly: a hook that errors
/// shows up inside the agent's UI.
pub fn notify(args: &[String]) -> anyhow::Result<()> {
    let mut state = args.first().cloned().unwrap_or_default();
    let input = if args.iter().any(|a| a == "--hook") {
        let mut s = String::new();
        let _ = std::io::stdin().read_to_string(&mut s);
        s
    } else {
        args.get(1).cloned().unwrap_or_default()
    };
    let v: Value = serde_json::from_str(&input).unwrap_or_default();
    let first = v["input-messages"][0].as_str().unwrap_or_default();
    if crate::agents::agents().iter().flat_map(|a| a.background_turns.iter()).any(|b| first.starts_with(b.as_str())) {
        return Ok(()); // the agent's own side work (naming the conversation), not the turn it was given
    }
    let session = ["session_id", "thread-id", "thread_id"].iter().find_map(|k| v[k].as_str());
    // Claude's question to the user is a tool: it needs the user from the moment it's asked (its
    // PreToolUse), and its PermissionRequest is the same question.
    let question = v["tool_name"] == "AskUserQuestion" && (state == "needs" || v["hook_event_name"] == "PreToolUse");
    if question {
        state = "needs".into();
    }
    let reason = reason(&v);
    let Some(pane) = std::env::var("KAPTN_PANE_ID").ok().and_then(|p| p.parse::<u32>().ok()) else { return Ok(()) };
    // One connection, no liveness probe first, and a short wait: hooks run on every tool call and
    // block Claude meanwhile.
    let req = json!({"t": "notify", "pane": pane, "state": state, "session": session, "reason": reason, "question": question});
    let _ = ask_within(req, Duration::from_secs(3));
    Ok(())
}

/// What a hook's agent asks the user: its question, else what it says, else the tool it asks to use
/// (not the command: that would be on a phone's lock screen).
fn reason(v: &Value) -> Option<String> {
    let said = v["tool_input"]["questions"][0]["question"].as_str().or_else(|| v["message"].as_str());
    said.map(String::from).or_else(|| v["tool_name"].as_str().map(|t| format!("permission to use {t}")))
}

/// `kaptn plan "<step>" …`: the Captain's plan, shown to the user to allow before its agents start.
/// Exit 0: allowed; 1: not (what they want instead, if they said, is printed).
pub fn plan(steps: &[String]) -> i32 {
    let steps: Vec<&str> = steps.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    if steps.is_empty() {
        eprintln!("usage: kaptn plan \"<step>\" [\"<step>\" ...]");
        return 1;
    }
    match ask(json!({"t": "plan", "steps": steps})) {
        Ok(_) => (println!("allowed"), 0).1,
        Err(e) => (eprintln!("kaptn plan: {e}"), 1).1,
    }
}

/// `kaptn alert "<text>" [--pane <id>]`: a line on Home's alerts, and a desktop notification.
#[derive(Parser)]
#[command(name = "kaptn alert", disable_version_flag = true)]
struct AlertCli {
    #[arg(required = true, num_args = 1..)]
    text: Vec<String>,
    /// The pane it's about.
    #[arg(long)]
    pane: Option<u32>,
}

pub fn alert(args: &[String]) -> i32 {
    let a = match AlertCli::try_parse_from(std::iter::once("kaptn alert".to_string()).chain(args.iter().cloned())) {
        Ok(a) => a,
        Err(e) => return (e.print().ok(), i32::from(e.use_stderr())).1,
    };
    match ask(json!({"t": "alert", "text": a.text.join(" "), "pane": a.pane})) {
        Ok(_) => 0,
        Err(e) => (eprintln!("kaptn alert: {e}"), 1).1,
    }
}

/// `kaptn note …`: a notepad the user also sees: this pane's workspace's (the Captain: its own), or
/// the one named.
#[derive(Parser)]
#[command(name = "kaptn note", disable_version_flag = true)]
struct NoteCli {
    /// Home's notepad.
    #[arg(long, global = true, conflicts_with = "workspace")]
    home: bool,
    /// A workspace's notepad, by its name or folder.
    #[arg(long, global = true)]
    workspace: Option<String>,
    /// None: prints it.
    #[command(subcommand)]
    cmd: Option<NoteCmd>,
}

#[derive(Subcommand)]
enum NoteCmd {
    /// Replaces what it says (no text: what comes on stdin).
    Set {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        text: Vec<String>,
    },
    /// Adds a line at its end.
    Add {
        #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
        text: Vec<String>,
    },
}

pub fn note(args: &[String]) -> i32 {
    let n = match NoteCli::try_parse_from(std::iter::once("kaptn note".to_string()).chain(args.iter().cloned())) {
        Ok(n) => n,
        Err(e) => return (e.print().ok(), i32::from(e.use_stderr())).1,
    };
    let which = if n.home { Some("home".to_string()) } else { n.workspace };
    let pane = std::env::var("KAPTN_PANE_ID").ok().and_then(|s| s.parse::<u32>().ok());
    let (text, add) = match n.cmd {
        None => (None, false),
        Some(NoteCmd::Set { text }) if text.is_empty() => match std::io::read_to_string(std::io::stdin()) {
            Ok(text) => (Some(text), false),
            Err(e) => return (eprintln!("kaptn note: {e}"), 1).1,
        },
        Some(NoteCmd::Set { text }) => (Some(text.join(" ")), false),
        Some(NoteCmd::Add { text }) => (Some(text.join(" ")), true),
    };
    // An empty `set` (stdin with nothing on it, an empty variable) would wipe the user's notes.
    if text.as_deref().is_some_and(|t| t.trim().is_empty()) {
        return (eprintln!("kaptn note: nothing to write"), 1).1;
    }
    let req = match text {
        None => json!({"t": "note", "note": which, "pane": pane}),
        Some(text) => json!({"t": "noteset", "note": which, "pane": pane, "text": text, "add": add}),
    };
    match ask(req) {
        Ok(r) => (println!("{}", r["text"].as_str().unwrap_or_default()), 0).1,
        Err(e) => (eprintln!("kaptn note: {e}"), 1).1,
    }
}

/// `kaptn watch …`: standing instructions the Captain runs on a schedule (watches.rs).
#[derive(Parser)]
#[command(name = "kaptn watch", disable_version_flag = true)]
struct WatchCli {
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    cmd: WatchCmd,
}

#[derive(Subcommand)]
enum WatchCmd {
    /// A new watch: what to do, every so often (--every 30m, 10m at least) or each day (--at 09:00).
    Add {
        #[arg(required = true, num_args = 1..)]
        text: Vec<String>,
        #[arg(long, value_parser = every, conflicts_with = "at", required_unless_present = "at")]
        every: Option<u32>,
        #[arg(long, value_parser = crate::watches::minute_of)]
        at: Option<u32>,
    },
    /// Every watch: id, schedule, paused, what it does.
    List,
    Pause { id: u64 },
    Resume { id: u64 },
    Remove { id: u64 },
}

pub fn watch(args: &[String]) -> i32 {
    let w = match WatchCli::try_parse_from(std::iter::once("kaptn watch".to_string()).chain(args.iter().cloned())) {
        Ok(w) => w,
        Err(e) => return (e.print().ok(), i32::from(e.use_stderr())).1,
    };
    let req = match w.cmd {
        WatchCmd::Add { text, every, at } => json!({"t": "watchadd", "text": text.join(" "), "every": every, "at": at}),
        WatchCmd::List => json!({"t": "watches"}),
        WatchCmd::Pause { id } => json!({"t": "watchset", "id": id, "paused": true}),
        WatchCmd::Resume { id } => json!({"t": "watchset", "id": id, "paused": false}),
        WatchCmd::Remove { id } => json!({"t": "watchset", "id": id, "remove": true}),
    };
    match ask(req) {
        Ok(r) if w.json => (println!("{r}"), 0).1,
        Ok(r) => (println!("{}", watches_text(&r)), 0).1,
        Err(e) => (eprintln!("kaptn watch: {e}"), 1).1,
    }
}

/// `--every 30m`: in minutes, `MIN_EVERY` at least.
fn every(s: &str) -> Result<u32, String> {
    let m = seconds(s)?.div_ceil(60) as u32;
    if m >= crate::watches::MIN_EVERY { Ok(m) } else { Err(format!("{s}: every {} minutes at least, like 30m or 2h", crate::watches::MIN_EVERY)) }
}

fn watches_text(r: &Value) -> String {
    let row = |w: crate::watches::Watch| [w.id.to_string(), crate::watches::when(w.every, w.at), if w.paused { "paused".into() } else { String::new() }, w.text].join("\t");
    match serde_json::from_value::<Vec<crate::watches::Watch>>(r["watches"].clone()) {
        Ok(ws) => ws.into_iter().map(row).collect::<Vec<_>>().join("\n"),
        Err(_) => "ok".into(),
    }
}

/// `kaptn restart`: ends the daemon so the next window or command starts this build's. Its panes stay
/// saved and come back, agents in their conversations. A daemon from before this command (it doesn't
/// know the request) is ended by its pid, as a crash would end it.
pub fn restart() -> anyhow::Result<()> {
    let Some(info) = crate::lifecycle::running() else { return Ok(()) };
    if let Err(e) = ask(json!({"t": "restart"})) {
        anyhow::ensure!(e.to_string().contains("unknown variant"), e);
        end(info.pid)?;
    }
    for _ in 0..50 {
        if crate::lifecycle::running().is_none() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    anyhow::bail!("kaptn's daemon (pid {}) didn't end", info.pid)
}

fn end(pid: u32) -> anyhow::Result<()> {
    let pid = pid.to_string();
    #[cfg(windows)]
    let status = std::process::Command::new("taskkill").args(["/PID", &pid, "/F"]).stdout(std::process::Stdio::null()).status()?;
    #[cfg(unix)]
    let status = std::process::Command::new("kill").arg(&pid).status()?;
    anyhow::ensure!(status.success(), "couldn't end kaptn's daemon (pid {pid})");
    Ok(())
}

/// "90s", "20m", "1h", or plain seconds.
fn seconds(t: &str) -> Result<u64, String> {
    let bad = || format!("{t:?}: like 90s, 20m or 1h");
    let (n, unit) = t.find(|c: char| !c.is_ascii_digit()).map_or((t, ""), |i| t.split_at(i));
    let n: u64 = n.parse().map_err(|_| bad())?;
    Ok(n * match unit {
        "" | "s" => 1,
        "m" => 60,
        "h" => 3600,
        _ => return Err(bad()),
    })
}

/// How long to wait for most replies (a spawn, a usage scan): a daemon that's hung doesn't hang us.
const PATIENCE: Duration = Duration::from_secs(60);

/// One request to the daemon; its reply, or its error as an Err.
fn ask(req: Value) -> anyhow::Result<Value> {
    // The Captain's requests may wait for the user to allow them (captain.rs).
    ask_within(req, if std::env::var_os("KAPTN_CAPTAIN").is_some() { Duration::from_secs(30 * 60) } else { PATIENCE })
}

/// One request, waiting at most `patience` for the reply.
fn ask_within(req: Value, patience: Duration) -> anyhow::Result<Value> {
    let info: DaemonInfo = read_json(&info_path()).ok_or_else(|| anyhow::anyhow!("kaptn isn't running (no daemon.json)"))?;
    let body = req.to_string();
    // Inside a pane, signed as that pane (which panes a helper may drive depends on it), when it's
    // the daemon that made the pane: one a test in the pane started has its own token.
    let ours = std::env::var_os("KAPTN_PANE_DAEMON").is_some_and(|d| std::path::Path::new(&d) == crate::state_dir());
    let pane = std::env::var("KAPTN_PANE_TOKEN").ok().filter(|_| ours);
    let auth = pane.map_or_else(|| format!("token={}", info.token), |t| format!("pane_token={t}"));
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], info.port));
    let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)).map_err(|e| anyhow::anyhow!("kaptn isn't running: {e}"))?;
    s.set_read_timeout(Some(patience))?;
    s.set_write_timeout(Some(Duration::from_secs(5)))?;
    write!(s, "POST /cli?{auth} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())?;
    let mut raw = String::new();
    s.read_to_string(&mut raw).map_err(|e| anyhow::anyhow!("no reply from kaptn within {}s: {e}", patience.as_secs()))?;
    let (head, reply) = raw.split_once("\r\n\r\n").ok_or_else(|| anyhow::anyhow!("no reply from kaptn"))?;
    anyhow::ensure!(head.starts_with("HTTP/1.1 200"), "kaptn refused the request: {}", head.lines().next().unwrap_or_default());
    let reply: Value = serde_json::from_str(reply)?;
    match reply["t"].as_str() {
        Some("error") => anyhow::bail!("{}", reply["error"].as_str().unwrap_or("error")),
        _ => Ok(reply),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hooks_reason() {
        let question = json!({"tool_name": "AskUserQuestion", "message": "x", "tool_input": {"questions": [{"question": "Which database?"}]}});
        assert_eq!(reason(&question).as_deref(), Some("Which database?"), "the question first");
        assert_eq!(reason(&json!({"message": "Claude needs your permission"})).as_deref(), Some("Claude needs your permission"));
        let bash = json!({"tool_name": "Bash", "tool_input": {"command": "curl -H 'Authorization: x'"}});
        assert_eq!(reason(&bash).as_deref(), Some("permission to use Bash"), "not the command");
        assert_eq!(reason(&json!({})), None);
    }

    fn parse(args: &[&str]) -> Result<Pane, clap::Error> {
        Pane::try_parse_from(std::iter::once("kaptn pane").chain(args.iter().copied()))
    }

    #[test]
    fn commands_and_durations() {
        let Cmd::Send { id, text, no_enter } = parse(&["send", "4", "hello", "there", "--no-enter"]).unwrap().cmd else { panic!() };
        assert_eq!((id, text.join(" "), no_enter), (4, "hello there".into(), true));
        let p = parse(&["wait", "3", "5", "--any", "--timeout", "20m", "--json"]).unwrap();
        assert!(matches!(p.cmd, Cmd::Wait { ref ids, timeout: Some(1200), any: true, .. } if *ids == [3, 5]) && p.json);
        assert!(parse(&["spawn", "--prompt"]).is_err(), "a flag without its value is an error, not an empty value");
        assert!(parse(&["wait", "3", "--timeout", "2d"]).is_err());
        assert_eq!((seconds("90s"), seconds("1h"), seconds("45")), (Ok(90), Ok(3600), Ok(45)));
        assert_eq!([code("done"), code("needs"), code("timeout"), code("exited")], [0, 2, 3, 4]);
        assert_eq!((every("30m"), every("2h"), every("10m")), (Ok(30), Ok(120), Ok(10)));
        assert!(every("5m").is_err() && every("30").is_err(), "10 minutes at least (a bare 30 is seconds)");
    }
}
