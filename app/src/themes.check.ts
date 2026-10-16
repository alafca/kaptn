// Every theme keeps its text readable: each text-like color against both surfaces it sits on.
// usage: node app/src/themes.check.ts
import assert from "node:assert";
import { contrast, MIN_CONTRAST, THEMES } from "./themes.ts";

const TEXT = ["text", "muted", "focus", "danger", "warning", "success"] as const;
const failures = THEMES.flatMap((t) =>
  TEXT.flatMap((role) =>
    (["bg", "panel"] as const)
      .map((surface) => ({ surface, ratio: contrast(t.ui[role], t.ui[surface]) }))
      .filter((p) => p.ratio < MIN_CONTRAST)
      .map((p) => `${t.id}: ${role} on ${p.surface} is ${p.ratio.toFixed(2)}:1`),
  ),
);
assert.deepEqual(failures, [], `below ${MIN_CONTRAST}:1`);
// The selected settings tab draws bg-colored text on the focus color.
for (const t of THEMES) assert.ok(contrast(t.ui.bg, t.ui.focus) >= MIN_CONTRAST, `${t.id}: bg on focus`);
console.log(`themes ok (${THEMES.length})`);
