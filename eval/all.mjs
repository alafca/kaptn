// Every task, both ways, `reps` times: rep 1 of everything first, then rep 2, so time-of-day and
// usage effects spread over both modes. Skips runs that already have a result (it can be stopped
// and started again); a run cut short by a usage limit is run again once.
//   node eval/all.mjs [reps]        then  node eval/summary.mjs
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const reps = +(process.argv[2] ?? 2);
const tasks = JSON.parse(readFileSync(join(repo, "eval", "tasks.json"), "utf8")).map((t) => t.id);
const result = (t, m, r) => join(repo, "eval", "results", `${t}-${m}-${r}.json`);
for (let r = 1; r <= reps; r++) {
  for (const t of tasks) {
    for (const m of ["single", "flow"]) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (existsSync(result(t, m, r)) && !JSON.parse(readFileSync(result(t, m, r), "utf8")).limited) break;
        console.log(`=== ${t} ${m} ${r}${attempt > 1 ? " (again: a usage limit cut it short)" : ""}`);
        const run = spawnSync("node", [join(repo, "eval", "run.mjs"), t, m, String(r)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        console.log((run.stdout + run.stderr).trim().split("\n").filter((l) => /^\{|waiting for limits|intervention|Error|left /.test(l)).join("\n"));
      }
    }
  }
}
spawnSync("node", [join(repo, "eval", "run.mjs"), tasks[0], "single", "0", "--stop"]);
console.log("all done");
