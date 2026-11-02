// usage: node app/src/picks.check.ts
import assert from "node:assert";
import { recent, recommend, remember, type Picked } from "./picks.ts";

const claude: Picked = { name: "Claude Code", agent: "claude", account: "a1", cwd: "C:\\code\\api" };
const work: Picked = { ...claude, account: "a2", cwd: "C:\\code\\web" };
const pwsh: Picked = { name: "PowerShell", cmd: ["pwsh"], cwd: "C:\\code\\web" };
let list: Picked[] = [];
for (const p of [claude, pwsh, claude, work, claude]) list = remember(list, p);
assert.deepEqual(recent(list, 5).map((p) => p.account ?? p.name), ["a1", "a2", "PowerShell"], "newest first, each once");
assert.equal(recommend(list, "c:\\code\\web\\")?.pick.account, "a2", "the last pick in the folder, as the OS compares folders");
assert.equal(recommend(list, "C:\\elsewhere")?.why, "your most used");
assert.equal(recommend(list, "C:\\elsewhere")?.pick.account, "a1");
assert.equal(recommend([], "C:\\x"), undefined);
console.log("picks ok");
