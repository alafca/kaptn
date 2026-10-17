// Runs one evaluation: a task from eval/tasks.json, by a single agent or by the review flow, on real
// agents through an isolated kaptn daemon. The task starts from the commit before the real one; the
// real commit's test, which the agents never see, decides whether it passed.
//
//   node eval/run.mjs <task id> <single|flow> [<rep>] [--keep] [--stop]
//
// single: one Claude does the task.
// flow:   kaptn's own `review` flow (flows/review.toml): Claude implements; the task's visible tests
//         run as a check while Codex and a fresh Claude review; the first Claude fixes; again.
//
// The daemon is kaptn's eval instance (`<repo>/../kaptn-eval-state`), kept between runs, with the
// agents' default logins registered as its accounts (so their limits can be read). --stop ends it.
// Writes eval/results/<task>-<mode>-<rep>.json (and the diff). Spends real usage.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const [taskId, mode, rep = "1"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const keep = process.argv.includes("--keep");
const task = JSON.parse(readFileSync(join(repo, "eval", "tasks.json"), "utf8")).find((t) => t.id === taskId);
if (!task || !["single", "flow"].includes(mode)) throw new Error("usage: node eval/run.mjs <task id> <single|flow> [<rep>]");
const win = process.platform === "win32";
const exe = join(repo, "target", "test", "debug", `kaptn${win ? ".exe" : ""}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });

// Inside a kaptn pane, the old code the agents work on would sign its own tests' requests with the
// pane's token (a bug fixed later): they're told to run their tests without it.
const NOTE = "\n\n(You're running inside a kaptn pane. When you run kaptn's own tests here, unset KAPTN_PANE_ID, KAPTN_PANE_TOKEN and KAPTN_PANE_DAEMON for them: their test daemon won't accept this pane's token.)";

// ---- the eval daemon
const state = resolve(repo, "..", "kaptn-eval-state");
mkdirSync(state, { recursive: true });
const env = { ...process.env, KAPTN_STATE_DIR: state };
for (const k of ["KAPTN_PANE_ID", "KAPTN_PANE_TOKEN", "KAPTN_PANE_DAEMON"]) delete env[k];
const kaptn = (cwd, ...a) => spawnSync(exe, a, { encoding: "utf8", env, cwd });
const info = JSON.parse(execFileSync(exe, ["ensure"], { env }).toString());
const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws?token=${info.token}`);
await new Promise((r) => (ws.onopen = r));
let rid = 0;
const ask = (m) =>
  new Promise((done) => {
    const id = ++rid;
    const on = (e) => {
      const r = JSON.parse(e.data);
      if (r.rid === id) ws.removeEventListener("message", on), done(r);
    };
    ws.addEventListener("message", on);
    ws.send(JSON.stringify({ ...m, rid: id }));
  });
const press = (id, data) => ws.send(JSON.stringify({ t: "input", id: +id, data }));
if (process.argv.includes("--stop")) {
  process.kill(info.pid);
  process.exit(0);
}
const accounts = (await ask({ t: "agents" })).accounts;
for (const agent of ["claude", "codex"].filter((a) => !accounts.some((x) => x.agent === a))) await ask({ t: "addaccount", agent, name: "default", existing: true });

/** Waits out any limit of these accounts that's 90% used or more, until it resets. */
async function waitForLimits() {
  for (;;) {
    const usage = await ask({ t: "usage" });
    const now = Date.now() / 1000;
    const full = usage.accounts.flatMap((a) => (a.usage?.limits ?? []).filter((l) => l.used_percent >= 90 && l.resets_at > now).map((l) => ({ ...l, who: a.agent })));
    if (!full.length) return;
    const until = Math.max(...full.map((l) => l.resets_at));
    console.log(`waiting for limits: ${full.map((l) => `${l.who} ${l.label} ${Math.round(l.used_percent)}%`).join(", ")}, until ${new Date(until * 1000).toLocaleTimeString()}`);
    await sleep(Math.min(until - now + 90, 3600) * 1000);
  }
}
await waitForLimits();

