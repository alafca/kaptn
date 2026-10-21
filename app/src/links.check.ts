// usage: node app/src/links.check.ts
import assert from "node:assert";
import { findLinks } from "./links.ts";

const found = (s: string) => findLinks(s).map((l) => l.text);
assert.deepEqual(found("see https://example.com/a?b=1. Then"), ["https://example.com/a?b=1"]);
assert.deepEqual(found(String.raw`Wrote C:\Users\me\app\src\x.ts and kaptn/src/links.rs:12:3.`), [String.raw`C:\Users\me\app\src\x.ts`, "kaptn/src/links.rs:12:3"]);
assert.deepEqual(found("at ./src/x.ts(12,3) in ~/code/kaptn"), ["./src/x.ts(12,3)", "~/code/kaptn"]);
assert.deepEqual(found("(app/src/App.tsx) and /usr/bin"), ["app/src/App.tsx", "/usr/bin"]);
assert.deepEqual(found("on 10/21, 3/4 of it, a.b"), [], "dates, fractions, no folder: not paths");
assert.deepEqual(found("C:\\Windows"), ["C:\\Windows"]);
assert.deepEqual(findLinks("ab café/x.md").map((l) => l.index), [3]);
console.log("links ok");
