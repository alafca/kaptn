// usage: node app/src/diff.check.ts
import assert from "node:assert";
import { hunkPatch, message, original, parseDiff, where } from "./diff.ts";

const text = `diff --git a/app/x.ts b/app/x.ts
index 1111111..2222222 100644
--- a/app/x.ts
+++ b/app/x.ts
@@ -10,3 +10,4 @@ function f() {
 keep
-old line
+new line
+added
 tail
diff --git a/new file.md b/new file.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new file.md\t
@@ -0,0 +1 @@
+hello
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/a.png b/a.png
Binary files a/a.png and b/a.png differ
diff --git a/old.ts b/renamed.ts
similarity index 100%
rename from old.ts
rename to renamed.ts`;

const [x, added, gone, png, moved] = parseDiff(text);
assert.deepEqual(
  x.hunks[0].lines.map((l) => [l.kind, l.old, l.new]),
  [
    ["ctx", 10, 10],
    ["del", 11, undefined],
    ["add", undefined, 11],
    ["add", undefined, 12],
    ["ctx", 12, 13],
  ],
  "each line's numbers in the old and the new file",
);
assert.equal(x.adds, 2);
assert.equal(x.dels, 1);
assert.equal(added.path, "new file.md", "a name with a space");
assert.equal(added.status, "added");
assert.equal(gone.path, "gone.txt");
assert.equal(gone.status, "deleted");
assert.ok(png.binary && !png.hunks.length);
assert.deepEqual([moved.status, moved.from, moved.path], ["renamed", "old.ts", "renamed.ts"]);
assert.equal(parseDiff("").length, 0);

const del = x.hunks[0].lines[1];
const add = x.hunks[0].lines[2];
assert.equal(where({ path: "app/x.ts", line: add, text: "" }), "app/x.ts:11");
assert.equal(where({ path: "app/x.ts", line: del, text: "" }), "app/x.ts, the removed line 11");
assert.equal(
  message([
    { path: "app/x.ts", line: add, text: "Why not a const?" },
    { path: "app/x.ts", line: del, text: "Keep this.\nIt's used elsewhere." },
  ]),
  "I reviewed your changes. Please address these comments:\n\n1. app/x.ts:11: `new line`\n   Why not a const?\n\n2. app/x.ts, the removed line 11: `old line`\n   Keep this.\n   It's used elsewhere.",
);
// A comment on a range of lines (the Changes pane's): where it is reads start-end.
assert.equal(where({ path: "src/a.ts", line: { kind: "ctx", text: "x", new: 3 }, end: 5, text: "" }), "src/a.ts:3-5");
assert.equal(where({ path: "src/a.ts", line: { kind: "ctx", text: "x", new: 3 }, end: 3, text: "" }), "src/a.ts:3");

// The file as it was, from it now and its diff (what a diff view shows beside it).
const now = "keep\nnew line\nadded\ntail\n";
const hunk = { header: "@@ -1,3 +1,4 @@", lines: x.hunks[0].lines.map((l) => ({ ...l, old: l.old && l.old - 9, new: l.new && l.new - 9 })) };
assert.equal(original(now, [hunk]), "keep\nold line\ntail\n");
assert.equal(original("hello\n", added.hunks), "", "an added file was nothing");
assert.equal(original(now, []), now, "no hunks: as it is");

// One hunk of a file, as `git apply` takes it: the file's header, then that hunk.
const two = `diff --git a/a.txt b/a.txt
index 1..2 100644
--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,2 @@
-one
+ONE
 two
@@ -9,2 +9,2 @@ x
 nine
-ten
+TEN
diff --git a/b.txt b/b.txt
--- a/b.txt
+++ b/b.txt
@@ -1 +1 @@
-b
+B`;
assert.equal(hunkPatch(two, "a.txt", 1), "diff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -9,2 +9,2 @@ x\n nine\n-ten\n+TEN\n");
assert.equal(hunkPatch(two, "b.txt", 0), "diff --git a/b.txt b/b.txt\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-b\n+B\n");
console.log("diff ok");
