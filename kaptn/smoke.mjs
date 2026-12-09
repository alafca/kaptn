// Daemon smoke test: spawn a shell, type, disconnect, reconnect, check the snapshot.
// usage: cargo build && node kaptn/smoke.mjs   (or `node check.mjs`, which runs it isolated)
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

const repo = fileURLToPath(new URL("..", import.meta.url));
const exe = resolve(repo, process.env.CARGO_TARGET_DIR ?? "target", "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
// An isolated daemon gets the fake agent (kaptn/fake-agent.mjs) among its agents.
if (process.env.KAPTN_STATE_DIR) {
  const script = resolve(repo, "kaptn", "fake-agent.mjs").replace(/\\/g, "/");
  mkdirSync(join(process.env.KAPTN_STATE_DIR, "agents"), { recursive: true });
  writeFileSync(join(process.env.KAPTN_STATE_DIR, "agents", "fake.toml"), readFileSync(resolve(repo, "kaptn", "fake-agent.toml"), "utf8").replaceAll("{script}", script).replaceAll("{home}", join(process.env.KAPTN_STATE_DIR, "fake-home").replace(/\\/g, "/")));
}
const info = JSON.parse(execFileSync(exe, ["ensure"]).toString());

function connect({ port, token } = info) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  ws.binaryType = "arraybuffer";
  const msgs = [];
  let text = "";
  ws.onmessage = (e) => {
    if (typeof e.data === "string") msgs.push(JSON.parse(e.data));
    else text += new TextDecoder().decode(new Uint8Array(e.data).subarray(4));
  };
  const until = async (f, ms = 15000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 50))) {
      const v = f();
      if (v) return v;
    }
    throw new Error(`timeout; got text:\n${text}\nmsgs: ${JSON.stringify(msgs)}`);
  };
  const send = (m) => ws.send(JSON.stringify(m));
  return new Promise((res) => (ws.onopen = () => res({ ws, send, until, msgs, text: () => text })));
}

