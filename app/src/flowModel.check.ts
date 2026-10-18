// usage: node app/src/flowModel.check.ts
import assert from "node:assert";
import { addNode, ancestors, connect, disconnect, firsts, freshId, loop, newNode, positions, removeNode, rename, unloop, type Flow } from "./flowModel.ts";

let f: Flow = { name: "x", node: [{ id: "implement", agent: "claude", task: "{input}" }] };
f = addNode(f, newNode(f, "agent", [0, 0], "codex"));
assert.equal(f.node![1].id, "agent");
f = rename(f, "agent", "review");
f = connect(f, "implement", "review");
f = addNode(f, newNode(f, "check", [0, 0]));
f = connect(f, "implement", "tests");
f = addNode(f, { id: "fix", agent: "claude", pane: "implement", task: "fix" });
f = connect(f, "review", "fix");
f = connect(f, "tests", "fix");
assert.deepEqual([...ancestors(f, "fix")].sort(), ["implement", "review", "tests"]);
assert.equal(connect(f, "fix", "implement"), f, "a circle is refused");
assert.equal(connect(f, "fix", "fix"), f);

f = loop(f, "fix", "review", 3);
assert.deepEqual([f.node!.find((n) => n.id === "fix")!.again, f.node!.find((n) => n.id === "fix")!.rounds], [["review"], 3]);
assert.equal(loop(f, "review", "fix"), f, "a loop goes back to an earlier node");
f = rename(f, "review", "review-codex");
const fix = f.node!.find((n) => n.id === "fix")!;
assert.deepEqual([fix.after, fix.again], [["review-codex", "tests"], ["review-codex"]], "a rename follows everywhere");
assert.equal(rename(f, "tests", "implement"), f, "a taken name is refused");
assert.equal(rename(f, "tests", "has space"), f);

const without = removeNode(f, "implement");
assert.ok(without.node!.every((n) => !n.after?.includes("implement") && n.pane !== "implement"), "nothing points at a removed node");
assert.equal(freshId(f, "check"), "tests-2");
assert.deepEqual(firsts(f).map((n) => n.id), ["implement"]);
assert.deepEqual(disconnect(f, "tests", "fix").node!.find((n) => n.id === "fix")!.after, ["review-codex"]);
const lone = disconnect(connect({ node: [{ id: "a" }, { id: "b", when: "rejected" }] }, "a", "b"), "a", "b").node![1];
assert.deepEqual([lone.after, lone.when], [undefined, undefined], "coming after nothing, it has no condition left");
assert.equal(unloop(f, "fix", "review-codex").node!.find((n) => n.id === "fix")!.rounds, undefined, "no loop, no rounds");

const at = positions(f);
assert.ok(at.get("fix")![0] > at.get("review-codex")![0], "a node is drawn right of what it comes after");
assert.deepEqual(positions({ node: [{ id: "a", at: [5, 6] }] }).get("a"), [5, 6], "where it was put");

console.log("flow model ok");
