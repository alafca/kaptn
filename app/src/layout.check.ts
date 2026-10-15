// usage: node app/src/layout.check.ts
import assert from "node:assert";
import { leaves, prune, remove, setRatio, split, type Layout } from "./layout.ts";

let t = split(null, undefined, "row", 1);
t = split(t, 1, "row", 2);
t = split(t, 2, "col", 3);
assert.deepEqual(leaves(t), [1, 2, 3]);
assert.deepEqual(remove(t, 2), { dir: "row", ratio: 0.5, a: { pane: 1 }, b: { pane: 3 } });
assert.deepEqual(leaves(remove(remove(t, 1), 3)), [2]);
assert.equal(remove({ pane: 1 }, 1), null);
const r = setRatio(t, "b", 0.99);
assert.equal("dir" in r && "dir" in r.b && r.b.ratio, 0.9);

const l: Layout = { project: "p", projects: [{ id: "p", name: "p", path: "", tab: "t", tabs: [{ id: "t", name: "1", root: t, focus: 2 }] }] };
const pruned = prune(l, new Set([1, 3]));
assert.deepEqual(leaves(pruned.projects[0].tabs[0].root), [1, 3]);
assert.equal(pruned.projects[0].tabs[0].focus, 1);
console.log("layout ok");
