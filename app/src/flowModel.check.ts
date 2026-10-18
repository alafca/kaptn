// usage: node app/src/flowModel.check.ts
import assert from "node:assert";
import { addFloating, addNode, ancestors, blank, ENTRY, firsts, freshId, link, links, newNode, positions, relink, removeNode, rename, retype, unlink, whyNot, type Flow } from "./flowModel.ts";

const ids = (f: Flow) => links(f).map((l) => `${l.kind}:${l.from}>${l.to}`).sort();

// The user's: a decider routes to a coder of each agent, or the exit; each coder loops back to it.
let f: Flow = blank("claude");
f = rename(f, "agent", "decider");
for (const k of ["agent", "agent", "exit"] as const) f = addFloating(f, k, "decider", "claude").flow;
assert.deepEqual(firsts(f).map((n) => n.id), ["decider"], "a new step floats: only the entry's starts");
for (const to of ["agent", "agent-2", "done"]) f = link(f, { from: "decider", to, kind: "route" });
f = link(f, { from: "agent", to: "decider", kind: "loop" });
f = link(f, { from: "agent-2", to: "decider", kind: "loop" });
assert.deepEqual(ids(f), ["loop:agent-2>decider", "loop:agent>decider", "route:decider>agent", "route:decider>agent-2", "route:decider>done", "then:entry>decider"]);
assert.ok(ancestors(f, "done").has("decider"));

// What can't be linked says why, and changes nothing.
assert.equal(link(f, { from: "agent", to: "decider", kind: "then" }), f, "a circle");
assert.match(whyNot(f, { from: "agent", to: "decider", kind: "then" })!, /circle/);
assert.match(whyNot(f, { from: "done", to: "agent", kind: "then" })!, /exit/);
assert.match(whyNot(f, { from: ENTRY, to: "agent", kind: "route" })!, /entry/);
assert.match(whyNot(f, { from: "decider", to: "agent", kind: "then" })!, /already/);
const check = addNode(f, newNode(f, "check", [0, 0]));
assert.match(whyNot(check, { from: "tests", to: "agent", kind: "route" })!, /only an agent/);

// Another kind, other ends, gone.
const approved = relink(f, { from: "decider", to: "done", kind: "route" }, { from: "decider", to: "done", kind: "approved" });
assert.deepEqual(approved.node!.find((n) => n.id === "done")!.if_approved, ["decider"]);
assert.equal(approved.node!.find((n) => n.id === "done")!.route_from, undefined);
const moved = relink(f, { from: "agent", to: "decider", kind: "loop" }, { from: "agent-2", to: "decider", kind: "loop" });
assert.equal(moved, f, "a link moved onto one there is: refused");
assert.deepEqual(unlink(f, { from: "agent", to: "decider", kind: "loop" }).node!.find((n) => n.id === "agent")!.rounds, undefined, "no loop, no rounds");

// A rename follows everywhere; a removed node takes its links along.
const renamed = rename(f, "agent", "claude-coder");
assert.ok(ids(renamed).includes("route:decider>claude-coder") && ids(renamed).includes("loop:claude-coder>decider"));
assert.equal(rename(f, "agent", ENTRY), f, "the entry's name is taken");
assert.ok(!ids(removeNode(f, "decider")).some((l) => l.includes("decider")), "nothing points at a removed node");

// Another kind: its links in kept; an exit leads nowhere, and only an agent routes.
const asExit = retype(f, "agent", "exit", "claude");
assert.ok(!links(asExit).some((l) => l.from === "agent"), "an exit leads nowhere");
const asCheck = retype(f, "decider", "check", "claude");
assert.ok(!links(asCheck).some((l) => l.kind === "route"), "a check doesn't choose routes");
assert.deepEqual(asCheck.node!.find((n) => n.id === "decider")!.after, [ENTRY]);

assert.equal(freshId(f, "checkpoint"), "human");
const at = positions(f);
assert.ok(at.get("agent")![0] > at.get("decider")![0], "a floating step is drawn beside the one it was added by");
assert.deepEqual(positions({ node: [{ id: "a", at: [5, 6] }] }).get("a"), [5, 6], "where it was put");

console.log("flow model ok");
