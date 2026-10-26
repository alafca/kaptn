// usage: node app/src/phone/screen.check.ts
import assert from "node:assert";
import { fit, menu, moves } from "./screen.ts";

assert.equal(fit("hello      "), "hello", "padding at the end goes");
assert.equal(fit("│ > fix the tests                          │"), "│ > fix the tests │", "and inside a box's edge");
assert.equal(fit("╭──────────────────────╮"), null, "a border is a rule");
assert.equal(fit("  ────────────────  "), null);
assert.equal(fit("a - b"), "a - b", "dashes in text stay");
assert.equal(fit(""), "");

// A permission prompt, as Claude Code draws it (the third option highlighted).
const asking = `Bash command
  npm test
Do you want to proceed?
  1. Yes
  2. Yes, and don't ask again for npm test commands
❯ 3. No, and tell Claude what to do differently (esc)`;
assert.deepEqual(menu(asking), { options: ["Yes", "Yes, and don't ask again for npm test commands", "No, and tell Claude what to do differently (esc)"], at: 2 });
// A question with descriptions under its options, in a box, after an earlier numbered list.
const question = `Steps: 1. read 2. fix
1. Read the code
2. Fix it
│ Which database?            │
│ ❯ 1. Postgres              │
│      The one in prod       │
│   2. SQLite                │
│   3. Type something.       │`;
assert.deepEqual(menu(question), { options: ["Postgres", "SQLite", "Type something."], at: 0 });
assert.equal(menu("1. only one"), null, "one option isn't a menu");
assert.equal(menu("no menu here"), null);
assert.equal(menu("I'll do it in two steps:\n1. read the code\n2. fix it"), null, "a list it wrote, nothing highlighted");
assert.equal(menu("❯ 1. Yes\n  2. No" + "\nmore output".repeat(20)), null, "a menu long gone up the screen");
assert.equal(moves(0, 2), "\u001b[B\u001b[B", "down twice");
assert.equal(moves(2, 0), "\u001b[A\u001b[A");
assert.equal(moves(1, 1), "");
