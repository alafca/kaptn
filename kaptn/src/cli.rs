//! `kaptn pane …`: drives the panes of the running kaptn from a terminal, or from an agent inside a
//! pane (the kaptn skill, skill/SKILL.md). Each command is one request to the daemon's `/cli` (the
//! same requests a window sends), and prints plain text an agent can read. `kaptn notify` (agents'
//! hooks) sends its request the same way.
use crate::files::read_json;
use crate::lifecycle::info_path;
use crate::DaemonInfo;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::time::Duration;

const HELP: &str = "kaptn pane: other agents and shells in kaptn panes

  kaptn pane list                          every pane: id, state, agent, title, folder
  kaptn pane spawn [--agent <claude|codex|opencode>] [--account <name>] [--cwd <folder>]
                   [--prompt <task>] [--fresh]
                                           a new pane (a shell without --agent); prints its id.
                                           --prompt: the agent's task (handed over in
                                           .kaptn/in/<id>.md); its answer goes to .kaptn/out/<id>.md
  kaptn pane send <id> <text…> [--no-enter]
                                           types text into the pane, then Enter
  kaptn pane read <id> [--lines <n>]       the pane's screen as text (default: last 200 lines)
  kaptn pane wait <id> [--timeout <20m>] [--text <text>]
                                           until its agent finished (exit 0), needs you (2), the
                                           time's up (3), or the pane closed (4); --text: until that
                                           text shows after what was last sent
  kaptn pane result <id>                   the answer it wrote to .kaptn/out/<id>.md
  kaptn pane close <id>                    ends the pane's program
";

/// Runs one `kaptn pane` command; the process exit code. 1: error; `wait`: 2 the pane needs you,
/// 3 timeout, 4 the pane closed.
pub fn run(args: &[String]) -> i32 {
    match command(args) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("kaptn pane: {e}");
            1
        }
    }
}

fn command(args: &[String]) -> anyhow::Result<i32> {
    let (cmd, pos, flags) = parse(args);
    let id = || pos.first().and_then(|s| s.parse::<u32>().ok()).ok_or_else(|| anyhow::anyhow!("{cmd}: which pane? (an id from `kaptn pane list`)"));
    let flag = |k: &str| flags.get(k).cloned();
    match cmd.as_str() {
        "list" => list(),
        "spawn" => spawn(&flags),
        "send" => {
            let text = pos.get(1..).filter(|t| !t.is_empty()).ok_or_else(|| anyhow::anyhow!("send: what text?"))?.join(" ");
            ask(json!({"t": "send", "id": id()?, "text": text, "enter": !flags.contains_key("no-enter")})).map(|_| 0)
        }
        "read" => print(ask(json!({"t": "read", "id": id()?, "lines": flag("lines").and_then(|n| n.parse::<usize>().ok())}))?, "text"),
        "wait" => wait(id()?, &flags),
        "result" => print(ask(json!({"t": "result", "id": id()?}))?, "text"),
        "close" => ask(json!({"t": "kill", "id": id()?})).map(|_| 0),
        "help" | "--help" | "-h" | "" => {
            print!("{HELP}");
            Ok(0)
        }
        other => anyhow::bail!("unknown command `{other}`; see `kaptn pane help`"),
    }
}

/// `[command, positionals…, --flag value | --switch]`.
fn parse(args: &[String]) -> (String, Vec<String>, HashMap<String, String>) {
    const SWITCHES: [&str; 2] = ["no-enter", "fresh"];
    let mut pos = vec![];
    let mut flags = HashMap::new();
    let mut it = args.iter().skip(1);
    while let Some(a) = it.next() {
        match a.strip_prefix("--") {
            Some(k) if SWITCHES.contains(&k) => drop(flags.insert(k.to_string(), String::new())),
            Some(k) => drop(flags.insert(k.to_string(), it.next().cloned().unwrap_or_default())),
            None => pos.push(a.clone()),
        }
    }
    (args.first().cloned().unwrap_or_default(), pos, flags)
}

fn list() -> anyhow::Result<i32> {
    let reply = ask(json!({"t": "list"}))?;
    for p in reply["panes"].as_array().into_iter().flatten().filter(|p| p["login"] != true) {
        let agent = p["agent"].as_str().unwrap_or("shell");
        println!("{}\t{}\t{}\t{}\t{}", p["id"], p["state"].as_str().unwrap_or(""), agent, p["title"].as_str().unwrap_or(""), p["cwd"].as_str().unwrap_or(""));
    }
    Ok(0)
}