const a = await connect();
a.send({ t: "layout", rid: 1 });
const first = await a.until(() => a.msgs.find((m) => m.rid === 1));
assert(first.layout.workspaces.length >= 1, "the daemon always has a layout");
a.send({ t: "spawn", cols: 100, rows: 30 });
const { id } = await a.until(() => a.msgs.find((m) => m.t === "spawned"));
a.send({ t: "attach", id, cols: 100, rows: 30 });
await a.until(() => a.text().length > 0);
await a.until(() => /[>$#%]/.test(a.text()), 30000); // the shell's prompt (a busy machine starts it slowly)
const marker = `kaptn-${Date.now()}`;
a.send({ t: "input", id, data: `echo ${marker}-ok\r` });
await a.until(() => a.text().includes(`${marker}-ok`));
const layout = { workspaces: [{ id: "w", name: "smoke", path: "", tab: "t", tabs: [{ id: "t", root: { pane: id }, focus: id }] }], workspace: "w", names: { [id]: marker } };
a.send({ t: "setlayout", layout, rev: first.rev, rid: 2 });
assert.equal((await a.until(() => a.msgs.find((m) => m.rid === 2))).t, "laid", "an edit on the latest revision is taken");
a.send({ t: "setlayout", layout: first.layout, rev: first.rev, rid: 3 });
const stale = await a.until(() => a.msgs.find((m) => m.rid === 3));
assert.deepEqual([stale.t, stale.layout], ["layout", layout], "one on an old revision gets the latest back instead");
await new Promise((r) => setTimeout(r, 200));
a.ws.close();

const b = await connect();
b.send({ t: "layout", rid: 7 });
const got = await b.until(() => b.msgs.find((m) => m.t === "layout"));
assert.equal(got.rid, 7);
assert.deepEqual(got.layout, layout, "layout survived the disconnect");
b.send({ t: "list" });
const { panes } = await b.until(() => b.msgs.find((m) => m.t === "panes"));
assert(panes.some((p) => p.id === id), "pane survived the disconnect");
b.send({ t: "attach", id, cols: 100, rows: 30 });
await b.until(() => b.text().includes(`${marker}-ok`));
// `kaptn` is on the pane's PATH and reports state for the pane it runs in.
// As Claude's permission hook does: the state on the command line, what for on stdin.
const hook = `'{"message":"permission to use Bash"}' | kaptn notify needs --hook`;
b.send({ t: "input", id, data: (process.platform === "win32" ? hook : `echo ${hook}`) + "\r" });
await b.until(() => b.msgs.find((m) => m.t === "state" && m.id === id && m.state === "needs"));
b.send({ t: "list", rid: 61 });
const asking = (await b.until(() => b.msgs.find((m) => m.rid === 61))).panes.find((p) => p.id === id).asking;
assert.equal(asking, "permission to use Bash", "a pane that needs you says what for");
// Claude's question to you (a tool, before it runs): it needs you from then, and says what it asks.
const question = `'{"hook_event_name":"PreToolUse","tool_name":"AskUserQuestion","tool_input":{"questions":[{"question":"Which database?"}]}}' | kaptn notify working --hook`;
b.send({ t: "input", id, data: (process.platform === "win32" ? `kaptn notify working; ${question}` : `kaptn notify working; echo ${question}`) + "\r" });
await b.until(() => b.msgs.find((m) => m.t === "state" && m.id === id && m.state === "needs" && m.asking === "Which database?"));
// Enter may answer only one of its questions (it has tabs): it still needs you, until its PostToolUse.
b.send({ t: "input", id, data: "\r" });
await new Promise((r) => setTimeout(r, 300));
b.send({ t: "list", rid: 62 });
assert.equal((await b.until(() => b.msgs.find((m) => m.rid === 62))).panes.find((p) => p.id === id).state, "needs", "Enter in its question isn't the end of it");
const answered = `'{"hook_event_name":"PostToolUse","tool_name":"AskUserQuestion"}' | kaptn notify working --hook`;
const before = b.msgs.length;
b.send({ t: "input", id, data: (process.platform === "win32" ? answered : `echo ${answered}`) + "\r" });
await b.until(() => b.msgs.slice(before).find((m) => m.t === "state" && m.id === id && m.state === "working"));
// Past its question, Enter at a permission prompt goes on with the turn again.
b.send({ t: "input", id, data: (process.platform === "win32" ? hook : `echo ${hook}`) + "\r" });
await b.until(() => b.msgs.slice(before).find((m) => m.t === "state" && m.id === id && m.state === "needs"));
const asked = b.msgs.length;
b.send({ t: "input", id, data: "\r" });
await b.until(() => b.msgs.slice(asked).find((m) => m.t === "state" && m.id === id && m.state === "working"));
// Every request with a `rid` gets exactly one reply: "ok" when there's nothing to report, else an error.
b.send({ t: "seen", id, rid: 21 });
assert.equal((await b.until(() => b.msgs.find((m) => m.rid === 21))).t, "ok");
b.send({ t: "config", account: "nope", rid: 22 });
assert.equal((await b.until(() => b.msgs.find((m) => m.rid === 22))).t, "error");

// A program that isn't there fails with what to do about it, not an OS error.
b.send({ t: "spawn", cmd: ["kaptn-no-such-program"], cols: 80, rows: 24, rid: 25 });
const missing = await b.until(() => b.msgs.find((m) => m.rid === 25));
assert.equal(missing.t, "error");
assert.match(missing.error, /Couldn't start kaptn-no-such-program: it isn't installed, or isn't on PATH\. Install it/);

// Settings: notifications are on by default; a change reaches the window that made it too (as an event).
b.send({ t: "settings", rid: 23 });
assert.equal((await b.until(() => b.msgs.find((m) => m.rid === 23))).settings.notifications, true);
b.send({ t: "setsetting", key: "notifications", value: false, rid: 24 });
await b.until(() => b.msgs.find((m) => m.rid === 24));
assert.equal((await b.until(() => b.msgs.find((m) => m.t === "settings" && !m.rid))).settings.notifications, false);
b.send({ t: "setsetting", key: "font_size", value: 99, rid: 25 });
assert.equal((await b.until(() => b.msgs.find((m) => m.rid === 25))).t, "error", "a font size out of range is refused");
b.send({ t: "kill", id });
await b.until(() => b.msgs.find((m) => m.t === "exit" && m.id === id));

// `kaptn pane …`, the command agents use (the kaptn skill), on a shell pane.
const cli = (...args) => spawnSync(exe, ["pane", ...args], { encoding: "utf8" });
const started = cli("spawn");
assert.equal(started.status, 0, started.stderr);
const sid = +started.stdout.trim();
await b.until(() => b.msgs.find((m) => m.t === "layout" && JSON.stringify(m.layout).includes(`{"pane":${sid}}`)), 5000); // the daemon placed it
const win = process.platform === "win32";
assert.equal(cli("wait", String(sid), "--text", win ? ">" : "$", "--timeout", "30s").status, 0, "the shell's prompt");
// 40+2 is in the command, 42 only in its output.
assert.equal(cli("send", String(sid), win ? "echo (40+2)" : "echo $((40+2))").status, 0);
const waited = cli("wait", String(sid), "--text", "42", "--timeout", "30s");
assert.equal(waited.status, 0, waited.stderr);
// Read again for a moment: Windows' console may repaint the screen meanwhile (a slow shell profile).
let shown = "";
for (let i = 0; i < 50 && !/^42$/m.test(shown); i++) {
  shown = cli("read", String(sid)).stdout;
  if (!/^42$/m.test(shown)) await new Promise((r) => setTimeout(r, 100));
}
assert.match(shown, /^42$/m);
assert.match(cli("list").stdout, new RegExp(`^${sid}\\tidle\\tshell\\t`, "m"));
const noAnswer = cli("result", String(sid));
assert.equal(noAnswer.status, 1);
assert.match(noAnswer.stderr, /no answer yet: .*[\\/]\.kaptn[\\/]out[\\/]\d+\.md doesn't exist/);
assert.equal(cli("wait", String(sid), "--timeout", "1s").status, 3, "a shell never finishes: timeout");
assert.equal(cli("read", "99999").status, 1, "no such pane");
assert.equal(JSON.parse(cli("list", "--json").stdout).t, "panes", "--json prints the reply");
assert.equal(cli("accounts").status, 0);
assert.equal(cli("spawn", "--prompt").status, 1, "a flag without its value is a mistake (exit 1, not 2)");
assert.equal(cli("help").status, 0);
const named = +cli("spawn", "--name", "builds", "--tab").stdout.trim();
await b.until(() => b.msgs.find((m) => m.t === "layout" && m.layout.names?.[named] === "builds" && m.layout.workspaces.some((w) => w.tabs.some((t) => t.root?.pane === named))), 5000);
assert.equal(cli("close", String(named)).status, 0);
assert.equal(cli("close", String(sid)).status, 0);
await b.until(() => b.msgs.find((m) => m.t === "exit" && m.id === sid));
await b.until(() => b.msgs.findLast((m) => m.t === "layout")?.layout && !JSON.stringify(b.msgs.findLast((m) => m.t === "layout").layout).includes(`{"pane":${sid}}`)); // and dropped it

// Panes come back when the daemon stops and starts again (a restart, a reboot): same id, a shell in
// its last folder; a pane closed before stays closed. Only on an isolated daemon: this kills it.
if (process.env.KAPTN_STATE_DIR) {
  // The fake agent does what its task says: answers, takes a follow-up, asks before it starts (the
  // pane needs you meanwhile), and carries on once answered.
  const fake = cli("spawn", "--agent", "fake", "--prompt", "say hi\nfake: answer hi there\nfake[2]: answer second");
  assert.equal(fake.status, 0, fake.stderr);
  const f = fake.stdout.trim();
  assert.equal(cli("wait", f, "--timeout", "60s").status, 0, "the fake finished");
  assert.equal(cli("result", f).stdout.trim(), "hi there");
  cli("send", f, "and again");
  assert.equal(cli("wait", f, "--timeout", "60s").status, 0, "it took the follow-up");
  assert.equal(cli("result", f).stdout.trim(), "second");
  const shy = cli("spawn", "--agent", "fake", "--prompt", "fake: ask may I?\nfake: answer asked first").stdout.trim();
  const asked = cli("wait", shy, "--timeout", "60s");
  assert.equal(asked.status, 2, `it asks: ${asked.stdout}`);
  assert.match(asked.stdout, /needs\tFake asks: may I\?/);
  assert.match(cli("send", shy, "yes").stderr, /asking the user something/, "a command can't answer it (an agent could run one)");
  // Answered by the user typing (Enter, here): a window may, as a phone may.
  b.send({ t: "send", id: +shy, text: "", rid: 63 });
  assert.equal((await b.until(() => b.msgs.find((m) => m.rid === 63))).t, "ok", "the user answers by typing");
  await new Promise((r) => setTimeout(r, 1500)); // kaptn looks at a question's screen every half second
  assert.equal(cli("wait", shy, "--timeout", "60s").status, 0, "it carried on once answered");
  assert.equal(cli("result", shy).stdout.trim(), "asked first");
  // One that asks mid-turn to approve something (as Codex and opencode do) needs you, and isn't
  // done for going quiet; approved, it carries on.
  const asks = cli("spawn", "--agent", "fake", "--prompt", "fake: approve run npm test\nfake: answer approved first").stdout.trim();
  const approving = cli("wait", asks, "--timeout", "60s");
  assert.equal(approving.status, 2, `it waits on an approval: ${approving.stdout}`);
  assert.match(approving.stdout, /needs\tFake would like to: run npm test/);
  b.send({ t: "input", id: +asks, data: "\r" });
  assert.equal(cli("wait", asks, "--timeout", "60s").status, 0, "it carried on once approved");
  assert.equal(cli("result", asks).stdout.trim(), "approved first");
  // What an agent changed (its Changes pane): in a folder it shares, only its own changes (against
  // where it started, not the user's earlier ones); while something works there, the folder is busy.
  let rid = 700;
  const ask = async (m) => {
    const r = ++rid;
    b.send({ ...m, rid: r });
    return b.until(() => b.msgs.find((x) => x.rid === r));
  };
  const shared = mkdtempSync(join(tmpdir(), "kaptn-changes-"));
  const g = (...args) => execFileSync("git", ["-c", "user.email=k@k", "-c", "user.name=k", ...args], { cwd: shared, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  writeFileSync(join(shared, "a.txt"), "one\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  writeFileSync(join(shared, "a.txt"), "one, mine\n"); // the user's, before the agent starts
  const wrote = cli("spawn", "--agent", "fake", "--cwd", shared, "--prompt", "fake: write b.txt hello").stdout.trim();
  assert.equal(cli("wait", wrote, "--timeout", "60s").status, 0);
  const changed = await ask({ t: "changes", of: { pane: +wrote } });
  assert.equal(changed.t, "changes", JSON.stringify(changed));
  assert.ok(changed.text.includes("b/b.txt") && !changed.text.includes("a.txt"), changed.text);
  assert.deepEqual([changed.locked, changed.git], [false, true]);
  // Against a commit picked instead (the folder's last ones, offered): the user's edit counts too.
  const { commits } = await ask({ t: "commits", of: { pane: +wrote } });
  assert.deepEqual(commits.map((c) => c.subject), ["init"], JSON.stringify(commits));
  const since = await ask({ t: "changes", of: { pane: +wrote, since: commits[0].hash } });
  assert.ok(since.text.includes("b/b.txt") && since.text.includes("a.txt") && since.against === `since commit ${commits[0].hash.slice(0, 7)}`, JSON.stringify(since));
  assert.match((await ask({ t: "changes", of: { pane: +wrote, since: "--output=x" } })).error ?? "", /not a commit/);
  // Nothing undone to a commit picked (a file git never had would just go), and one not there is said.
  assert.match((await ask({ t: "undo", of: { pane: +wrote, since: commits[0].hash }, path: "b.txt" })).error ?? "", /where it started/);
  assert.match((await ask({ t: "changes", of: { pane: +wrote, since: "0123456789abcdef0123456789abcdef01234567" } })).against, /isn't in this folder's repository/);
  const stalls = cli("spawn", "--agent", "fake", "--cwd", shared, "--prompt", "fake: stall").stdout.trim();
  for (let i = 0; i < 100 && !(await ask({ t: "changes", of: { pane: +wrote } })).locked; i++) await new Promise((r) => setTimeout(r, 200));
  assert.equal((await ask({ t: "changes", of: { pane: +wrote } })).locked, true, "another agent works in that folder");
  // Its files meanwhile: read, not written (nor undone) while that one works.
  assert.ok((await ask({ t: "files", of: { pane: +wrote } })).files.includes("b.txt"));
  const read = await ask({ t: "fileread", of: { pane: +wrote }, path: "b.txt" });
  assert.equal(read.text?.trim(), "hello", JSON.stringify(read));
  assert.match((await ask({ t: "filewrite", of: { pane: +wrote }, path: "b.txt", text: "mine", was: read.hash })).error ?? "", /working in this folder/);
  assert.match((await ask({ t: "undo", of: { pane: +wrote }, path: "b.txt" })).error ?? "", /working in this folder/);
  cli("close", stalls);
  const plain = mkdtempSync(join(tmpdir(), "kaptn-nogit-"));
  const outside = cli("spawn", "--agent", "fake", "--cwd", plain, "--prompt", "fake: answer ok").stdout.trim();
  assert.equal(cli("wait", outside, "--timeout", "60s").status, 0);
  assert.equal((await ask({ t: "changes", of: { pane: +outside } })).git, false, "not a repository");
  assert.match((await ask({ t: "changes", of: { run: "20990101-0000-zz99", cwd: shared } })).error ?? "", /no run/, "a run that isn't there: said, not the folder's diff");
  // An agent whose update's Restart only closes it (opencode's) starts again in its place.
  const upd = +cli("spawn", "--agent", "fake", "--prompt", "fake: restart").stdout.trim();
  await b.until(() => cli("read", String(upd)).stdout.includes("Restart closes Fake"), 30000);
  b.send({ t: "input", id: upd, data: "\r" });
  const restarted = (await b.until(() => b.msgs.find((m) => m.t === "pane" && m.agent === "fake" && m.id > upd), 30000)).id;
  await b.until(() => b.msgs.findLast((m) => m.t === "layout")?.layout && JSON.stringify(b.msgs.findLast((m) => m.t === "layout").layout).includes(`{"pane":${restarted}}`));
  for (const id of [f, shy, String(restarted)]) assert.equal(cli("close", id).status, 0);
  const keep = +cli("spawn").stdout.trim();
  const gone = +cli("spawn", "--name", "gone").stdout.trim();
  const ended = +cli("spawn").stdout.trim(); // its program ends on its own, as a reboot ends them
  // Several panes in one wait: a line per pane as each ends.
  const both = cli("wait", String(keep), String(ended), "--text", win ? ">" : "$", "--timeout", "30s");
  assert.equal(both.status, 0, both.stderr);
  assert.deepEqual(both.stdout.trim().split(/\r?\n/).map((l) => +l.split("\t")[0]).sort(), [keep, ended].sort());
  if (win) {
    const dir = process.env.SystemRoot;
    cli("send", String(keep), `cd ${dir}`);
    await b.until(() => b.msgs.find((m) => m.t === "cwd" && m.id === keep && m.cwd.toLowerCase() === dir.toLowerCase()));
    // Git Bash says its folder too (its /c/... a Windows path), when it's installed.
    b.send({ t: "shells", rid: 64 });
    const bash = (await b.until(() => b.msgs.find((m) => m.rid === 64))).shells.find((s) => s.name === "Git Bash");
    if (bash) {
      b.send({ t: "spawn", cmd: bash.cmd, cols: 100, rows: 30, rid: 65 });
      const gb = (await b.until(() => b.msgs.find((m) => m.rid === 65))).id;
      await b.until(() => cli("read", String(gb)).stdout.includes("$"), 30000);
      b.send({ t: "input", id: gb, data: "cd /c/Windows\r" });
      await b.until(() => b.msgs.find((m) => m.t === "cwd" && m.id === gb && m.cwd.toLowerCase() === "c:/windows"), 15000);
      b.send({ t: "kill", id: gb });
    }
  }
  // --text waits for what comes after the last send: not the command's own echo, not what was there.
  cli("send", String(keep), win ? "rem only-in-the-command" : ": only-in-the-command");
  assert.equal(cli("wait", String(keep), "--text", "only-in-the-command", "--timeout", "3s").status, 3, "the echoed command isn't its output");
  cli("send", String(keep), win ? "echo ('kaptn-said-' + 2)" : "echo kaptn-said-$((1+1))");
  assert.equal(cli("wait", String(keep), "--text", "kaptn-said-2", "--timeout", "30s").status, 0, "its output is");
  // /cli is for pane verbs: settings, accounts and the layout belong to windows.
  const refused = await fetch(`http://127.0.0.1:${info.port}/cli?token=${info.token}`, { method: "POST", body: JSON.stringify({ t: "settings" }) }).then((r) => r.json());
  assert.equal(refused.t, "error", "settings aren't reachable over /cli");
  // A helper (a pane another pane started) drives only its own panes, never the one that started it.
  cli("send", String(keep), "kaptn pane spawn");
  const child = (await b.until(() => b.msgs.find((m) => m.t === "pane" && m.parent === keep))).id;
  assert.equal(cli("wait", String(child), "--text", win ? ">" : "$", "--timeout", "30s").status, 0);
  cli("send", String(child), `kaptn pane close ${keep}`);
  assert.equal(cli("wait", String(child), "--text", "drives only its own panes", "--timeout", "30s").status, 0, "the helper was refused");
  assert.equal(cli("close", String(child)).status, 0);
  await b.until(() => b.msgs.find((m) => m.t === "exit" && m.id === child));
  assert.equal(cli("close", String(gone)).status, 0);
  await b.until(() => b.msgs.find((m) => m.t === "exit" && m.id === gone));
  if (win) {
    // Windows says the session is ending (as at a reboot): a pane that ends after that stays saved,
    // even past the exit grace.
    const told = execFileSync("powershell", ["-NoProfile", "-File", resolve(repo, "kaptn", "smoke-end-session.ps1"), String(info.pid)]).toString().trim();
    assert.equal(told, "1", "the daemon's window heard the session end");
  }
  cli("send", String(ended), "exit");
  await b.until(() => b.msgs.find((m) => m.t === "exit" && m.id === ended));
  if (win) await new Promise((r) => setTimeout(r, 11000)); // past saved.rs's EXIT_GRACE
  // The layout as saved: what a restart brings back. A pane closed takes the name it was given along.
  const saved = JSON.parse(readFileSync(join(process.env.KAPTN_STATE_DIR, "layout.json"), "utf8"));
  assert(!(String(gone) in (saved.names ?? {})), `a closed pane's name is forgotten: ${JSON.stringify(saved.names)}`);
  // The user's clock is kept for after the restart (daily watches, no window open yet).
  b.send({ t: "offset", offset: 120, rid: 39 });
  await b.until(() => b.msgs.find((m) => m.rid === 39));
  assert.equal(JSON.parse(readFileSync(join(process.env.KAPTN_STATE_DIR, "clock.json"), "utf8")), 120);
  b.ws.close();
  process.kill(info.pid); // as abrupt as a reboot: nothing gets to save on the way out
  await new Promise((r) => setTimeout(r, 1000));
  const again = JSON.parse(execFileSync(exe, ["ensure"]).toString());
  assert.notEqual(again.pid, info.pid, "a new daemon");
  const c = await connect(again);
  c.send({ t: "list", rid: 31 });
  const back = (await c.until(() => c.msgs.find((m) => m.rid === 31))).panes;
  const k = back.find((p) => p.id === keep);
  assert(k, `pane ${keep} came back: ${JSON.stringify(back)}`);
  if (win) assert.equal(k.cwd.toLowerCase(), process.env.SystemRoot.toLowerCase(), "in the folder it had moved to");
  assert(!back.some((p) => p.id === gone), "a closed pane stays closed");
  assert(back.some((p) => p.id === ended), "a pane that ended just before the daemon did comes back");
  // Each pane back in its tab, the tab shown as it was, no tab added (none left empty).
  c.send({ t: "layout", rid: 32 });
  const after = (await c.until(() => c.msgs.find((m) => m.rid === 32))).layout;
  const tabs = (l) => l.workspaces.map((w) => [w.tab, w.tabs.map((t) => [t.id, JSON.stringify(t.root)])]);
  assert.deepEqual(tabs(after), tabs(saved), "the tabs as they were before the restart");
  // The restored shell works: kaptn pane drives it like any other.
  assert.equal(cli("wait", String(keep), "--text", win ? ">" : "$", "--timeout", "30s").status, 0);
  assert.equal(again.stale, false, "a daemon of this build isn't stale");
  // Restarted after an update (`kaptn restart`, what the window's button runs): it ends with its
  // programs, and the next daemon brings the panes back.
  c.ws.close();
  execFileSync(exe, ["restart"]);
  const third = JSON.parse(execFileSync(exe, ["ensure"]).toString());
  assert.notEqual(third.pid, again.pid, "restarted");
  if (win) {
    const left = execFileSync("powershell", ["-NoProfile", "-Command", `@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${again.pid}").Count`]).toString().trim();
    assert.equal(left, "0", "the old daemon's programs ended with it");
  }
  const d = await connect(third);
  d.send({ t: "list", rid: 34 });
  assert((await d.until(() => d.msgs.find((m) => m.rid === 34))).panes.some((p) => p.id === keep), "the pane came back after the restart");
  assert.equal(cli("wait", String(keep), "--text", win ? ">" : "$", "--timeout", "30s").status, 0);
  for (const id of [keep, ended]) {
    assert.equal(cli("close", String(id)).status, 0);
    await d.until(() => d.msgs.find((m) => m.t === "exit" && m.id === id));
  }
  d.ws.close();
} else {
  b.ws.close();
}
console.log("smoke ok");
