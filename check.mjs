// Every check, in one command. Run before committing.
//   node check.mjs         lint, types, unit tests, daemon smoke test
//   node check.mjs --e2e   …plus the end-to-end UI test, in each edition (starts an isolated app; a few minutes)
// Builds go to target/test, so a running kaptn (daemon or app) never blocks them. Everything runs as the
// dev edition (KAPTN_DEV_EDITION: every feature, so every test); lint, unit tests and types also run
// as the public one.
import { execSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL(".", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
const env = { ...process.env, CARGO_TARGET_DIR: join(root, "target", "test"), KAPTN_DEV_EDITION: "1" };
const pub = { KAPTN_DEV_EDITION: "" };
const smokeState = mkdtempSync(join(tmpdir(), "kaptn-smoke-"));
const flowsState = mkdtempSync(join(tmpdir(), "kaptn-flows-state-"));
const steps = [
  // First: the daemon builds it in (kaptn/build.rs), for every step after that builds kaptn.
  ["phone page", "pnpm build:phone", join(root, "app")],
  ["rust lint", "cargo clippy -q --workspace --all-targets -- -D warnings", root],
  ["rust tests", "cargo test -q -p kaptn", root],
  ["types", "pnpm exec tsc --noEmit -p .", join(root, "app")],
  ["rust lint (public)", "cargo clippy -q -p kaptn --all-targets -- -D warnings", root, pub],
  ["rust tests (public)", "cargo test -q -p kaptn", root, pub],
  ["window build (public)", `pnpm exec vite build --outDir "${join(root, "target", "test", "public-window")}" --emptyOutDir`, join(root, "app"), pub],
  ["ui lint", "pnpm exec eslint .", join(root, "app")],
  ...globSync("src/**/*.check.ts", { cwd: join(root, "app") }).map((f) => [f, `node ${f}`, join(root, "app")]),
  ["build", "cargo build -q --workspace --bin kaptn", root],
  ["daemon smoke", "node kaptn/smoke.mjs", root, { KAPTN_STATE_DIR: smokeState }],
  ["flows (fake agents)", "node kaptn/flows.mjs", root, { KAPTN_STATE_DIR: flowsState, KAPTN_LIMIT_MARGIN_SECS: "1" }],
];
if (process.argv.includes("--e2e")) steps.push(["ui e2e", "node e2e.mjs", join(root, "app")], ["ui e2e (public)", "node e2e.mjs", join(root, "app"), pub]);

let failed = 0;
for (const [name, cmd, cwd, extra] of steps) {
  const t0 = Date.now();
  try {
    execSync(cmd, { cwd, env: { ...env, ...extra }, stdio: "pipe" });
    console.log(`ok   ${name} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${(e.stdout?.toString() ?? "") + (e.stderr?.toString() ?? "")}`.trimEnd());
  }
}
// The smoke and flows tests started daemons in their own state dirs; stop them.
for (const dir of [smokeState, flowsState]) {
  try {
    process.kill(JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8")).pid);
  } catch {}
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
