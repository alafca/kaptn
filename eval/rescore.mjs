// Scores a run again from its saved diff, in a clean worktree at the task's base, the way run.mjs does,
// for when the first scoring was wrong (record why as `rescore` in its result).
//   node eval/rescore.mjs <task>-<mode>-<rep> [--keep]
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const name = process.argv[2];
const r = JSON.parse(readFileSync(join(repo, "eval", "results", `${name}.json`), "utf8"));
const task = JSON.parse(readFileSync(join(repo, "eval", "tasks.json"), "utf8")).find((t) => t.id === r.task);
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });
const work = join(repo, "..", "kaptn-rescore", name);
if (existsSync(work)) spawnSync("git", ["worktree", "remove", "--force", work], { cwd: repo }), rmSync(work, { recursive: true, force: true });
git(repo, "worktree", "add", "-q", "--detach", work, task.base);
spawnSync("git", ["apply", "--whitespace=nowarn", join(repo, "eval", "results", `${name}.diff`)], { cwd: work, stdio: "inherit" });
if (existsSync(join(work, "app", "package.json"))) spawnSync("pnpm", ["install", "--frozen-lockfile", "--silent"], { cwd: join(work, "app"), shell: true, stdio: "inherit" });
for (const h of task.hidden) {
  const answer = git(repo, "show", `${task.answer}:${h.from}`);
  const target = join(work, h.to);
  if (h.tests_only) {
    const tests = answer.slice(answer.indexOf("#[cfg(test)]")).replace("mod tests", "mod hidden_check");
    writeFileSync(target, (existsSync(target) ? readFileSync(target, "utf8") : "") + "\n" + tests);
  } else writeFileSync(target, answer);
}
const env = { ...process.env, CARGO_TARGET_DIR: join(work, "target", "eval"), RUST_TEST_THREADS: "1" };
for (const k of ["KAPTN_PANE_ID", "KAPTN_PANE_TOKEN", "KAPTN_PANE_DAEMON", "KAPTN_STATE_DIR"]) delete env[k];
let pass = true;
for (const cmd of task.test) {
  const t = spawnSync(cmd, { cwd: work, shell: true, encoding: "utf8", env });
  pass &&= t.status === 0;
  console.log(`== ${cmd}: ${t.status === 0 ? "pass" : "FAIL"}`);
  if (t.status) console.log((t.stdout + t.stderr).split("\n").slice(-60).join("\n"));
}
console.log(JSON.stringify({ name, pass }));
if (!process.argv.includes("--keep")) spawnSync("git", ["worktree", "remove", "--force", work], { cwd: repo });
