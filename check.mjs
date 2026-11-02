// Every check, in one command. Run before committing.
//   node check.mjs         lint, types, unit tests, daemon smoke test
//   node check.mjs --e2e   …plus the end-to-end UI test (starts an isolated app; a few minutes)
// Builds go to target/test, so a running kaptn (daemon or app) never blocks them.
import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL(".", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
const env = { ...process.env, CARGO_TARGET_DIR: join(root, "target", "test") };
const smokeState = mkdtempSync(join(tmpdir(), "kaptn-smoke-"));
const flowsState = mkdtempSync(join(tmpdir(), "kaptn-flows-state-"));
const steps = [
  // First: the daemon builds it in (kaptn/build.rs), for every step after that builds kaptn.
  ["phone page", "pnpm build:phone", join(root, "app")],
  ["rust lint", "cargo clippy -q --workspace --all-targets -- -D warnings", root],
  ["rust tests", "cargo test -q -p kaptn", root],
  ["types", "npx tsc --noEmit -p .", join(root, "app")],
  ["ui lint", "npx eslint .", join(root, "app")],
  ["layout check", "node src/layout.check.ts", join(root, "app")],
  ["flow model check", "node src/flowModel.check.ts", join(root, "app")],
  ["diff check", "node src/diff.check.ts", join(root, "app")],
  ["links check", "node src/links.check.ts", join(root, "app")],
  ["picks check", "node src/picks.check.ts", join(root, "app")],
  ["phone screen check", "node src/phone/screen.check.ts", join(root, "app")],
  ["theme contrast", "node src/themes.check.ts", join(root, "app")],
  ["style tokens", "node src/styles.check.ts", join(root, "app")],
  ["build", "cargo build -q --workspace --bin kaptn", root],
  ["daemon smoke", "node kaptn/smoke.mjs", root, { KAPTN_STATE_DIR: smokeState }],
  ["flows (fake agents)", "node kaptn/flows.mjs", root, { KAPTN_STATE_DIR: flowsState, KAPTN_LIMIT_MARGIN_SECS: "1" }],
];
if (process.argv.includes("--e2e")) steps.push(["ui e2e", "node e2e.mjs", join(root, "app")]);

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
