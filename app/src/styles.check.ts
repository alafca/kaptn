// Font sizes, spacing and corner radii come from the scales in main.css (:root), never raw values,
// so the type and the rhythm stay one system. Negative margins (optical nudges) and 0 are allowed.
// usage: node app/src/styles.check.ts
import assert from "node:assert";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("main.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = css.replace(/:root\s*{[^}]*}/, ""); // the scales themselves
const raw = [...rules.matchAll(/(font-size|font|padding[\w-]*|margin[\w-]*|gap):([^;}]*)/g)]
  .filter(([, prop, value]) => (prop === "font" ? /\d+px\s*[/ ]/.test(value) : /(^|[\s(])\d*[1-9]\d*(px|rem|em)\b/.test(value)))
  .map(([decl]) => decl.trim());
assert.deepEqual(raw, [], "use var(--text-*) / var(--sp-*)");
const radii = [...rules.matchAll(/(?<![-\w])border-radius:([^;}]*)/g)].map(([d, v]) => [d, v.trim()]).filter(([, v]) => !/^(0|50%|var\(--radius(-\w+)?\))$/.test(v));
assert.deepEqual(radii, [], "use var(--radius*) (or 0, 50%)");
console.log("styles ok");