fn spawn(flags: &HashMap<String, String>) -> anyhow::Result<i32> {
    let here = std::env::current_dir().ok().map(|d| d.to_string_lossy().into_owned());
    let near = std::env::var("KAPTN_PANE_ID").ok().and_then(|s| s.parse::<u32>().ok());
    let reply = ask(json!({
        "t": "spawn",
        "agent": flags.get("agent"),
        "account": flags.get("account"),
        "cwd": flags.get("cwd").cloned().or(here),
        "prompt": flags.get("prompt"),
        "near": near,
        "fresh": flags.contains_key("fresh"),
    }))?;
    println!("{}", reply["id"]);
    Ok(0)
}

fn wait(id: u32, flags: &HashMap<String, String>) -> anyhow::Result<i32> {
    let timeout = match flags.get("timeout") {
        Some(t) => Some(seconds(t).ok_or_else(|| anyhow::anyhow!("--timeout: like 90s, 20m or 1h"))?),
        None => None,
    };
    // The daemon answers when the wait ends; give it that long, and a margin.
    let patience = Duration::from_secs(timeout.unwrap_or(20 * 60) + 30);
    let reply = ask_within(json!({"t": "wait", "id": id, "text": flags.get("text"), "timeout": timeout}), patience)?;
    let state = reply["state"].as_str().unwrap_or_default();
    println!("{state}");
    Ok(match state {
        "needs" => 2,
        "timeout" => 3,
        "exited" => 4,
        _ => 0,
    })
}

/// `kaptn notify <state> [--hook | <codex's JSON>]`: an agent's hook or notification reports its
/// pane's state (the pane: KAPTN_PANE_ID), and the conversation it's in: Claude's hooks give
/// `session_id` on stdin (`--hook`), Codex appends a JSON argument with `thread-id`. Never fails
/// loudly: a hook that errors shows up inside the agent's UI.
pub fn notify(args: &[String]) -> anyhow::Result<()> {
    let state = args.first().cloned().unwrap_or_default();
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
    let Some(pane) = std::env::var("KAPTN_PANE_ID").ok().and_then(|p| p.parse::<u32>().ok()) else { return Ok(()) };
    // One connection, no liveness probe first, and a short wait: hooks run on every tool call and
    // block Claude meanwhile.
    let _ = ask_within(json!({"t": "notify", "pane": pane, "state": state, "session": session}), Duration::from_secs(3));
    Ok(())
}

/// "90s", "20m", "1h", or plain seconds.
fn seconds(t: &str) -> Option<u64> {
    let (n, unit) = t.find(|c: char| !c.is_ascii_digit()).map_or((t, ""), |i| t.split_at(i));
    let n: u64 = n.parse().ok()?;
    Some(n * match unit {
        "" | "s" => 1,
        "m" => 60,
        "h" => 3600,
        _ => return None,
    })
}

fn print(reply: Value, field: &str) -> anyhow::Result<i32> {
    println!("{}", reply[field].as_str().unwrap_or_default().trim_end());
    Ok(0)
}

/// How long to wait for most replies (a spawn, a usage scan): a daemon that's hung doesn't hang us.
const PATIENCE: Duration = Duration::from_secs(60);

/// One request to the daemon; its reply, or its error as an Err.
fn ask(req: Value) -> anyhow::Result<Value> {
    ask_within(req, PATIENCE)
}

/// One request, waiting at most `patience` for the reply.
fn ask_within(req: Value, patience: Duration) -> anyhow::Result<Value> {
    let info: DaemonInfo = read_json(&info_path()).ok_or_else(|| anyhow::anyhow!("kaptn isn't running (no daemon.json)"))?;
    let body = req.to_string();
    // Inside a pane, signed as that pane (which panes a helper may drive depends on it).
    let auth = std::env::var("KAPTN_PANE_TOKEN").map_or_else(|_| format!("token={}", info.token), |t| format!("pane_token={t}"));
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
    fn args_and_durations() {
        let a: Vec<String> = ["send", "4", "hello there", "--no-enter"].map(String::from).to_vec();
        let (cmd, pos, flags) = parse(&a);
        assert_eq!((cmd.as_str(), pos, flags.contains_key("no-enter")), ("send", vec!["4".into(), "hello there".into()], true));
        let (_, _, f) = parse(&["spawn", "--agent", "codex", "--prompt", "review it"].map(String::from));
        assert_eq!((f["agent"].as_str(), f["prompt"].as_str()), ("codex", "review it"));
        assert_eq!((seconds("90s"), seconds("20m"), seconds("1h"), seconds("45"), seconds("2d")), (Some(90), Some(1200), Some(3600), Some(45), None));
    }
}
