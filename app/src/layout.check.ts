// usage: node app/src/layout.check.ts
import assert from "node:assert";
import { basename, followCd, leaves, placeNew, move, place, prune, remove, setRatio, shellQuote, split, swap, type Layout } from "./layout.ts";

let t = split(null, undefined, "row", 1);
t = split(t, 1, "row", 2);
t = split(t, 2, "col", 3);
assert.deepEqual(leaves(t), [1, 2, 3]);
assert.deepEqual(remove(t, 2), { dir: "row", ratio: 0.5, a: { pane: 1 }, b: { pane: 3 } });
assert.deepEqual(leaves(remove(remove(t, 1), 3)), [2]);
assert.equal(remove({ pane: 1 }, 1), null);
const r = setRatio(t, "b", 0.99);
assert.equal("dir" in r && "dir" in r.b && r.b.ratio, 0.9);

const l: Layout = { workspace: "p", workspaces: [{ id: "p", path: "", tab: "t", tabs: [{ id: "t", root: t, focus: 2 }] }] };
const pruned = prune(l, new Set([1, 3]));
assert.deepEqual(leaves(pruned.workspaces[0].tabs[0].root), [1, 3]);
assert.equal(pruned.workspaces[0].tabs[0].focus, 1);
assert.equal(followCd(l, 2, "C:\work").workspaces[0].path, "C:\work", "a cd in the focused pane moves the workspace");
assert.equal(followCd(l, 1, "C:\work"), l, "other panes don't");
// t = row(1, col(2, 3)): a pane started from pane 3 goes beside it; from nowhere, into a new tab.
assert.deepEqual(leaves(placeNew(l, 9, 3).workspaces[0].tabs[0].root), [1, 2, 3, 9]);
assert.equal(placeNew(l, 9, 3).workspaces[0].tabs[0].focus, 2, "focus stays");
assert.equal(placeNew(l, 9).workspaces[0].tabs.length, 2);
const once = placeNew(l, 9, 3);
assert.equal(placeNew(once, 9, 3), once, "placing twice is a no-op");
assert.equal(basename("C:\\Users\\me\\kaptn"), "kaptn");
assert.equal(basename("/home/me/src/"), "src");
// t = row(1, col(2, 3))
assert.deepEqual(leaves(swap(t, 1, 3)), [3, 2, 1]);
assert.deepEqual(place(t, 1, 3, "bottom"), { dir: "col", ratio: 0.5, a: { pane: 2 }, b: { dir: "col", ratio: 0.5, a: { pane: 3 }, b: { pane: 1 } } });
assert.deepEqual(leaves(place(t, 3, 1, "left")), [3, 1, 2]);
assert.equal(place(t, 2, 2, "left"), t, "dropping on itself changes nothing");
assert.deepEqual(move(["a", "b", "c", "d"], 0, 2), ["b", "c", "a", "d"]);
assert.deepEqual(move(["a", "b", "c", "d"], 3, 0), ["d", "a", "b", "c"]);
assert.equal(shellQuote("C:\\Users\\me\\a.png", true), "C:\\Users\\me\\a.png");
assert.equal(shellQuote("C:\\x\\$(calc) it's.png", true), "'C:\\x\\$(calc) it''s.png'", "nothing expands in PowerShell");
assert.equal(shellQuote("C:\\x\\a’b.png", true), "'C:\\x\\a’’b.png'");
assert.equal(shellQuote("/tmp/it's here.png", false), "'/tmp/it'\\''s here.png'");
console.log("layout ok");
