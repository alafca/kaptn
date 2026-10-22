// Every theme keeps its text readable: each text-like color against every surface it sits on.
// usage: node app/src/themes.check.ts
import assert from "node:assert";
import { contrast, MIN_CONTRAST, MIN_EDGE_CONTRAST, SURFACES, THEMES } from "./themes.ts";

const TEXT = ["text", "muted", "accent", "danger", "warning", "success", "stateWorking", "stateNeeds", "stateDone"] as const;
// [foreground, background, minimum] pairs beyond text on the surfaces.
const PAIRS = [
  ["onAccent", "accent", MIN_CONTRAST], // primary buttons
  ["onDanger", "danger", MIN_CONTRAST], // danger buttons
  ["text", "dangerSubtle", MIN_CONTRAST], // error toasts
  ["text", "warningSubtle", MIN_CONTRAST],
  ["text", "successSubtle", MIN_CONTRAST], // added lines
  ["danger", "dangerSubtle", MIN_CONTRAST], // a danger menu item, hovered
  ["borderStrong", "bg", MIN_EDGE_CONTRAST], // field edges
  ["borderStrong", "panel", MIN_EDGE_CONTRAST],
  // code in the Captain's answers, on its block
  ["codeKeyword", "surfaceSunken", MIN_CONTRAST],
  ["codeString", "surfaceSunken", MIN_CONTRAST],
  ["codeNumber", "surfaceSunken", MIN_CONTRAST],
  ["codeComment", "surfaceSunken", MIN_CONTRAST],
] as const;
const failures = THEMES.flatMap((t) => [
  ...TEXT.flatMap((role) => SURFACES.map((surface) => [role, surface, MIN_CONTRAST] as const)),
  ...PAIRS,
].map(([fg, bg, min]) => ({ fg, bg, min, ratio: contrast(t.ui[fg], t.ui[bg]) }))
  .filter((p) => p.ratio < p.min)
  .map((p) => `${t.id}: ${p.fg} on ${p.bg} is ${p.ratio.toFixed(2)}:1 (needs ${p.min})`));
assert.deepEqual(failures, [], "contrast too low");
console.log(`themes ok (${THEMES.length})`);
