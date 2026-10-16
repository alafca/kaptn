// A scripted stand-in for a coding agent, for testing flows without spending usage. It runs in a
// kaptn pane like a real agent: it gets its task as `.kaptn/in/<id>.md` (its first argument points
// there), reports its own state with `kaptn notify`, writes its answer to `.kaptn/out/<id>.md`, then
// takes follow-ups typed into the pane. Its agent TOML: see fake-agent.toml.
//
// The task says what to do, one directive per line: `fake:` for the task itself, `fake[N]:` for the
// Nth message it gets (1 = the task, 2 = the first follow-up…). A follow-up's own `fake:` lines apply
// to it. Later lines win:
//   fake: answer <text>        what it answers (default: "done: " and the message's first line)
//   fake: sleep <ms>           takes this long
//   fake: ask <question>       asks the user first ("Fake asks: …") and waits for Enter
//   fake: write <path> <text>  writes a file in its folder
//   fake: crash                exits with an error
//   fake: stall                never finishes
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const notify = (state) => spawnSync("kaptn", ["notify", state], { stdio: "ignore" });
const pointer = process.argv.slice(2).join(" ");
const id = pointer.match(/\.kaptn\/in\/(\d+)\.md/)?.[1];
let round = 0;
/** The task's directives for later messages: [round, what, arg]. */
let planned = [];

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
  const lines = message
    .split(/\r?\n/)
    .map((l) => l.trim().match(/^fake(?:\[(\d+)\])?:\s*(\w+)\s*(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1] ? +m[1] : round, m[2], m[3]]);
  if (round === 1) planned = lines;
  const mine = round === 1 ? lines : [...planned.filter(([r]) => r === round), ...lines];
  const directives = mine.filter(([r]) => r === round).map(([, what, arg]) => [what, arg]);
  const first = message.split(/\r?\n/).find((l) => l.trim() && !/^fake/.test(l.trim())) ?? "";
  let answer = `done: ${first.trim()}`;
  for (const [what, arg] of directives) {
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
    if (what === "crash") process.exit(3);
    if (what === "stall") await new Promise(() => {});
    if (what === "answer") answer = arg;
    if (what === "write") {
      const [path, ...text] = arg.split(" ");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text.join(" ") + "\n");
    }
  }
  if (id) {
    mkdirSync(".kaptn/out", { recursive: true });
    writeFileSync(`.kaptn/out/${id}.md`, answer + "\n");
  }
  console.log(`fake agent: done with round ${round}`);
  notify("done");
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
