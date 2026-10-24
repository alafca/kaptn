// Builds kaptn's installer for this machine's OS: node release.mjs
//   Windows: an NSIS .exe (per user, no admin; puts `kaptn` on PATH). macOS: .dmg. Linux: .deb, .AppImage.
// The `kaptn` binary (CLI and daemon) ships beside the app, stamped with `git describe`, so a window
// can tell a daemon of an older build after an update (see BUILD in kaptn/src/main.rs).
import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL(".", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
const sh = (cmd, cwd = root, env = {}) => execSync(cmd, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
const out = (cmd) => execSync(cmd, { cwd: root, encoding: "utf8" }).trim();

const build = out("git describe --tags --always --dirty");
const triple = out("rustc -vV").match(/^host: (.+)$/m)[1];
const exe = process.platform === "win32" ? ".exe" : "";
console.log(`kaptn ${build} for ${triple}`);

// The phone page first: the daemon builds it in (kaptn/build.rs).
sh("pnpm build:phone", join(root, "app"));
sh("cargo build --release -p kaptn", root, { KAPTN_BUILD: build });
// Tauri wants a sidecar named for its target; it installs it as plain `kaptn` beside the app.
const bin = join(root, "app", "src-tauri", "binaries");
mkdirSync(bin, { recursive: true });
copyFileSync(join(root, "target", "release", `kaptn${exe}`), join(bin, `kaptn-${triple}${exe}`));

// Only here, not in tauri.conf.json: a development build has no sidecar to bundle.
const config = join(root, "target", "release-tauri.json");
writeFileSync(config, JSON.stringify({ bundle: { externalBin: ["binaries/kaptn"] } }));
const bundles = { win32: "nsis", darwin: "dmg", linux: "deb,appimage" }[process.platform];
sh(`pnpm tauri build --config "${config}" --bundles ${bundles}`, join(root, "app"), { KAPTN_BUILD: build });

const dir = join(root, "target", "release", "bundle");
const made = readdirSync(dir).flatMap((d) => readdirSync(join(dir, d)).map((f) => join(dir, d, f))).filter((f) => statSync(f).isFile());
console.log(`\nbuilt:\n${made.map((f) => "  " + f).join("\n")}`);
