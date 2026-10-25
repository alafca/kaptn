// usage: node app/src/phone/screen.check.ts
import assert from "node:assert";
import { fit } from "./screen.ts";

assert.equal(fit("hello      "), "hello", "padding at the end goes");
assert.equal(fit("│ > fix the tests                          │"), "│ > fix the tests │", "and inside a box's edge");
assert.equal(fit("╭──────────────────────╮"), null, "a border is a rule");
assert.equal(fit("  ────────────────  "), null);
assert.equal(fit("a - b"), "a - b", "dashes in text stay");
assert.equal(fit(""), "");
