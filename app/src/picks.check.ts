// usage: node app/src/picks.check.ts
import assert from "node:assert";
import { remember, type Picked } from "./picks.ts";

const claude: Picked = { name: "Claude Code", agent: "claude", account: "a1" };
const work: Picked = { ...claude, account: "a2" };
const pwsh: Picked = { name: "PowerShell", cmd: ["pwsh"] };
let list: Picked[] = [];
for (const p of [claude, pwsh, claude, work, claude]) list = remember(list, p);
assert.deepEqual(list.map((p) => p.account ?? p.name), ["a1", "a2", "PowerShell"], "newest first, each once");
for (let i = 0; i < 20; i++) list = remember(list, { name: `t${i}`, cmd: [] });
assert.equal(list.length, 8, "only the newest are kept");
console.log("picks ok");
