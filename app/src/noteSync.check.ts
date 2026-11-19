// usage: node app/src/noteSync.check.ts
import assert from "node:assert";
import { fresh, going, landed, news } from "./noteSync.ts";

// The note says "x"; the user types "xa", which is saved.
let s = going(fresh("x"), "xa", "x");
assert.ok(!news(s, "y", false), "nothing shown while a save is on its way");
// Its reply comes before the window has the daemon's echo: still "x", which isn't news (the flicker).
s = { ...s, flying: 0 };
assert.ok(!landed(s, "x", false), "the text from before the save isn't put back");
// The echo comes after, and an older save's late: neither is news.
assert.ok(!news(s, "xa", false), "its own save, coming back");
s = going(s, "xab", "xa");
s = { ...s, flying: 0 };
assert.ok(!news(s, "xa", false) && !news(s, "xab", false), "older saves' echoes, however late");
// An agent wrote meanwhile (`kaptn note`): shown once the save landed, and when it comes later.
assert.ok(landed(s, "xab\nfrom an agent", false), "an agent's text, come while the save was on its way");
assert.ok(news(s, "xab\nagain", false), "an agent's text, come after");
assert.ok(!news(s, "xab\nagain", true), "not while the user's next save is still to go");
// Only the latest saves are kept.
for (let i = 0; i < 30; i++) s = going(s, `t${i}`, null);
assert.equal(s.mine.length, 20);
console.log("noteSync ok");