// ---- the work folder: a worktree at the task's starting commit, ready to build
const work = join(resolve(repo, ".."), "kaptn-eval", `${task.id}-${mode}-${rep}`);
if (existsSync(work)) {
  spawnSync("git", ["worktree", "remove", "--force", work], { cwd: repo });
  rmSync(work, { recursive: true, force: true });
}
mkdirSync(resolve(work, ".."), { recursive: true });
git(repo, "worktree", "add", "--detach", work, task.base);
execFileSync(win ? "pnpm.cmd" : "pnpm", ["install", "--frozen-lockfile"], { cwd: join(work, "app"), stdio: "ignore", shell: win });

const log = [];
const t0 = Date.now();
const note = (what) => (log.push({ at: Math.round((Date.now() - t0) / 1000), what }), console.log(`${Math.round((Date.now() - t0) / 1000)}s ${what}`));
const counts = { trust: 0, interventions: 0 };

/** A pane that needs the user: its folder-trust question is answered yes (counted apart: a new
 *  folder asks every time); anything else counts as an intervention, answered with Enter. */
async function unblock(id) {
  const screen = kaptn(work, "pane", "read", String(id), "--lines", "25").stdout;
  if (/trust/i.test(screen)) {
    counts.trust++;
    if (/No, exit/.test(screen)) press(id, "\u001b[B"); // Claude's default is "No, exit"
    await sleep(400);
    press(id, "\r");
  } else {
    counts.interventions++;
    note(`intervention in pane ${id}:\n${screen}`);
    press(id, "\r");
  }
  await sleep(3000);
}

let panes = [];
let flowRun = null;
if (mode === "single") {
  const r = kaptn(work, "pane", "spawn", "--agent", "claude", "--cwd", work, "--prompt", task.spec + NOTE, "--fresh");
  if (r.status) throw new Error(`spawn: ${r.stderr}`);
  const id = r.stdout.trim();
  panes.push(id);
  note(`pane ${id}: claude`);
  for (let i = 0; i < 6; i++) {
    const w = kaptn(work, "pane", "wait", id, "--timeout", "60m");
    note(`pane ${id}: ${w.stdout.trim()}`);
    if (w.status !== 2) break;
    await unblock(id);
  }
} else {
  const r = kaptn(work, "flow", "run", "review", task.spec + NOTE, "--set", `check=${task.check}`);
  if (r.status) throw new Error(`flow run: ${r.stderr}`);
  const id = r.stdout.trim();
  note(`run ${id}`);
  let last = "";
  for (;;) {
    const w = kaptn(work, "flow", "wait", id, "--timeout", "120m");
    const show = JSON.parse(kaptn(work, "flow", "show", id, "--json").stdout);
    const line = show.nodes.map((n) => `${n.id}:${n.state}${n.round > 1 ? "@" + n.round : ""}${n.verdict ? "=" + n.verdict : ""}`).join(" ");
    if (line !== last) note(line), (last = line);
    flowRun = show;
    if (w.status !== 2) break;
    for (const n of show.nodes.filter((n) => n.state === "needs" && n.pane)) await unblock(n.pane);
    await sleep(3000);
  }
  panes = [...new Set(flowRun.nodes.map((n) => n.pane).filter((p) => p !== null).map(String))];
}
const minutes = Math.round((Date.now() - t0) / 600) / 100;
// A run cut short by a usage limit says nothing about the task: it's marked, to run again later.
const screens = panes.map((p) => kaptn(work, "pane", "read", p, "--lines", "40").stdout).join("\n");
const limited = /usage limit|rate limit|limit reached|hit your limit|limit will reset|out of extra usage/i.test(screens);

// ---- scoring: the real commit's test, unseen by the agents. kaptn's hand-off files go first: they
// aren't the agents' work, and a project's own tests can trip on them.
const runDir = flowRun && join(work, ".kaptn", "runs", flowRun.id);
const answers = runDir
  ? readdirSync(runDir).filter((f) => f.endsWith(".json")).map((f) => ({ node: f, answer: readFileSync(join(runDir, f), "utf8").slice(0, 4000) }))
  : panes.map((p) => ({ pane: p, answer: kaptn(work, "pane", "result", p).stdout.trim().slice(0, 4000) }));
