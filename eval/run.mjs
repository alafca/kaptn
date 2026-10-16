// Runs one evaluation: a task from eval/tasks.json, by a single agent or by the review flow, on real
// agents through an isolated kaptn daemon. The task starts from the commit before the real one; the
// real commit's test, which the agents never see, decides whether it passed.
//
//   node eval/run.mjs <task id> <single|flow> [--keep]
//
// single: one Claude does the task.
// flow:   Claude implements; Codex and a fresh Claude review it in parallel (read-only); the first
//         Claude fixes what they found. (Played by this script until kaptn's flow runner exists.)
//
// Writes eval/results/<task>-<mode>.json (and the diff). Spends real usage on your default logins.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const [taskId, mode] = process.argv.slice(2);
const keep = process.argv.includes("--keep");
const task = JSON.parse(readFileSync(join(repo, "eval", "tasks.json"), "utf8")).find((t) => t.id === taskId);
if (!task || !["single", "flow"].includes(mode)) throw new Error("usage: node eval/run.mjs <task id> <single|flow>");
const win = process.platform === "win32";
const exe = join(repo, "target", "test", "debug", `kaptn${win ? ".exe" : ""}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });

// ---- the work folder: a worktree at the task's starting commit, ready to build
const work = join(resolve(repo, ".."), "kaptn-eval", `${task.id}-${mode}`);
if (existsSync(work)) {
  spawnSync("git", ["worktree", "remove", "--force", work], { cwd: repo });
  rmSync(work, { recursive: true, force: true });
}
mkdirSync(resolve(work, ".."), { recursive: true });
git(repo, "worktree", "add", "--detach", work, task.base);
execFileSync(win ? "pnpm.cmd" : "pnpm", ["install", "--frozen-lockfile"], { cwd: join(work, "app"), stdio: "ignore", shell: win });

// ---- an isolated kaptn
const state = mkdtempSync(join(tmpdir(), "kaptn-eval-"));
const env = { ...process.env, KAPTN_STATE_DIR: state };
for (const k of ["KAPTN_PANE_ID", "KAPTN_PANE_TOKEN"]) delete env[k];
const cli = (...a) => spawnSync(exe, ["pane", ...a], { encoding: "utf8", env });
const info = JSON.parse(execFileSync(exe, ["ensure"], { env }).toString());
const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws?token=${info.token}`);
await new Promise((r) => (ws.onopen = r));
const press = (id, data) => ws.send(JSON.stringify({ t: "input", id: +id, data }));

const log = [];
const t0 = Date.now();
const note = (what) => (log.push({ at: Math.round((Date.now() - t0) / 1000), what }), console.log(`${Math.round((Date.now() - t0) / 1000)}s ${what}`));
const counts = { trust: 0, interventions: 0 };

function spawn(agent, prompt, extra = []) {
  const r = cli("spawn", "--agent", agent, "--cwd", work, "--prompt", prompt, "--fresh", ...extra);
  if (r.status) throw new Error(`spawn ${agent}: ${r.stderr}`);
  note(`pane ${r.stdout.trim()}: ${agent}`);
  return r.stdout.trim();
}

/** Until the pane's agent is done. Its folder-trust question is answered yes (counted apart: a new
 *  folder asks every time); any other question counts as an intervention, and is answered with Enter. */
async function done(id, minutes = 40) {
  for (let i = 0; i < 6; i++) {
    const w = cli("wait", id, "--timeout", `${minutes}m`);
    const [state, ...why] = w.stdout.trim().split("\t");
    note(`pane ${id}: ${state} ${why.join(" ")}`);
    if (w.status !== 2) return state;
    const screen = cli("read", id, "--lines", "25").stdout;
    if (/trust/i.test(why.join(" ") + screen)) {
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
  return "stuck";
}

const result = (id) => cli("result", id).stdout.trim();

// ---- the run
const review = (who) =>
  [
    `You are reviewing a change another agent just made in this repo (see \`git diff\`; nothing is committed). The task it was given:`,
    "",
    task.spec,
    "",
    "Don't edit any file. Check the change against the task and the repo's conventions. Report only real problems: bugs, requirements of the task it missed, and broken conventions, most severe first, each with file:line. No style nits.",
    `Your answer must be JSON only: {"verdict": "approve" | "reject", "findings": [{"file": "...", "line": 0, "severity": "high" | "medium" | "low", "problem": "...", "fix": "..."}]}. (${who})`,
  ].join("\n");

let panes = [];
if (mode === "single") {
  const a = spawn("claude", task.spec);
  panes.push(a);
  await done(a);
} else {
  const a = spawn("claude", task.spec);
  panes.push(a);
  await done(a);
  const [r1, r2] = [spawn("codex", review("reviewer 1")), spawn("claude", review("reviewer 2"))];
  panes.push(r1, r2);
  await Promise.all([done(r1), done(r2)]);
  const findings = [r1, r2].map((r, i) => `Reviewer ${i + 1}:\n${result(r) || "(no answer)"}`).join("\n\n");
  note("fix round");
  cli("send", a, `Two reviewers looked at your change. Their findings:\n\n${findings}\n\nFix the real problems; for any you reject, say why. Then update your answer file.`);
  await done(a);
}
const minutes = Math.round((Date.now() - t0) / 600) / 100;

// ---- scoring: the real commit's test, unseen by the agents. kaptn's hand-off files go first: they
// aren't the agents' work, and a project's own tests can trip on them (t3's smoke test did).
rmSync(join(work, ".kaptn"), { recursive: true, force: true });
// New files too: staged as "intent to add" so the diff shows them.
git(work, "add", "-A", "-N");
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
const tests = task.test.map((cmd) => {
  const r = spawnSync(cmd, { cwd: work, shell: true, encoding: "utf8", env: { ...process.env, CARGO_TARGET_DIR: join(work, "target", "eval") } });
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

const out = { task: task.id, mode, at: new Date(t0).toISOString(), minutes, pass: tests.every((t) => t.pass), tests, ...counts, claude, codex, log, answers: panes.map((p) => ({ pane: p, answer: result(p).slice(0, 4000) })) };
mkdirSync(join(repo, "eval", "results"), { recursive: true });
writeFileSync(join(repo, "eval", "results", `${task.id}-${mode}.json`), JSON.stringify(out, null, 2));
writeFileSync(join(repo, "eval", "results", `${task.id}-${mode}.diff`), diff);
console.log(JSON.stringify({ task: task.id, mode, minutes, pass: out.pass, tests: tests.map((t) => [t.cmd, t.pass]), ...counts, claude, codex }, null, 2));

for (const p of panes) cli("close", p);
await sleep(1500);
ws.close();
process.kill(info.pid);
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
