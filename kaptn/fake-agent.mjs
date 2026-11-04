// A scripted stand-in for a coding agent, for testing flows without spending usage. It runs in a
// kaptn pane like a real agent: it gets its task as `.kaptn/in/<id>.md` (its first argument points
// there), reports its own state with `kaptn notify`, writes its answer to `.kaptn/out/<id>.md`, then
// takes follow-ups typed into the pane. Its agent TOML: see fake-agent.toml.
//
// The task says what to do, one directive per line: `fake:` for the task itself, `fake[N]:` for the
// Nth message it gets (1 = the task, 2 = the first follow-up…). A follow-up's own `fake:` lines apply
// to it. Later lines win. It answers to `.kaptn/out/<id>.md`, or where its task says ("write your
// result to <path>", as a flow's node is told), and reads a task kaptn points it to ("Your next task
// is in the file <path>").
//   fake: answer <text>        what it answers (default: "done: " and the message's first line)
//   fake: sleep <ms>           takes this long
//   fake: ask <question>       asks the user first ("Fake asks: …") and waits for Enter
//   fake: approve <what>       mid-turn, asks to approve it ("Fake would like to: …"), quiet until
//                              Enter (as Codex and opencode ask)
//   fake: write <path> <text>  writes a file in its folder
//   fake: crash                exits with an error
//   fake: restart              says it updated, and closes on Enter (as opencode's Restart does)
//   fake: stall                never finishes
//   fake: own <ms>             once done, takes a turn of its own a second later, this long (as an
//                              agent does when a background task of its own finishes)
//   fake: spend <tokens>       uses this many tokens: recorded as Claude records them, in a transcript
//                              of its conversation (fake-<pane>) in its home, which kaptn reads
//   fake: limit <seconds>      its account is out of usage until then (reported as Claude reports it,
//                              through `kaptn statusline`): it stops without its answer
//   fake: if <text> then <directive>   only when the message contains <text> (e.g. round=2)
//
// With --headless it's kaptn's Captain instead (captain.rs): messages come in on stdin as JSON lines,
// its events go out as Claude's stream-json. A message line `fake: run <kaptn args…>` runs that
// `kaptn` command as a tool; it answers "done: " and the message's first other line (`fake: markdown`:
// a reply in rich Markdown instead, as chatbots write them; `fake: denied`: says Claude's own permission
// check refused a command; `fake: sleep <ms>`: its turn takes this long).
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pointer = process.argv.slice(2).join(" ");
const id = pointer.match(/\.kaptn\/in\/(\d+)\.md/)?.[1];
// Its conversation, as an agent reports it: the transcript kaptn reads token use from.
const session = `fake-${process.env.KAPTN_PANE_ID ?? id ?? 0}`;
const home = process.env.KAPTN_FAKE_HOME ?? join(process.env.KAPTN_STATE_DIR ?? ".", "fake-home");
const notify = (state) => spawnSync("kaptn", ["notify", state, JSON.stringify({ session_id: session })], { stdio: "ignore" });
let spent = 0;
function spend(tokens) {
  const file = join(home, "projects", "fake", `${session}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), message: { id: `${session}-${++spent}`, usage: { input_tokens: tokens, output_tokens: 0 } } }) + "\n");
}
let round = 0;
/** The task's directives for later messages: [round, what, arg]. */
let planned = [];
/** Where its result goes, once a task said ("write your result to …"); a follow-up keeps it. */
let resultTo;

/** Lines entered after the agent asked: resolved by the next Enter. */
let onLine = null;
let typed = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  typed += chunk;
  if (onLine && /[\r\n]/.test(chunk)) {
    const f = onLine;
    onLine = null;
    typed = "";
    f();
  }
});

async function handle(message) {
  round++;
  const pointed = message.match(/(?:task is in the file|it's in) (\S+?\.md)/);
  if (pointed && round > 1) message = readFileSync(pointed[1], "utf8");
  resultTo = message.match(/write your result to (\S+) in this folder/)?.[1] ?? resultTo;
  // What the message says, its directives aside: what `if` looks at.
  const said = message.split(/\r?\n/).filter((l) => !/^\s*fake/.test(l)).join("\n");
  const lines = message
    .split(/\r?\n/)
    .map((l) => l.trim().match(/^fake(?:\[(\d+)\])?:\s*(?:if (\S+) then )?(\w+)\s*(.*)$/))
    .filter((m) => m && (!m[2] || said.includes(m[2])))
    .map((m) => [m[1] ? +m[1] : round, m[3], m[4]]);
  if (round === 1) planned = lines;
  const mine = round === 1 ? lines : [...planned.filter(([r]) => r === round), ...lines];
  const directives = mine.filter(([r]) => r === round).map(([, what, arg]) => [what, arg]);
  const first = message.split(/\r?\n/).find((l) => l.trim() && !/^fake/.test(l.trim())) ?? "";
  let answer = `done: ${first.trim()}`;
  let limited = false;
  for (const [what, arg] of directives) {
    if (what === "restart") {
      console.log("Fake updated. Restart closes Fake, then run it again.");
      await new Promise((r) => (onLine = r));
      process.exit(0);
    }
    if (what === "ask") {
      console.log(`Fake asks: ${arg}`);
      await new Promise((r) => (onLine = r));
      // As an agent's dialog goes once answered: screen and scrollback cleared.
      process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
      console.log("thanks");
    }
  }
  notify("working");
  console.log(`fake agent: working on round ${round}`);
  for (const [what, arg] of directives) {
    if (what === "sleep") await sleep(+arg);
    if (what === "spend") spend(+arg);
    if (what === "limit") {
      const rate_limits = { five_hour: { used_percentage: 100, resets_at: Math.floor(Date.now() / 1000) + +arg } };
      spawnSync("kaptn", ["statusline"], { input: JSON.stringify({ rate_limits }), env: { ...process.env, CLAUDE_CONFIG_DIR: home.replace(/\\/g, "/") } });
      console.log("fake agent: you've hit your usage limit");
      limited = true;
    }
    if (what === "crash") process.exit(3);
    if (what === "stall") await new Promise(() => {});
    if (what === "approve") {
      console.log(`Fake would like to: ${arg}`);
      await new Promise((r) => (onLine = r));
      process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
      console.log("approved");
    }
    if (what === "answer") answer = arg;
    if (what === "write") {
      const [path, ...text] = arg.split(" ");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text.join(" ") + "\n");
    }
  }
  const to = resultTo ?? (id && `.kaptn/out/${id}.md`);
  if (to && !limited) {
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, answer + "\n");
  }
  console.log(`fake agent: done with round ${round}`);
  notify("done");
  for (const [what, arg] of directives.filter(([what]) => what === "own")) {
    await sleep(1000);
    notify("working");
    console.log("fake agent: a turn of its own");
    await sleep(+arg);
    notify("done");
  }
}

/** The Captain's answer to `fake: markdown`: every kind of block and span a chatbot writes. */
const MARKDOWN = `## Where the crew stands

Two panes are **working** and one is *done*; the old branch is ~~gone~~ merged. See [the PR](https://github.com/example/kaptn/pull/42) or \`kaptn pane list\`.

### Next
1. Review the diff in \`folder-ws\`
2. Merge it
   - after CI passes
   - then close the pane

- [x] Tests pass
- [ ] Docs updated

| Pane | Agent | State |
| :--- | :---- | ----: |
| 4 | Claude | working |
| 7 | Codex | done |

\`\`\`ts
// close the finished panes
const done = panes.filter((p) => p.state === "done");
for (const p of done) await kaptn("pane", "close", String(p.id));
\`\`\`

> The Captain asks before anything risky.

---
That's all for now.`;

if (process.argv.includes("--headless")) await headless();

/** The Captain's stand-in: a turn per stdin line, as Claude's stream-json prints them. */
async function headless() {
  const say = (e) => process.stdout.write(JSON.stringify(e) + "\n");
  let buf = "";
  let n = 0;
  for await (const chunk of process.stdin) {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const text = JSON.parse(buf.slice(0, nl)).message.content[0].text;
      buf = buf.slice(nl + 1);
      const asked = text.split("</kaptn-now>").pop().trim();
      say({ type: "system", subtype: "init", session_id: "fake-captain" });
      if (/^fake: denied$/m.test(asked)) say({ type: "system", subtype: "permission_denied", tool_name: "Bash", message: "A variable in this command can't be checked before it runs", session_id: "fake-captain" });
      const nap = asked.match(/^fake: sleep (\d+)$/m);
      if (nap) await sleep(+nap[1]);
      for (const line of asked.split(/\r?\n/)) {
        const run = line.match(/^fake: run (.+)$/)?.[1];
        if (!run) continue;
        const id = `tool-${++n}`;
        say({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: `kaptn ${run}` } }] } });
        const r = spawnSync("kaptn", run.split(" "), { encoding: "utf8" });
        say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: (r.stdout + r.stderr).trim(), is_error: r.status !== 0 }] } });
      }
      const first = asked.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("fake:")) ?? "";
      const reply = /^fake: markdown$/m.test(asked) ? MARKDOWN : first.trim() ? `done: **${first.trim()}**` : "done";
      say({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
      say({ type: "result", subtype: "success", session_id: "fake-captain" });
    }
  }
  process.exit(0);
}

console.log(`fake agent in ${process.cwd()}`);
await handle(id ? readFileSync(`.kaptn/in/${id}.md`, "utf8") : pointer);
// Follow-ups: whatever is typed, once it has been quiet for a moment.
for (;;) {
  await sleep(300);
  if (!typed.trim() || onLine) continue;
  const before = typed;
  await sleep(300);
  if (typed !== before) continue;
  typed = "";
  await handle(before);
}