rmSync(join(work, ".kaptn"), { recursive: true, force: true });
git(work, "add", "-A", "-N"); // new files too, in the diff
const diff = git(work, "diff");
for (const h of task.hidden) {
  const answer = git(repo, "show", `${task.answer}:${h.from}`);
  const target = join(work, h.to);
  if (h.tests_only) {
    // Only the answer's test module, next to whatever the agent wrote.
    const tests = answer.slice(answer.indexOf("#[cfg(test)]")).replace("mod tests", "mod hidden_check");
    writeFileSync(target, (existsSync(target) ? readFileSync(target, "utf8") : "") + "\n" + tests);
  } else writeFileSync(target, answer);
}
// One test at a time: the answer's tests sit next to the agent's own copy of them, and the two copies
// of a test share its temp files.
const testEnv = { ...process.env, CARGO_TARGET_DIR: join(work, "target", "eval"), RUST_TEST_THREADS: "1" };
for (const k of ["KAPTN_PANE_ID", "KAPTN_PANE_TOKEN", "KAPTN_PANE_DAEMON", "KAPTN_STATE_DIR"]) delete testEnv[k];
const tests = task.test.map((cmd) => {
  const r = spawnSync(cmd, { cwd: work, shell: true, encoding: "utf8", env: testEnv });
  return { cmd, pass: r.status === 0, tail: (r.stdout + r.stderr).split("\n").slice(-12).join("\n") };
});

// ---- tokens, from the agents' own records of the conversations in this folder
const slug = work.replace(/[^a-zA-Z0-9]/g, "-");
const claude = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
const seen = new Set();
const projects = join(homedir(), ".claude", "projects", slug);
for (const f of existsSync(projects) ? readdirSync(projects).filter((f) => f.endsWith(".jsonl")) : []) {
  for (const line of readFileSync(join(projects, f), "utf8").split("\n")) {
    if (!line.includes('"usage"')) continue;
    const v = JSON.parse(line);
    const u = v.message?.usage, id = v.message?.id;
    if (!u || (id && seen.has(id))) continue;
    if (id) seen.add(id);
    claude.input += u.input_tokens ?? 0;
    claude.output += u.output_tokens ?? 0;
    claude.cache_read += u.cache_read_input_tokens ?? 0;
    claude.cache_write += u.cache_creation_input_tokens ?? 0;
  }
}
const codex = { input: 0, output: 0, cached: 0 };
const day = (d) => join(homedir(), ".codex", "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
for (const dir of new Set([day(new Date(t0)), day(new Date())])) {
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    const text = readFileSync(join(dir, f), "utf8");
    const meta = JSON.parse(text.slice(0, text.indexOf("\n")));
    if (meta.payload?.cwd?.toLowerCase() !== work.toLowerCase() || statSync(join(dir, f)).mtimeMs < t0) continue;
    const last = text.split("\n").filter((l) => l.includes('"total_token_usage"')).pop();
    const t = last && JSON.parse(last).payload.info.total_token_usage;
    if (t) (codex.input += t.input_tokens - (t.cached_input_tokens ?? 0)), (codex.output += t.output_tokens + (t.reasoning_output_tokens ?? 0)), (codex.cached += t.cached_input_tokens ?? 0);
  }
}

const out = { task: task.id, mode, rep: +rep, at: new Date(t0).toISOString(), minutes, pass: tests.every((t) => t.pass), limited, tests, ...counts, claude, codex, flow: flowRun, log, answers };
mkdirSync(join(repo, "eval", "results"), { recursive: true });
const name = `${task.id}-${mode}-${rep}`;
writeFileSync(join(repo, "eval", "results", `${name}.json`), JSON.stringify(out, null, 2));
writeFileSync(join(repo, "eval", "results", `${name}.diff`), diff);
console.log(JSON.stringify({ task: task.id, mode, rep: +rep, minutes, pass: out.pass, limited, tests: tests.map((t) => [t.cmd, t.pass]), ...counts, claude, codex }));

// Every pane in the folder: a node run again (a second review round) gets a new pane, and the
// run's record keeps only the last.
const open = JSON.parse(kaptn(work, "pane", "list", "--json").stdout).panes ?? [];
for (const p of open.filter((p) => p.cwd.toLowerCase() === work.toLowerCase())) kaptn(work, "pane", "close", String(p.id));
await sleep(1500);
ws.close();
if (!keep) {
  // Windows keeps the folder busy for a moment after its panes close.
  spawnSync("git", ["worktree", "remove", "--force", work], { cwd: repo });
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (e) {
    console.log(`left ${work}: ${e.message}`);
  }
  spawnSync("git", ["worktree", "prune"], { cwd: repo });
}
