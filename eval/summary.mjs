// The evaluation's results as a table: per task and mode, passes out of runs, time, tokens; then the
// totals. Runs cut short by a usage limit are left out (and counted).
//   node eval/summary.mjs [--md]
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dirname, "results");
// A run scored again (`rescore`: the first scoring was wrong, and why) counts as scored again.
const runs = readdirSync(dir)
  .filter((f) => /-\d+\.json$/.test(f))
  .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
  .map((r) => (r.rescore ? { ...r, pass: r.rescore.pass } : r));
const valid = runs.filter((r) => !r.limited);
const md = process.argv.includes("--md");
const M = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n));
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
};
const cell = (rs) => {
  if (!rs.length) return { text: "-", pass: 0, n: 0 };
  const pass = rs.filter((r) => r.pass).length;
  const claudeIn = mean(rs.map((r) => r.claude.input + r.claude.cache_read + r.claude.cache_write));
  const claudeOut = mean(rs.map((r) => r.claude.output));
  const codex = mean(rs.map((r) => r.codex.input + r.codex.cached + r.codex.output));
  const text = `${pass}/${rs.length} pass, ${median(rs.map((r) => r.minutes)).toFixed(1)} min, Claude ${M(claudeIn)}/${M(claudeOut)}${codex ? `, Codex ${M(codex)}` : ""}`;
  return { text, pass, n: rs.length, minutes: rs.map((r) => r.minutes), claudeIn, claudeOut, codex };
};

const tasks = [...new Set(valid.map((r) => r.task))].sort();
const rows = tasks.map((t) => [t, cell(valid.filter((r) => r.task === t && r.mode === "single")), cell(valid.filter((r) => r.task === t && r.mode === "flow"))]);
if (md) {
  console.log("| Task | One agent | Flow |\n|------|-----------|------|");
  for (const [t, s, f] of rows) console.log(`| ${t} | ${s.text} | ${f.text} |`);
} else for (const [t, s, f] of rows) console.log(`${t.padEnd(11)} single: ${s.text.padEnd(50)} flow: ${f.text}`);

const all = (m) => valid.filter((r) => r.mode === m);
const sum = (m) => {
  const rs = all(m);
  return { pass: rs.filter((r) => r.pass).length, n: rs.length, minutes: rs.reduce((a, r) => a + r.minutes, 0), claude: rs.reduce((a, r) => a + r.claude.input + r.claude.cache_read + r.claude.cache_write, 0), out: rs.reduce((a, r) => a + r.claude.output, 0), codex: rs.reduce((a, r) => a + r.codex.input + r.codex.cached + r.codex.output, 0) };
};
const [s, f] = [sum("single"), sum("flow")];
console.log(`\nIn all: one agent ${s.pass}/${s.n} pass, ${s.minutes.toFixed(0)} min, Claude ${M(s.claude)} in / ${M(s.out)} out`);
console.log(`        flow      ${f.pass}/${f.n} pass, ${f.minutes.toFixed(0)} min, Claude ${M(f.claude)} in / ${M(f.out)} out, Codex ${M(f.codex)}`);
// Where they differ, task by task (a run of each mode paired by rep).
const both = tasks.map((t) => {
  const p = (m) => valid.filter((r) => r.task === t && r.mode === m && r.pass).length / Math.max(1, valid.filter((r) => r.task === t && r.mode === m).length);
  return [t, p("single"), p("flow")];
});
console.log(`Flow better on ${both.filter(([, a, b]) => b > a).map(([t]) => t).join(", ") || "none"}; worse on ${both.filter(([, a, b]) => b < a).map(([t]) => t).join(", ") || "none"}.`);
const limited = runs.length - valid.length;
if (limited) console.log(`${limited} run(s) cut short by a usage limit, left out.`);
const interventions = valid.reduce((a, r) => a + r.interventions, 0);
console.log(`Interventions: ${interventions}; trust questions answered: ${valid.reduce((a, r) => a + r.trust, 0)}.`);
