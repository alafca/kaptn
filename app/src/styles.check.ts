// Font sizes and spacing come from the scales in main.css (:root), never raw values, so the type
// and the rhythm stay one system. Negative margins (optical nudges) and 0 are allowed.
// usage: node app/src/styles.check.ts
import assert from "node:assert";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("main.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = css.replace(/:root\s*{[^}]*}/, ""); // the scales themselves
const raw = [...rules.matchAll(/(font-size|font|padding[\w-]*|margin[\w-]*|gap):([^;}]*)/g)]
  .filter(([, prop, value]) => (prop === "font" ? /\d+px\s*[/ ]/.test(value) : /(^|[\s(])\d*[1-9]\d*(px|rem|em)\b/.test(value)))
  .map(([decl]) => decl.trim());
assert.deepEqual(raw, [], "use var(--text-*) / var(--sp-*)");
console.log("styles ok");
