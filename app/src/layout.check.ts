// usage: node app/src/layout.check.ts
import assert from "node:assert";
import { isHome, shortPath } from "./format.ts";
import { activeTab, basename, sameDir, within, cyclePane, cycleTab, focused, mapTab, cycleWorkspace, keepView, leaves, mergeTab, move, namePane, place, placeNew, remove, reveal, setRatio, shellQuote, split, swap, unplaced, withoutTab, withoutWorkspace, type Layout } from "./layout.ts";

let t = split(null, undefined, "row", 1);
t = split(t, 1, "row", 2);
t = split(t, 2, "col", 3);
assert.deepEqual(leaves(t), [1, 2, 3]);
assert.deepEqual(remove(t, 2), { dir: "row", ratio: 0.5, a: { pane: 1 }, b: { pane: 3 } });
assert.deepEqual(leaves(remove(remove(t, 1), 3)), [2]);
assert.equal(remove({ pane: 1 }, 1), null);
const r = setRatio(t, "b", 0.99);
assert.equal("dir" in r && "dir" in r.b && r.b.ratio, 0.9);

assert.equal(basename("C:\\Users\\me\\kaptn"), "kaptn");
assert.ok(sameDir("C:\\Users\\Me\\kaptn\\", "c:/users/me/kaptn"), "case, slashes, a trailing one");
assert.ok(within("C:\\w\\kaptn\\app", "C:\\w\\kaptn") && within("C:\\w\\kaptn", "c:/w/kaptn/"));
assert.ok(!within("C:\\w\\kaptn-2", "C:\\w\\kaptn"), "a sibling whose name starts the same");
assert.ok(!within("C:\\w", "C:\\w\\kaptn"), "above it");
assert.equal(basename("/home/me/src/"), "src");
assert.equal(shortPath("C:\\Users\\me\\kaptn"), "~\\kaptn");
assert.equal(shortPath("/home/me"), "~");
assert.ok(isHome("C:\\Users\\me") && isHome("C:\\Users\\me\\") && isHome("/home/me"));
assert.ok(!isHome("C:\\Users\\me\\kaptn") && !isHome("C:\\w"));
assert.equal(shortPath("C:\\Users\\me\\AppData\\Local\\Temp\\kaptn-e2e-abc\\flow-folder"), "~\\…\\Local\\Temp\\kaptn-e2e-abc\\flow-folder");
assert.equal(shortPath("/srv/a-very-long-folder-name/another-long-one/and-the-project", 30), "/…/and-the-project");
assert.equal(shortPath("D:\\x\\" + "n".repeat(50)), "D:\\…\\" + "n".repeat(50));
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
// Another window switched tab and focus and added a pane: this one keeps looking where it was.
const mine: Layout = { workspace: "w", workspaces: [{ id: "w", path: "", tab: "t1", tabs: [{ id: "t1", root: t, focus: 2 }, { id: "t2", root: { pane: 4 }, focus: 4 }] }] };
const theirs: Layout = { workspace: "w", workspaces: [{ id: "w", path: "", tab: "t2", tabs: [{ id: "t1", root: split(t, 3, "row", 5), focus: 1 }, { id: "t2", root: { pane: 4 }, focus: 4 }] }] };
const seen = keepView(theirs, mine);
assert.deepEqual([seen.workspaces[0].tab, seen.workspaces[0].tabs[0].focus], ["t1", 2]);
assert.deepEqual(leaves(seen.workspaces[0].tabs[0].root), [1, 2, 3, 5], "the new pane shows");
const gone = keepView({ ...theirs, workspaces: [{ ...theirs.workspaces[0], tabs: [{ id: "t2", root: { pane: 4 }, focus: 4 }] }] }, mine);
assert.equal(gone.workspaces[0].tab, "t2", "a tab that's gone gives way");
assert.equal(keepView(theirs, null), theirs, "the first layout is taken as is");
// A tab dragged onto a pane of another: its panes go beside that pane, and the tab goes.
const merged = mergeTab(mine, "t2", "t1", { pane: 3, side: "left" }).workspaces[0];
assert.deepEqual([merged.tabs.length, merged.tab, merged.tabs[0].focus], [1, "t1", 4]);
assert.deepEqual(leaves(merged.tabs[0].root), [1, 2, 4, 3]);
assert.equal(mergeTab(mine, "t1", "t1", { pane: 1, side: "left" }), mine, "not into itself");
assert.equal(mergeTab(mine, "t2", "t1", { pane: 99, side: "left" }), mine, "a pane that's gone changes nothing");
assert.deepEqual(leaves(mergeTab(mine, "t2", "t1").workspaces[0].tabs[0].root), [1, 2, 3, 4], "no pane named: right of them all");
const withEmpty = { ...mine, workspaces: [{ ...mine.workspaces[0], tabs: [{ id: "t1", root: null }, mine.workspaces[0].tabs[1]] }] };
assert.deepEqual(mergeTab(withEmpty, "t2", "t1").workspaces[0].tabs, [{ id: "t1", root: { pane: 4 }, focus: 4 }], "an empty tab: it fills it");
const unfocused = { ...mine, workspaces: [{ ...mine.workspaces[0], tabs: [{ id: "t1", root: t }, mine.workspaces[0].tabs[1]] }] };
assert.equal(mergeTab(unfocused, "t1", "t2", { pane: 4, side: "right" }).workspaces[0].tabs[0].focus, 1, "no focus: its first pane's");
const shown = reveal(mine, 4);
assert.deepEqual([shown.workspace, shown.workspaces[0].tab, shown.workspaces[0].tabs[1].focus], ["w", "t2", 4], "a pane in another tab comes into view");
assert.equal(reveal(mine, 99), mine, "a pane that isn't there changes nothing");
// The window's edits.
const one: Layout = { workspace: "w", workspaces: [{ id: "w", path: "", tab: "t1", tabs: [{ id: "t1", root: { pane: 1 }, focus: 1 }] }] };
assert.deepEqual(leaves(placeNew(one, 2, "right").workspaces[0].tabs[0].root), [1, 2], "split off the focused pane");
assert.equal(placeNew(one, 2, "tab").workspaces[0].tabs.length, 2, "a pane in a tab of its own");
const emptied = withoutTab(one, "w", "t1").workspaces[0];
assert.deepEqual([emptied.tabs.length, emptied.tabs[0].root, emptied.tab], [1, null, emptied.tabs[0].id], "the last tab leaves an empty one");
assert.equal(withoutWorkspace(one, "w").workspaces.length, 1, "the last workspace leaves an empty one");
const two = { ...one, workspaces: [...one.workspaces, { id: "v", path: "", tab: "u", tabs: [{ id: "u", root: null }] }] };
assert.equal(cycleWorkspace(two, 1).workspace, "v");
assert.equal(cycleWorkspace(two, -1).workspace, "v", "round");
assert.equal(cycleTab(placeNew(one, 2, "tab"), 1).workspaces[0].tab, "t1", "round, from the new tab");
{
  const three = placeNew(placeNew(one, 2, "right"), 3, "down");
  const ids = leaves(activeTab(three.workspaces[0]).root);
  const at = (i: number) => mapTab(three, (t) => ({ ...t, focus: ids[i] }));
  assert.deepEqual([focused(cyclePane(at(2), 1)), focused(cyclePane(at(2), -1))], [ids[0], ids[1]], "the next pane round, the one before");
  assert.equal(focused(cyclePane(at(0), -1)), ids[2], "back from the first: round to the last");
}
assert.deepEqual(namePane(namePane(one, "1", "build"), "1").names, {}, "an empty name gives the automatic one back");
{
  // "here" fills an empty tab, and never drops the panes of one that has some (the user moved on
  // while the pane started).
  const empty = { workspace: "w", workspaces: [{ id: "w", path: "", tab: "t", tabs: [{ id: "t", root: null }] }] } as unknown as Layout;
  const first = placeNew(empty, 1, "here");
  assert.deepEqual(leaves(first.workspaces[0].tabs[0].root), [1]);
  assert.deepEqual(leaves(placeNew(first, 2, "here").workspaces[0].tabs[0].root), [1, 2], "beside, not instead");
}
console.log("layout ok");

// The Captain's agents: in no workspace and started by a chat; an older one in a tab stays a pane there.
{
  const l: Layout = { workspace: "w", workspaces: [{ id: "w", path: "", tab: "t", tabs: [{ id: "t", root: { pane: 1 } }] }] };
  assert.deepEqual(unplaced(l, { 1: { thread: 5 }, 2: { thread: 5 }, 3: {} }), { captains: [2], rest: [3] });
}
