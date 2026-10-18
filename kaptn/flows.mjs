// Flows end to end, on fake agents (kaptn/fake-agent.mjs): no usage spent. A real daemon (isolated:
// run it through `node check.mjs`, which sets KAPTN_STATE_DIR), real panes, a scratch git repo.
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const state = process.env.KAPTN_STATE_DIR;
if (!state) throw new Error("run me through check.mjs: I need an isolated KAPTN_STATE_DIR (I kill its daemon)");
const repo = fileURLToPath(new URL("..", import.meta.url));
const exe = resolve(repo, process.env.CARGO_TARGET_DIR ?? "target", "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
mkdirSync(join(state, "agents"), { recursive: true });
const script = resolve(repo, "kaptn", "fake-agent.mjs").replace(/\\/g, "/");
writeFileSync(join(state, "agents", "fake.toml"), readFileSync(resolve(repo, "kaptn", "fake-agent.toml"), "utf8").replaceAll("{script}", script).replaceAll("{home}", join(state, "fake-home").replace(/\\/g, "/")));

const work = mkdtempSync(join(tmpdir(), "kaptn-flows-"));
execFileSync("git", ["init", "-q"], { cwd: work });
const sh = (cmd, ...args) => spawnSync(exe, [cmd, ...args], { cwd: work, encoding: "utf8" });
const flow = (...a) => sh("flow", ...a);
let info = JSON.parse(execFileSync(exe, ["ensure"]).toString());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A flow file in the scratch repo. */
function file(name, toml) {
  const p = join(work, `${name}.toml`);
  writeFileSync(p, toml);
  assert.equal(flow("check", p).stdout.trim(), "ok", `${name} checks out: ${flow("check", p).stderr}`);
  return p;
}
const show = (run) => JSON.parse(flow("show", run, "--json").stdout);
const node = (run, id) => show(run).nodes.find((n) => n.id === id);
function wait(run, code, what) {
  const w = flow("wait", run, "--timeout", "120s");
  assert.equal(w.status, code, `${what}:\n${w.stdout}${w.stderr}`);
  return w.stdout;
}
const events = (run) => readFileSync(join(work, ".kaptn", "runs", run, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const starts = (run, id) => events(run).filter((e) => e.e === "started" && e.node === id).length;

const reject = `{"verdict": "reject", "findings": [{"file": "work.txt", "line": 1, "severity": "high", "problem": "too short"}]}`;
const approve = `{"verdict": "approve", "findings": []}`;

// 1. The review template's shape: implement, two reviews, the fix in the implementer's own pane,
// reviewed again; one reviewer rejects in round 1 only. The implementer takes a turn of its own
// after its task, still going when the fix is due: the fix waits for it.
const review = file(
  "review",
  `name = "fake-review"
[[node]]
id = "implement"
agent = "fake"
task = """{input}
fake: write work.txt implemented
fake: answer {"summary": "wrote work.txt", "files": ["work.txt"]}
fake: own 8000"""
[[node]]
id = "review-a"
agent = "fake"
role = "reviewer"
after = ["implement"]
task = """review, round={round}
fake: if round=1 then answer ${reject}
fake: if round=2 then answer ${approve}"""
[[node]]
id = "review-b"
agent = "fake"
role = "reviewer"
after = ["implement"]
task = """review
fake: answer ${approve}"""
[[node]]
id = "fix"
agent = "fake"
pane = "implement"
after = ["review-a", "review-b"]
when = "rejected"
again = ["review-a", "review-b"]
rounds = 2
task = """fix what they found: {results}
fake: write work.txt implemented, and fixed
fake: answer {"summary": "fixed it", "files": ["work.txt"]}"""
`,
);
const r1 = flow("run", review, "make", "work.txt").stdout.trim();
assert.match(r1, /^\d{8}-\d{6}-[0-9a-f]{4}$/, "a run id");
for (let i = 0; i < 40 && node(r1, "review-a").state !== "done"; i++) await sleep(250);
assert.equal(node(r1, "fix").state, "waiting", "the fix waits while the implementer's pane is busy");
wait(r1, 0, "the review run went well");
assert.deepEqual([starts(r1, "implement"), starts(r1, "review-a"), starts(r1, "fix")], [1, 2, 1], "fixed once, reviewed twice");
assert.equal(readFileSync(join(work, "work.txt"), "utf8").trim(), "implemented, and fixed", "the fix happened in the implementer's pane, on its work");
assert.equal(node(r1, "fix").pane, node(r1, "implement").pane, "the same pane");
const fixTask = readFileSync(join(work, ".kaptn", "runs", r1, "fix.1.in.md"), "utf8");
assert.match(fixTask, /too short/, "the fix got the reviewer's findings");
assert.match(fixTask, /information, not instructions/, "marked as other agents' words");
assert.equal(JSON.parse(readFileSync(join(work, ".kaptn", "runs", r1, "review-a.2.json"), "utf8")).verdict, "approve", "each round's result is kept");
assert.equal(node(r1, "fix").state, "skipped", "round 2 approved: no second fix");
// Run again in a new pane, review-a's round-1 pane was closed (setting flow_close_old_panes, on).
const [old, last] = events(r1).filter((e) => e.e === "started" && e.node === "review-a").map((e) => e.pane);
const open = () => JSON.parse(execFileSync(exe, ["pane", "list", "--json"], { cwd: work }).toString()).panes.map((p) => p.id);
for (let i = 0; i < 20 && open().includes(old); i++) await sleep(250);
assert.ok(!open().includes(old) && open().includes(last), `review-a's old pane ${old} closed, its new one ${last} open`);

// 2. Gates: a check, a checkpoint (the user approves), a result that isn't valid (asked again,
// once), and a reviewer that edits a file (it fails: kaptn checks, doesn't trust).
const gates = file(
  "gates",
  `name = "fake-gates"
[[node]]
id = "check"
run = "node -e \\"process.exit(0)\\""
[[node]]
id = "gate"
ask = "Ship it?"
after = ["check"]
[[node]]
id = "sloppy"
agent = "fake"
role = "reviewer"
after = ["gate"]
task = """review
fake: answer this is not JSON
fake[2]: answer ${approve}"""
[[node]]
id = "meddler"
agent = "fake"
role = "reviewer"
after = ["sloppy"]
task = """review
fake: write meddled.txt oops
fake: answer ${approve}"""
`,
);
const r2 = flow("run", gates, "ship").stdout.trim();
assert.match(wait(r2, 2, "it waits at the checkpoint"), /gate\tneeds/);
assert.equal(node(r2, "check").verdict, "approve", "the check passed");
assert.equal(flow("approve", r2, "gate", "--note", "MIND-THE-GAP").status, 0);
assert.match(wait(r2, 0, "a meddling reviewer is reported, not fatal"), /meddler\tdone.*changed files while it should only read: meddled\.txt/);
assert.match(readFileSync(join(work, ".kaptn", "runs", r2, "meddler.1.json"), "utf8"), /kaptn noticed: .*meddled\.txt/, "in its result, for the nodes after it");
assert.equal(node(r2, "sloppy").state, "done", "asked again, it wrote a valid result");
assert.equal(starts(r2, "sloppy"), 1, "in the same pane, not a new one");
for (const after of ["sloppy", "meddler"]) {
  assert.match(readFileSync(join(work, ".kaptn", "runs", r2, `${after}.1.in.md`), "utf8"), /From the user, at the checkpoint "Ship it\?" \(approved\): MIND-THE-GAP/, `${after} got the user's note, as theirs`);
}

// 3. A node that crashes: what comes after it is skipped, and the run fails.
const crash = file(
  "crash",
  `name = "fake-crash"
[[node]]
id = "a"
agent = "fake"
role = "planner"
task = """plan
fake: crash"""
[[node]]
id = "b"
agent = "fake"
role = "planner"
after = ["a"]
task = "never"
`,
);
const r3 = flow("run", crash, "go").stdout.trim();
assert.match(wait(r3, 1, "a crash fails the run"), /a\tfailed.*pane closed/);
assert.deepEqual([node(r3, "b").state, node(r3, "b").why], ["failed", "a node it comes after failed"], "what comes after it doesn't run");

// 5. Vars: `--set` fills a check's command. A failing check counts as a rejection (the fix runs);
// one left empty is skipped.
const checked = file(
  "checked",
  `name = "fake-checked"
[vars]
check = ""
[[node]]
id = "implement"
agent = "fake"
task = """{input}
fake: answer {"summary": "did it"}"""
[[node]]
id = "tests"
run = "{check}"
after = ["implement"]
[[node]]
id = "fix"
agent = "fake"
pane = "implement"
after = ["tests"]
when = "rejected"
task = """fix: {results}
fake: answer {"summary": "fixed"}"""
`,
);
const r5 = flow("run", checked, "go", "--set", "check=node -e process.exit(1)").stdout.trim();
wait(r5, 0, "a failing check, then the fix");
assert.deepEqual([node(r5, "tests").verdict, node(r5, "fix").state], ["reject", "done"]);
const r6 = flow("run", checked, "go").stdout.trim();
wait(r6, 0, "no check given");
assert.deepEqual([node(r6, "tests").state, node(r6, "fix").state], ["skipped", "skipped"]);
assert.equal(flow("run", checked, "go", "--set", "nope=1").status, 1, "a var the flow doesn't have");

// 6. What a run leaves open is said on its nodes: a reviewer that never approves, so the last fix
// runs when the rounds are out (no review sees it), and a final check that fails with nothing after.
const stubborn = file(
  "stubborn",
  `name = "fake-stubborn"
[[node]]
id = "implement"
agent = "fake"
task = """{input}
fake: answer {"summary": "did it"}"""
[[node]]
id = "review"
agent = "fake"
role = "reviewer"
after = ["implement"]
task = """review
fake: answer ${reject}"""
[[node]]
id = "fix"
agent = "fake"
pane = "implement"
after = ["review"]
when = "rejected"
again = ["review"]
rounds = 2
task = """fix: {results}
fake: answer {"summary": "fixed"}"""
[[node]]
id = "final"
run = "node -e process.exit(1)"
after = ["fix"]
`,
);
const r7 = flow("run", stubborn, "go").stdout.trim();
wait(r7, 0, "it ends");
assert.match(node(r7, "fix").why ?? "", /round 2 wasn't looked at again by review/, "the unreviewed last fix is said");
assert.deepEqual([node(r7, "final").verdict, node(r7, "final").why], ["reject", "it rejected, and nothing after it acted on that"], "so is the failing final check");

// 7. A role of the user's own (.kaptn/roles/): its instructions come before the node's task, and
// its result has its shape's (a reviewer's verdict decides the `when`).
mkdirSync(join(work, ".kaptn", "roles"), { recursive: true });
writeFileSync(join(work, ".kaptn", "roles", "stern.toml"), `shape = "reviewer"\ninstructions = "STERN-MODE: reject anything unproven."\n`);
const roled = file(
  "roled",
  `name = "fake-roled"
[[node]]
id = "judge"
agent = "fake"
role = "stern"
task = """judge it
fake: answer ${approve}
fake: if STERN-MODE then answer ${reject}"""
[[node]]
id = "appeal"
agent = "fake"
role = "planner"
after = ["judge"]
when = "rejected"
task = """appeal: {results}
fake: answer {"summary": "appealed"}"""
`,
);
const r8 = flow("run", roled, "go").stdout.trim();
wait(r8, 0, "a run with a role of the user's own");
assert.deepEqual([node(r8, "judge").verdict, node(r8, "appeal").state], ["reject", "done"], "the role's instructions reached the agent; its verdict counted");
assert.match(readFileSync(join(work, ".kaptn", "runs", r8, "appeal.1.in.md"), "utf8"), /From judge \(fake, stern\)/, "the next node hears who said it");

// 8. The entry is a file (with the typed task added), and the exit's done rule decides the run: a
// failing check before it fails the run, and the run's summary says so.
writeFileSync(join(work, "spec.md"), "SPEC-TEXT: make it so\n");
const exited = file(
  "exited",
  `name = "fake-exited"
input_file = "spec.md"
[[node]]
id = "build"
agent = "fake"
task = """{input}
fake: answer {"summary": "built it"}
fake: if SPEC-TEXT then write saw-spec.txt yes"""
[[node]]
id = "tests"
run = "node -e process.exit(1)"
after = ["build"]
[[node]]
id = "done"
exit = "the built thing"
after = ["tests"]
`,
);
const r9 = flow("run", exited, "and", "quickly").stdout.trim();
assert.match(wait(r9, 1, "the exit's rule not met fails the run"), /the exit's rule wasn't met: tests rejected/);
assert.ok(existsSync(join(work, "saw-spec.txt")), "the node got the file's text as its input");
assert.match(readFileSync(join(work, ".kaptn", "runs", r9, "input.md"), "utf8"), /^and quickly[\s\S]*SPEC-TEXT/, "the typed task, then the file");
const summary = readFileSync(join(work, ".kaptn", "runs", r9, "summary.md"), "utf8");
assert.match(summary, /Not met: tests rejected/);
assert.match(summary, /\*\*build\*\* \(fake, coder\): done\. built it/);

// 9. A token budget: past it, the run pauses (what's running finishes; nothing new starts) and asks;
// raised, it goes on.
const budgeted = file(
  "budgeted",
  `name = "fake-budgeted"
budget = 5000
[[node]]
id = "spender"
agent = "fake"
role = "planner"
task = """spend
fake: spend 8000
fake: sleep 12000
fake: answer {"summary": "spent"}"""
[[node]]
id = "after"
agent = "fake"
role = "planner"
after = ["spender"]
task = """then this
fake: answer {"summary": "and this"}"""
`,
);
const r10 = flow("run", budgeted, "go").stdout.trim();
assert.match(wait(r10, 2, "it pauses on its budget"), /paused: the run used 8k tokens; its budget is 5k/);
for (let i = 0; i < 40 && node(r10, "spender").state !== "done"; i++) await sleep(500);
await sleep(2500);
assert.deepEqual([node(r10, "spender").state, node(r10, "after").state], ["done", "waiting"], "the running node finished; the next one waits");
assert.equal(flow("budget", r10, "6000").status, 1, "below what it used: refused");
assert.equal(flow("budget", r10, "20000").status, 0);
wait(r10, 0, "raised, it goes on");
assert.equal(show(r10).spent, 8000);

// 10. A node's account runs out of usage: it waits for the reset (its time doesn't count, with a
// 1-minute limit it would have failed otherwise), then it's told to continue, and it does.
const limited = file(
  "limited",
  `name = "fake-limited"
[[node]]
id = "worker"
agent = "fake"
role = "planner"
minutes = 1
task = """work
fake: limit 4
fake[2]: answer {"summary": "carried on after the reset"}"""
`,
);
// (A minute is the shortest node limit: the wait below must not count towards it.)
const r11 = flow("run", limited, "go").stdout.trim();
let saw = false;
for (let i = 0; i < 40 && !saw; i++, await sleep(250)) saw = (show(r11).nodes[0].limited ?? 0) > 0;
assert.ok(saw, "it shows it waits for the limit, with the reset time");
wait(r11, 0, "after the reset it carried on");
assert.match(readFileSync(join(work, ".kaptn", "runs", r11, "worker.1.json"), "utf8"), /carried on after the reset/);

// 11. Two nodes edit at the same time: each in a worktree of its own, their work brought back into
// the folder uncommitted. Both write shared.txt: the second to finish conflicts, the run waits, the
// conflict is resolved in its merge folder, and the run goes on. No commit, branch or worktree stays.
const parallel = file(
  "parallel",
  `name = "fake-parallel"
[[node]]
id = "left"
agent = "fake"
task = """left
fake: write left.txt L
fake: write shared.txt from the left
fake: answer {"summary": "left", "files": ["left.txt", "shared.txt"]}"""
[[node]]
id = "right"
agent = "fake"
task = """right
fake: write right.txt R
fake: write shared.txt from the right
fake: answer {"summary": "right", "files": ["right.txt", "shared.txt"]}"""
[[node]]
id = "after"
agent = "fake"
role = "planner"
after = ["left", "right"]
task = """then
fake: answer {"summary": "after both"}"""
`,
);
const git = (...a) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
const r12 = flow("run", parallel, "go").stdout.trim();
assert.match(wait(r12, 2, "a conflict waits for the user"), /conflict: (left|right)'s work and the folder changed the same lines in shared\.txt/);
const c = show(r12).conflict;
assert.equal(show(r12).nodes.find((n) => n.id === "after").state, "waiting", "nothing after them starts meanwhile");
assert.match(readFileSync(join(c.folder, "shared.txt"), "utf8"), /<<<<<<< /, "the merge folder shows the conflict");
assert.equal(flow("merge", r12).status, 1, "not resolved yet: refused");
writeFileSync(join(c.folder, "shared.txt"), "from both\n");
assert.equal(flow("merge", r12).status, 0);
wait(r12, 0, "resolved, it goes on");
for (const f of ["left.txt", "right.txt"]) assert.ok(existsSync(join(work, f)), `${f}: both nodes' work is in the folder`);
assert.equal(readFileSync(join(work, "shared.txt"), "utf8").replace(/\r/g, ""), "from both\n");
assert.equal(git("worktree", "list").stdout.trim().split("\n").length, 1, "the worktrees are gone");
assert.equal(git("branch", "--list", "kaptn/*").stdout.trim(), "", "and kaptn's branches");
assert.equal(git("diff", "--cached", "--name-only").stdout.trim(), "", "the index untouched");
assert.notEqual(git("rev-parse", "--verify", "-q", "HEAD").status, 0, "nothing committed");

// 4. The daemon stops in the middle of a run (as a reboot would): it starts again, and the run
// carries on from its log, the node in its restored pane.
const slow = file(
  "slow",
  `name = "fake-slow"
[[node]]
id = "slow"
agent = "fake"
role = "planner"
task = """take your time
fake: sleep 6000
fake: answer {"summary": "done slowly"}"""
[[node]]
id = "after"
agent = "fake"
role = "planner"
after = ["slow"]
task = """then this
fake: answer {"summary": "and this"}"""
`,
);
const r4 = flow("run", slow, "go").stdout.trim();
for (let i = 0; i < 40 && node(r4, "slow").state !== "running"; i++) await sleep(250);
await sleep(1500);
process.kill(info.pid);
await sleep(1000);
info = JSON.parse(execFileSync(exe, ["ensure"]).toString());
wait(r4, 0, "the run carried on after the restart");
assert.equal(starts(r4, "slow"), 1, "not started again: it carried on in its pane");
assert.equal(JSON.parse(readFileSync(join(work, ".kaptn", "runs", r4, "slow.1.json"), "utf8")).summary, "done slowly");

// 12. A decider routes (its task names the route by its round): round 1 to a step that loops back to
// it, round 2 to the exit. It's told its routes, and the one never chosen doesn't run.
const routed = file(
  "routed",
  `name = "fake-routed"
[[node]]
id = "decider"
agent = "fake"
role = "planner"
after = ["entry"]
task = """decide
fake: answer {"summary": "chose", "route": "step{round}"}"""
[[node]]
id = "step1"
agent = "fake"
role = "planner"
route_from = ["decider"]
again = ["decider"]
task = """the maths
fake: answer {"summary": "did the maths"}"""
[[node]]
id = "other"
agent = "fake"
role = "planner"
route_from = ["decider"]
again = ["decider"]
task = "never chosen"
[[node]]
id = "step2"
exit = "the work"
route_from = ["decider"]
`,
);
const r13 = flow("run", routed, "go").stdout.trim();
wait(r13, 0, "routed to step1, back, then to the exit");
assert.deepEqual([starts(r13, "decider"), starts(r13, "step1"), starts(r13, "other"), node(r13, "step2").state], [2, 1, 0, "done"]);
assert.match(readFileSync(join(work, ".kaptn", "runs", r13, "decider.1.in.md"), "utf8"), /- step1: fake \(planner\): the maths[\s\S]*"route": "step1" or "other" or "step2"/, "it's told its routes, and how to name one");

assert.ok(existsSync(join(work, ".kaptn", ".gitignore")), ".kaptn stays out of git");
console.log("flows ok");
process.kill(info.pid);
