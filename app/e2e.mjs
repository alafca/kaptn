// End-to-end UI test: starts an isolated kaptn (own daemon state, own build dir, own ports), drives
// the real window over the Chrome DevTools Protocol, and shuts it all down. Shell panes only: no
// agent logins, no usage spent.
//
// usage (from app/): node e2e.mjs            -- WebView2 (Windows) exposes the DevTools port
//        E2E_KEEP=1 node e2e.mjs             -- leave the instance running afterwards
import { spawn, spawnSync, execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const CDP = 9334;
const VITE = 1430;
// A window left over from E2E_KEEP would be the one tested instead of this build.
if (await fetch(`http://127.0.0.1:${CDP}/json`).then(() => true, () => false)) {
  console.log(`FAIL port ${CDP} is taken: close the test window left running (E2E_KEEP) first`);
  process.exit(1);
}
const state = mkdtempSync(join(tmpdir(), "kaptn-e2e-"));
// The fake agent (kaptn/fake-agent.mjs) among this instance's agents, for a flow run without usage.
const fakeScript = new URL("../kaptn/fake-agent.mjs", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
mkdirSync(join(state, "agents"));
writeFileSync(join(state, "agents", "fake.toml"), readFileSync(new URL("../kaptn/fake-agent.toml", import.meta.url), "utf8").replaceAll("{script}", fakeScript).replaceAll("{home}", join(state, "fake-home").replace(/\\/g, "/")));
// A fake gh (kaptn/fake-gh.mjs) first on the instance's PATH, for its issue trackers.
const fakeGh = new URL("../kaptn/fake-gh.mjs", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
mkdirSync(join(state, "bin"));
writeFileSync(join(state, "bin", "gh.cmd"), `@node "${fakeGh}" %*\r\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PATH = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";

// ---- start the isolated instance ----
const TARGET = new URL("../target/test", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
// The window starts the daemon from its own build folder: build it now, so the test runs this code
// (`tauri dev` builds only the window, and the override below skips `pnpm dev`, which builds kaptn).
execSync("pnpm build:phone", { cwd: new URL(".", import.meta.url), stdio: "ignore" }); // built into the daemon
execFileSync("cargo", ["build", "-q", "--bin", "kaptn"], { cwd: new URL("..", import.meta.url), stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: TARGET } });
// Config overrides go in a file: a JSON argument doesn't survive the Windows shell's quoting.
const overrides = join(state, "tauri.e2e.json");
writeFileSync(overrides, JSON.stringify({ build: { devUrl: `http://localhost:${VITE}`, beforeDevCommand: `pnpm exec vite --port ${VITE} --strictPort` } }));
const app = spawn(`pnpm tauri dev -c "${overrides}"`, {
  cwd: new URL(".", import.meta.url),
  shell: true,
  stdio: "ignore",
  env: {
    ...process.env,
    KAPTN_STATE_DIR: state,
    // Windows spells it Path: one key, or the child gets two.
    [PATH]: `${join(state, "bin")};${process.env[PATH]}`,
    CARGO_TARGET_DIR: TARGET,
    WEBVIEW2_USER_DATA_FOLDER: join(state, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP}`,
  },
});

function shutdown() {
  if (process.env.E2E_KEEP) return console.log(`instance kept: state ${state}`);
  try {
    execFileSync("taskkill", ["/T", "/F", "/PID", String(app.pid)], { stdio: "ignore" });
  } catch {}
  // The window can outlive the tree (an intermediate of `pnpm tauri dev` exited first, leaving it
  // parentless) and would start the daemon again: stop what runs from this test's own build folder
  // and its dev server, before the daemon.
  try {
    const own = `$_.ExecutablePath -like '${TARGET.replace(/\//g, "\\")}\\*' -or $_.CommandLine -like '*vite*--port*${VITE}*'`;
    execFileSync("powershell", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { ${own} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], { stdio: "ignore" });
  } catch {}
  try {
    const { pid } = JSON.parse(readFileSync(join(state, "daemon.json"), "utf8"));
    process.kill(pid);
  } catch {}
}

async function page() {
  for (let i = 0; i < 600; i++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${CDP}/json`)).json();
      const p = pages.find((x) => x.type === "page" && x.url.includes(`:${VITE}`));
      if (p) return p;
    } catch {}
    await sleep(1000);
  }
  throw new Error("the app never came up");
}

// ---- a small CDP client ----
async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const waiting = new Map();
  const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) return waiting.get(m.id)(m), waiting.delete(m.id);
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  };
  const cmd = (method, params = {}) => new Promise((r) => (waiting.set(++id, r), ws.send(JSON.stringify({ id, method, params }))));
  await cmd("Runtime.enable");
  // The page acts focused while the window isn't (the user working in another one meanwhile): the
  // clipboard refuses an unfocused page, and the window is driven from here anyway.
  await cmd("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cmd("Emulation.setDeviceMetricsOverride", { width: 1300, height: 820, deviceScaleFactor: 1, mobile: false });
  const js = async (expr) => (await cmd("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.result?.value;
  const VK = { Tab: 9, F6: 117, F10: 121, End: 35, Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, PageUp: 33, PageDown: 34, ",": 188 };
  /** key("Ctrl+Shift+D"), key("Enter"), key("1"). `commands`: editing commands the browser runs for
   *  the key if the page doesn't prevent it, as a real one would (e.g. ["paste"] for Ctrl+V). */
  const key = async (chord, commands) => {
    const parts = chord.split("+");
    const k = parts.pop();
    const modifiers = (parts.includes("Alt") ? 1 : 0) | (parts.includes("Ctrl") ? 2 : 0) | (parts.includes("Shift") ? 8 : 0);
    const code = VK[k] ? (k === "," ? "Comma" : k) : /^\d$/.test(k) ? "Digit" + k : "Key" + k.toUpperCase();
    const text = k === "Enter" ? "\r" : !(modifiers & 2) && k.length === 1 ? k : undefined;
    const base = { modifiers, key: k, code, windowsVirtualKeyCode: VK[k] ?? k.toUpperCase().charCodeAt(0) };
    await cmd("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", text, commands, ...base });
    await cmd("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await sleep(150);
  };
  const center = (sel, fx = 0.5, fy = 0.5) =>
    js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return [r.x + r.width * ${fx}, r.y + r.height * ${fy}]; })()`);
  const mouse = (type, [x, y], button = "left", clickCount = 1) =>
    cmd("Input.dispatchMouseEvent", { type, x, y, button, buttons: type === "mousePressed" ? { left: 1, right: 2, middle: 4 }[button] : 0, clickCount });
  /** Two clicks in a row on the same spot: the browser fires dblclick on the second. */
  const dblclick = async (sel) => {
    const at = await center(sel);
    assert.ok(at, `nothing matches ${sel}`);
    await mouse("mouseMoved", at);
    for (const n of [1, 2]) for (const t of ["mousePressed", "mouseReleased"]) await mouse(t, at, "left", n);
    await sleep(250);
  };
  const click = async (sel, button = "left") => {
    const at = await center(sel);
    assert.ok(at, `nothing matches ${sel}`);
    for (const t of ["mouseMoved", "mousePressed", "mouseReleased"]) await mouse(t, at, button);
    await sleep(250);
  };
  /** Press on `from`, move in steps to (fx, fy) of each stop's element in turn (found once it's
   *  reached: the page may change on the way), `then(i)` at each, release at the last. */
  const dragVia = async (from, stops, then = async () => {}) => {
    let a = await center(from, 0.3, 0.5);
    await mouse("mousePressed", a);
    for (const [i, [to, fx = 0.5, fy = 0.5]] of stops.entries()) {
      const b = await center(to, fx, fy);
      assert.ok(b, `nothing matches ${to}`);
      for (let s = 1; s <= 10; s++) await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: a[0] + ((b[0] - a[0]) * s) / 10, y: a[1] + ((b[1] - a[1]) * s) / 10, button: "left", buttons: 1 });
      await then(i);
      a = b;
    }
    await mouse("mouseReleased", a);
    await sleep(400);
  };
  const drag = (from, to, fx, fy) => dragVia(from, [[to, fx, fy]]);
  const until = async (expr, what, ms = 15000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) if (await js(expr)) return;
    throw new Error(`timed out waiting for ${what}`);
  };
  const viewport = (width, height) => cmd("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  /** Types text into what has focus, as an input method would. */
  const type = (text) => cmd("Input.insertText", { text });
  /** The window as it looks now, as a PNG file. */
  const shot = async (file) => writeFileSync(file, Buffer.from((await cmd("Page.captureScreenshot", { format: "png" })).result.data, "base64"));
  /** The pointer to page point [x, y]. */
  const hover = (at) => mouse("mouseMoved", at);
  return { js, key, type, click, dblclick, drag, dragVia, hover, until, viewport, shot, errors, close: () => ws.close() };
}

// axe-core (accessibility rules) run in the page: serious and critical issues fail. The terminals'
// own markup (xterm) is skipped: it isn't ours to fix and screen readers use its own a11y mode.
const AXE = readFileSync(new URL("node_modules/axe-core/axe.min.js", import.meta.url), "utf8");
async function axe(t, where) {
  if (!(await t.js("!!window.axe"))) await t.js(AXE + ";1");
  const found = await t.js(`axe.run({ exclude: [[".xterm"]] }).then((r) => r.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => v.id + ": " + v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")))`);
  assert.deepEqual(found, [], `accessibility issues in ${where}`);
}

/** A request to the instance's daemon over a connection of the test's own, as a second window. */
async function daemon(req) {
  const { port, token } = JSON.parse(readFileSync(join(state, "daemon.json"), "utf8"));
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  await new Promise((r) => (ws.onopen = r));
  const reply = await new Promise((r) => {
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.rid === 1) r(m);
    };
    ws.send(JSON.stringify({ ...req, rid: 1 }));
  });
  ws.close();
  return reply;
}
/** Edits the layout as another window would (the window hears of it), again on the latest if one
 *  came first. `f` changes the layout in place; what it returns is returned. */
async function editLayout(f) {
  for (let i = 0; i < 20; i++) {
    const { layout, rev } = await daemon({ t: "layout" });
    const out = f(layout);
    if ((await daemon({ t: "setlayout", layout, rev })).t === "laid") return out;
    await sleep(250);
  }
  assert.fail("the layout edit kept being refused");
}

// ---- the checks ----
const panes = `[...document.querySelectorAll(".stage [data-pane]")].map((e) => +e.dataset.pane)`;
/** Where the keyboard is: "sidebar", "tabs", "stage" or "none". */
const where = `document.activeElement?.closest(".sidebar") ? "sidebar" : document.activeElement?.closest(".tabs") ? "tabs" : document.activeElement?.closest(".stage") ? "stage" : "none"`;
const steps = [];
const step = (name, fn) => steps.push([name, fn]);
// The edition under test: the dev one (KAPTN_DEV_EDITION) has every feature, the public one leaves some
// out. Their steps run in the dev one only; in the public one, a step of its own checks they're out.
const DEV = !!process.env.KAPTN_DEV_EDITION;
const devStep = (name, fn) => DEV && step(name, fn);
console.log(`edition: ${DEV ? "dev" : "public"}`);

step("starts on Home (the dev edition) when nothing is open; its workspace shows the empty tab with the new-pane hint", async (t) => {
  if (DEV) {
    await t.until(`!!document.querySelector(".home .composer")`, "Home");
    await axe(t, "home");
  } else await t.until(`!document.querySelector(".home") && !!document.querySelector(".empty")`, "the workspace, not Home");
  await t.key("Ctrl+Shift+1");
  await t.until(`!!document.querySelector(".empty")`, "the empty tab");
  await t.js(`document.activeElement?.blur()`);
});
step("Enter opens the picker; Terminal… first, then which one (the default shell first): a pane", async (t) => {
  await t.key("Enter");
  await t.until(`!!document.querySelector(".palette")`, "the picker");
  assert.equal(await t.js(`document.querySelector(".palette li .label").textContent`), "Terminal…");
  assert.ok(await t.js(`![...document.querySelectorAll(".palette li .label")].some((e) => /^(Shell|Agent accounts|In a new worktree…)$/.test(e.textContent))`), "no Shell, Settings or worktree there");
  await t.key("Enter");
  await t.until(`document.querySelector(".palette-title")?.textContent === "Which terminal?"`, "which terminal");
  assert.match(await t.js(`document.querySelector(".palette li .label").textContent`), /PowerShell/);
  await t.key("Enter");
  await t.until(`${panes}.length === 1`, "one pane");
});
// The system clipboard (this step uses it; whatever text was there is put back afterwards).
const clipboard = (set) =>
  execFileSync("powershell", ["-NoProfile", "-Command", set === undefined ? "Get-Clipboard -Raw" : "$input | Set-Clipboard"], { input: set ?? "" })
    .toString()
    .replace(/\r?\n$/, "");
step("Ctrl+V pastes into a terminal; Ctrl+C copies its selection", async (t) => {
  const saved = clipboard();
  try {
    await pasteAndCopy(t);
  } finally {
    clipboard(saved);
  }
});
async function pasteAndCopy(t) {
  const term = `(await import("/src/terminals.ts")).terminals.terms.get(${panes}[0]).term`;
  const marker = `pasted-${Date.now()}`;
  const screen = `(async () => { const b = (${term}).buffer.active; return [...Array(b.length).keys()].map((i) => b.getLine(i)?.translateToString(true)).join("\\n"); })()`;
  // A shell that is still starting drops what's pasted: wait for its prompt.
  await t.until(`${screen}.then((s) => /[>$#%]/.test(s))`, "the shell prompt", 30000);
  // Just before the paste: the clipboard is the desktop's, and the shell can take a while.
  clipboard("echo " + marker);
  await t.js(`(async () => (${term}).focus())()`);
  // The terminal must leave Ctrl+V to the browser (or it sends ^V and the browser never pastes).
  const ctrlV = `new KeyboardEvent("keydown", { key: "v", code: "KeyV", keyCode: 86, ctrlKey: true, bubbles: true, cancelable: true })`;
  assert.equal(await t.js(`(() => { const e = ${ctrlV}; document.activeElement.dispatchEvent(e); return e.defaultPrevented; })()`), false, "the terminal took Ctrl+V");
  await t.key("Ctrl+V", ["paste"]);
  await t.key("Enter");
  await t.until(`${screen}.then((s) => s.split(${JSON.stringify(marker)}).length > 2)`, "the pasted command and its output").catch(async (e) => {
    throw new Error(`${e.message}; the terminal ends: ${JSON.stringify((await t.js(screen)).trimEnd().slice(-300))}`);
  });
  await t.js(`(async () => (${term}).select(0, 0, 10))()`);
  const selected = await t.js(`(async () => (${term}).getSelection())()`);
  await t.key("Ctrl+C");
  // The window writes the clipboard without waiting: give it a moment on a busy machine.
  for (let i = 0; i < 10 && clipboard() !== selected; i++) await sleep(300);
  assert.equal(clipboard(), selected, "Ctrl+C copied the selection");
}
step("double-click a tab's name to rename it; an empty name goes back to the automatic one", async (t) => {
  const label = () => t.js(`document.querySelector(".tab-label").textContent`);
  const automatic = await label();
  assert.ok(!(await t.js(`document.querySelector(".tab").textContent.includes("#")`)), "tabs have no #N");
  const rename = async (value) => {
    await t.dblclick(".tab-label");
    await t.until(`!!document.querySelector(".tabs .rename")`, "the name field");
    await t.js(`document.querySelector(".tabs .rename").value = ${JSON.stringify(value)}`);
    await t.key("Enter");
    await t.until(`!document.querySelector(".tabs .rename")`, "the name field to close");
  };
  await rename("Build");
  assert.equal(await label(), "Build");
  await rename("");
  assert.equal(await label(), automatic);
});
step("a pane started by `kaptn pane spawn` from a pane appears beside it", async (t) => {
  const [caller] = await t.js(panes);
  const exe = join(TARGET, "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
  const cli = (...args) => spawnSync(exe, ["pane", ...args], { encoding: "utf8", env: { ...process.env, KAPTN_STATE_DIR: state, KAPTN_PANE_ID: String(caller) } });
  const started = cli("spawn");
  assert.equal(started.status, 0, started.stderr);
  const id = +started.stdout.trim();
  await t.until(`JSON.stringify(${panes}) === ${JSON.stringify(JSON.stringify([caller, id]))}`, "the new pane beside its caller");
  assert.equal(cli("close", String(id)).status, 0);
  await t.until(`${panes}.length === 1`, "the pane to go once closed");
});
step("files dropped on a pane are typed in as paths (quoted when they have spaces)", async (t) => {
  // The same events Tauri sends for a drop from the desktop, at the pane's center (physical pixels).
  const center = `(() => { const r = document.querySelector(".stage [data-pane]").getBoundingClientRect(); return { x: (r.x + r.width / 2) * devicePixelRatio, y: (r.y + r.height / 2) * devicePixelRatio }; })()`;
  const send = (event, payload) =>
    t.js(`window.__TAURI_INTERNALS__.invoke("plugin:event|emit_to", { target: { kind: "Webview", label: "main" }, event: ${JSON.stringify(event)}, payload: ${payload} }).then(() => 1)`);
  await send("tauri://drag-over", `{ position: ${center} }`);
  await t.until(`!!document.querySelector(".leaf.file-over")`, "the pane to light up");
  const file = "C:\\Program Files\\kaptn drop test.txt";
  await send("tauri://drag-drop", `{ paths: [${JSON.stringify(file)}], position: ${center} }`);
  await t.until(`!document.querySelector(".leaf.file-over")`, "the highlight to clear");
  const term = `(await import("/src/terminals.ts")).terminals.terms.get(${panes}[0]).term`;
  const screen = `(async () => { const b = (${term}).buffer.active; return [...Array(b.length).keys()].map((i) => b.getLine(i)?.translateToString(true)).join("\\n"); })()`;
  await t.until(`${screen}.then((s) => s.includes(${JSON.stringify(`'${file}'`)}))`, "the quoted path in the terminal");
  await t.key("Escape"); // PowerShell clears the line
});
step("an emoji takes two columns, as the pane's program and Windows count it", async (t) => {
  const term = `(await import("/src/terminals.ts")).terminals.terms.get(${panes}[0]).term`;
  // Drawn here only (the shell never hears of it), then cleared: cursor saved, emoji, cursor back, erase.
  const moved = await t.js(`(async () => { const term = ${term}; const w = (s) => new Promise((r) => term.write(s, r)); await w("\x1b7"); const x = term.buffer.active.cursorX; await w("✅🚀"); const d = term.buffer.active.cursorX - x; await w("\x1b8\x1b[K"); return d; })()`);
  assert.equal(moved, 4);
});
step("right-click on a terminal opens the pane menu and reaches no program (one reading the mouse pastes on it)", async (t) => {
  const term = `(await import("/src/terminals.ts")).terminals.terms.get(${panes}[0]).term`;
  // A program asks for the mouse (as Claude Code does); its mouse reports (SGR) are recorded.
  await t.js(`(async () => { const term = ${term}; window.sent = []; window.spy = term.onData((d) => d.startsWith("\x1b[<") && sent.push(d)); await new Promise((r) => term.write("\x1b[?1000h\x1b[?1006h", r)); })()`);
  try {
    await t.click(".stage .term", "right");
    await t.until(`!!document.querySelector(".menu")`, "the pane menu");
    await t.key("Escape");
    await t.until(`!document.querySelector(".menu")`, "the menu to close");
    assert.deepEqual(await t.js("sent"), [], "the right button reached the program");
    await t.click(".stage .term");
    assert.notDeepEqual(await t.js("sent"), [], "the left button reaches it (the check above can fail)");
  } finally {
    await t.js(`(async () => { spy.dispose(); (${term}).write("\x1b[?1000l\x1b[?1006l"); })()`);
    await t.key("Escape"); // the shell forgets what the left click typed
  }
});
step("connecting again (a hot reload) doesn't draw a pane's output twice", async (t) => {
  const c = `(await import("/src/client.ts")).client`;
  await t.js(`(async () => { const c = ${c}; c.connect(); c.connect(); await new Promise((r) => setTimeout(r, 1500)); })()`); // a second one would be open by now
  await t.js(`(async () => ${c}.send({ t: "input", id: ${panes}[0], data: ${JSON.stringify('Write-Output ("kaptn-" + "once")' + String.fromCharCode(13))} }))()`);
  const screen = `(async () => { const b = (await import("/src/terminals.ts")).terminals.terms.get(${panes}[0]).term.buffer.active; return [...Array(b.length).keys()].map((i) => b.getLine(i)?.translateToString(true)).join(String.fromCharCode(10)); })()`;
  // Its output once: drawn twice, it would be there twice (and typed letters doubled, in an agent).
  const lines = `${screen}.then((s) => s.split(String.fromCharCode(10)).filter((l) => l.trim() === "kaptn-once").length)`;
  await t.until(`${lines}.then((n) => n > 0)`, "the command's output");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await t.js(lines), 1, "output drawn twice");
});
step("cd in the focused shell moves the workspace's folder (where new panes start)", async (t) => {
  const dir = process.env.SystemRoot ?? "C:\\Windows";
  await t.js(`(async () => (await import("/src/client.ts")).client.send({ t: "input", id: ${panes}[0], data: ${JSON.stringify(`cd ${dir}\r`)} }))()`);
  await t.until(`document.querySelector(".workspace.active")?.dataset.path.toLowerCase() === ${JSON.stringify(dir.toLowerCase())}`, "the workspace to follow the cd");
});
step("paths that are there, and web addresses, are underlined in the terminal", async (t) => {
  // Relative to the shell's folder (Windows, after the cd above): one there, one not.
  const say = "echo System32\\drivers kaptn-missing\\nothing.txt https://example.com/x";
  await t.js(`(async () => (await import("/src/client.ts")).client.send({ t: "input", id: ${panes}[0], data: ${JSON.stringify(say + "\r")} }))()`);
  // The command line and its output: the folder and the address, twice each (prompts' folders too).
  await t.until(`document.querySelectorAll(".term-link").length >= 4`, "the links underlined");
});
step("a full-screen program's paths (Claude Code's, on its alternate screen) are links under the pointer", async (t) => {
  const c = `(await import("/src/client.ts")).client`;
  // The alternate screen on, a folder printed there; then back.
  const say = (codes, text) => t.js(`(async () => ${c}.send({ t: "input", id: ${panes}[0], data: ${JSON.stringify(`Write-Host "${codes.map((x) => "$([char]27)[" + x).join("")}${text}"\r`)} }))()`);
  await say(["?1049h", "2;5H"], `${(process.env.SystemRoot ?? "C:\\Windows").replace(/\\/g, "/")}/System32/drivers`);
  const term = `(await import("/src/terminals.ts")).terminals.terms.get(${panes}[0]).term`;
  // Where it is on the page: its cell, from the terminal's size.
  const at = `(async () => { const t = ${term}; const b = t.buffer.active; if (b.type !== "alternate") return null; for (let y = 0; y < t.rows; y++) { const x = (b.getLine(y)?.translateToString() ?? "").indexOf("System32/"); if (x < 0) continue; const r = t.element.querySelector(".xterm-screen").getBoundingClientRect(); return [r.x + ((x + 3) * r.width) / t.cols, r.y + ((y + 0.5) * r.height) / t.rows]; } return null; })()`;
  await t.until(`${at}.then((p) => !!p)`, "the folder on the full screen").catch(async (e) => {
    throw new Error(e.message + ": " + (await t.js(`(async () => { const b = ${term}.buffer.active; return JSON.stringify([b.type, ...[...Array(b.length).keys()].map((i) => b.getLine(i)?.translateToString(true)).filter(Boolean).slice(-6)]); })()`)));
  });
  // Asked about once printed, so the pointer finds a link there.
  const title = `(async () => ${term}.element.getAttribute("title"))()`;
  for (const t0 = Date.now(); Date.now() - t0 < 15000 && (await t.js(title)) !== "Ctrl+click to open"; await new Promise((r) => setTimeout(r, 300))) {
    await t.hover([5, 5]);
    await t.hover(await t.js(at));
  }
  assert.equal(await t.js(title), "Ctrl+click to open", "a link under the pointer");
  await t.hover([5, 5]);
  await say(["?1049l"], "");
  await t.until(`(async () => ${term}.buffer.active.type === "normal")()`, "back to its screen");
});
const pickLabel = (text) => `[...document.querySelectorAll(".palette li[role=option]")].find((l) => l.querySelector(".label")?.textContent === ${JSON.stringify(text)})`;
step("split right and down make three panes: the picker's Recent has the shell picked before (first), Terminal… marks it", async (t) => {
  for (const [i, chord] of ["Ctrl+Shift+D", "Ctrl+Shift+E"].entries()) {
    await t.key(chord);
    await t.until(`!!document.querySelector(".palette")`, "the picker");
    assert.equal(await t.js(`document.querySelector(".palette [role=group]").getAttribute("aria-label")`), "Recent");
    assert.match(await t.js(`document.querySelector(".palette li .label").textContent`), /PowerShell/);
    if (i) {
      await t.key("1"); // the last picked
      continue;
    }
    await t.js(`${pickLabel("Terminal…")}.click()`);
    await t.until(`document.querySelector(".palette-title")?.textContent === "Which terminal?"`, "which terminal");
    // The one last used in this workspace (the first step's) first, marked.
    assert.match(await t.js(`document.querySelector(".palette li .hint").textContent`), /^★ Last used here/);
    await t.key("1"); // the default shell
  }
  await t.until(`${panes}.length === 3`, "three panes");
  // In the workspace's folder (the cd above moved it), not home.
  const dir = (process.env.SystemRoot ?? "C:\Windows").toLowerCase();
  const cwds = () => t.js(`(async () => (await (await import("/src/client.ts")).client.request({ t: "list" })).panes.map((p) => p.cwd.toLowerCase()).join("|"))()`);
  await t.until(`(async () => (await (await import("/src/client.ts")).client.request({ t: "list" })).panes.every((p) => p.cwd.toLowerCase() === ${JSON.stringify(dir)}))()`, "the new panes in the workspace's folder").catch(async (e) => {
    throw new Error(e.message + ": " + (await cwds()));
  });
});
step("dragging a divider resizes the split", async (t) => {
  const flex = `document.querySelector(".stage .split > .cell").style.flex`;
  const before = await t.js(flex);
  await t.drag(".stage .split > .divider", ".stage", 0.3);
  const after = await t.js(flex);
  assert.notEqual(after, before, "the first cell kept its size");
  assert.ok(parseFloat(after) < 0.45, `expected the first cell to shrink, got ${after}`);
});
step("dragging a pane onto another's middle swaps them", async (t) => {
  const [a, b] = await t.js(panes);
  await t.drag(`[data-pane="${b}"] .leaf-head`, `[data-pane="${a}"]`);
  const after = await t.js(panes);
  assert.equal(after[0], b, `expected ${b} first, got ${after}`);
});
step("closing the focused pane collapses the split", async (t) => {
  await t.key("Ctrl+Shift+W");
  await t.until(`${panes}.length === 2`, "two panes");
});
step("a new tab opens, and tabs reorder by dragging", async (t) => {
  await t.key("Ctrl+Shift+T");
  await t.until(`!!document.querySelector(".palette")`, "the picker");
  await t.key("1"); // the last picked: the shell
  await t.until(`document.querySelectorAll(".tab").length === 2`, "two tabs");
  const labels = () => t.js(`[...document.querySelectorAll(".tab-label")].map((e) => e.textContent)`);
  const before = await labels();
  await t.drag(".tab:nth-child(1)", ".tab:nth-child(2)", 0.9);
  assert.deepEqual(await labels(), [before[1], before[0]]);
  // A third, closed with a middle click.
  await t.key("Ctrl+Shift+T");
  await t.until(`!!document.querySelector(".palette")`, "the picker");
  await t.key("1"); // the last picked: the shell
  await t.until(`document.querySelectorAll(".tab").length === 3`, "three tabs");
  await t.click(".tab:nth-child(3)", "middle");
  await t.until(`document.querySelectorAll(".tab").length === 2`, "the middle-clicked tab closed");
  assert.deepEqual(await labels(), [before[1], before[0]]);
});
step("a tab dragged onto another shows it, and down into its panes joins them", async (t) => {
  await t.key("Ctrl+Shift+T");
  await t.until(`!!document.querySelector(".palette")`, "the picker");
  await t.key("1"); // the last picked: the shell
  await t.until(`document.querySelectorAll(".tab").length === 3 && ${panes}.length === 1`, "a third tab, its pane");
  const [mine] = await t.js(panes);
  const shown = `document.querySelector(".tab:nth-child(1)").matches(".drag-over.active") && !${panes}.includes(${mine})`;
  // Dropped in the bar past the last tab (where it is already): nothing moves, and it shows again.
  await t.dragVia(".tab:nth-child(3)", [[".tab:nth-child(1)"], [".tab-new"]], (i) => i === 0 && t.until(shown, "the tab under the dragged one shown", 3000));
  await t.until(`document.querySelectorAll(".tab").length === 3 && ${panes}.join() === "${mine}"`, "the dragged tab shown again, nothing moved");
  assert.equal(await t.js(`document.querySelector(".tab:nth-child(3)").matches(".active")`), true, "still the third tab");
  await t.dragVia(".tab:nth-child(3)", [[".tab:nth-child(1)"], [".stage [data-pane]", 0.9]], async (i) => {
    if (i === 0) return t.until(shown, "the tab under the dragged one shown", 3000);
    await t.until(`!!document.querySelector(".stage .drop-zone.right") && !!document.querySelector(".drag-ghost")`, "where it would go, previewed", 3000);
  });
  await t.until(`document.querySelectorAll(".tab").length === 2`, "the dragged tab gone into the other");
  const now = await t.js(panes);
  assert.equal(now[1], mine, `expected ${mine} right of the first pane: ${now}`);
  // Back as it was: the joined pane closed (it's focused).
  await t.key("Ctrl+Shift+W");
  await t.until(`${panes}.length === ${now.length - 1}`, "the joined pane closed");
});
step("a tab dragged into an empty tab fills it; Move into tab › joins a tab's panes to another's", async (t) => {
  const newTab = async (n) => {
    await t.key("Ctrl+Shift+T");
    await t.until(`!!document.querySelector(".palette")`, "the picker");
    await t.key("1"); // the last picked: the shell
    await t.until(`document.querySelectorAll(".tab").length === ${n} && ${panes}.length === 1`, `tab ${n}, its pane`);
  };
  const before = await t.js(`(document.querySelector(".tab:nth-child(1)").click(), new Promise((r) => setTimeout(r, 300))).then(() => ${panes})`);
  await newTab(3);
  await t.key("Ctrl+Shift+W");
  await t.until(`!!document.querySelector(".empty")`, "an empty third tab");
  await newTab(4);
  const [mine] = await t.js(panes);
  await t.dragVia(".tab:nth-child(4)", [[".tab:nth-child(3)"], [".stage"]], async (i) => {
    if (i === 0) return t.until(`document.querySelector(".tab:nth-child(3)").matches(".active") && !!document.querySelector(".empty")`, "the empty tab shown", 3000);
    await t.until(`!!document.querySelector(".stage .drop-zone.fill")`, "the whole stage previewed", 3000);
  });
  await t.until(`document.querySelectorAll(".tab").length === 3 && ${panes}.join() === "${mine}"`, "the empty tab filled");
  // From the keyboard's menu: into the first tab, right of its panes.
  await t.js(`document.querySelector(".tab:nth-child(3) .tab-label").focus()`);
  await t.click(".tab:nth-child(3)", "right");
  await t.until(`[...document.querySelectorAll(".menu li button")].some((b) => b.textContent.startsWith("Move into tab"))`, "Move into tab");
  await t.js(`[...document.querySelectorAll(".menu li button")].find((b) => b.textContent.startsWith("Move into tab")).click()`);
  await t.until(`document.querySelectorAll(".menu").length === 2`, "the tabs to move into");
  await t.js(`document.querySelectorAll(".menu")[1].querySelector("li button").click()`);
  await t.until(`document.querySelectorAll(".tab").length === 2 && ${panes}.join() === "${[...before, mine]}"`, "joined, on the right");
  await t.key("Ctrl+Shift+W"); // it's focused: back as it was
  await t.until(`${panes}.join() === "${before}"`, "the joined pane closed");
});
step("right-click anywhere on an empty tab offers New pane", async (t) => {
  // An empty tab: a new tab whose only pane is then closed.
  await t.key("Ctrl+Shift+T");
  await t.until(`!!document.querySelector(".palette")`, "the picker");
  await t.key("1"); // the last picked: the shell
  await t.until(`document.querySelectorAll(".tab").length === 3`, "a third tab");
  await t.until(`${panes}.length === 1`, "its pane");
  await t.key("Ctrl+Shift+W");
  await t.until(`!!document.querySelector(".empty")`, "the empty tab");
  await t.click(".stage", "right"); // the middle of the stage, not the hint text
  assert.deepEqual(await t.js(`[...document.querySelectorAll(".menu li")].map((e) => e.textContent)`), ["New pane"]);
  await t.key("Escape");
  await t.until(`!document.querySelector(".menu")`, "the menu to close");
});
// Pop-ups own the keyboard: keys typed there must never reach a terminal behind them.
const focusIn = (sel) => `!!document.activeElement?.closest(${JSON.stringify(sel)})`;
step("pop-ups keep keyboard focus (Tab stays inside, nothing reaches the terminal)", async (t) => {
  await t.key("Ctrl+Shift+,");
  await t.until(focusIn(".settings"), "focus inside settings");
  for (let i = 0; i < 6; i++) await t.key("Tab");
  assert.ok(await t.js(focusIn(".settings")), "Tab left the settings pop-up");
  await t.key("Escape");
  await t.until(`!document.querySelector(".settings")`, "settings to close");
  await t.key("Ctrl+Shift+T");
  await t.until(focusIn(".palette"), "focus inside the new-pane picker");
  await t.key("Escape");
  await t.until(`!document.querySelector(".palette")`, "the picker to close");
});
step("the palette fits a small window and scrolls to the selection", async (t) => {
  await t.viewport(800, 500);
  try {
    await t.key("Ctrl+Shift+P");
    await t.until(`!!document.querySelector(".palette")`, "the palette");
    assert.ok(await t.js(`document.querySelector(".palette").getBoundingClientRect().bottom <= innerHeight`), "the palette runs past the window");
    for (let i = 0; i < 30; i++) await t.key("ArrowDown");
    assert.ok(await t.js(`(() => { const r = document.querySelector(".palette li.sel").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`), "the selection scrolled out of view");
    assert.ok(!(await t.js(`document.querySelector(".palette").textContent.includes("Arrow")`)), "arrow shortcuts show as ←↑→↓");
    await t.key("Escape");
  } finally {
    await t.viewport(1300, 820);
  }
});
step("a tab's menu opens from the keyboard and its items are reachable with arrows", async (t) => {
  await t.js(`document.querySelector(".tab-label").focus()`);
  await t.key("Shift+F10");
  await t.until(`!!document.querySelector(".menu")`, "the tab menu");
  assert.equal(await t.js(`document.activeElement.querySelector(".menu-label").textContent`), "New tab");
  assert.equal(await t.js(`document.activeElement.querySelector("kbd")?.textContent`), "Ctrl+Shift+T", "its shortcut, as the palette shows it");
  await t.key("ArrowDown");
  assert.equal(await t.js(`document.activeElement.querySelector(".menu-label").textContent`), "Rename tab");
  await t.key("Escape");
  await t.until(`!document.querySelector(".menu")`, "the menu to close");
});
step("no serious accessibility issues: main window, palette, every settings tab, usage", async (t) => {
  await axe(t, "the main window");
  await t.key("Ctrl+Shift+P");
  await t.until(`!!document.querySelector(".palette")`, "the palette");
  assert.equal(
    await t.js(`document.querySelector(".palette input").getAttribute("aria-activedescendant") === document.querySelector(".palette li.sel").id`),
    true,
    "screen readers follow the palette selection",
  );
  await axe(t, "the palette");
  await t.key("Escape");
  await t.key("Ctrl+Shift+,");
  await t.until(`!!document.querySelector(".settings")`, "settings");
  for (let i = 1; i <= 4; i++) {
    await t.click(`.settings-tabs button:nth-child(${i})`);
    await axe(t, `settings tab ${i}`);
  }
  await t.key("Escape");
  await t.until(`!document.querySelector(".settings")`, "settings to close");
  await t.key("Ctrl+Shift+U");
  await t.until(`!!document.querySelector(".usage")`, "usage");
  await axe(t, "usage");
  await t.key("Ctrl+Shift+1");
  await t.until(`!document.querySelector(".usage")`, "back to the workspace");
});
step("settings opens on General, switches tabs, keeps its size, closes with Escape", async (t) => {
  await t.key("Ctrl+Shift+,");
  await t.until(`!!document.querySelector(".settings")`, "settings");
  assert.equal(await t.js(`document.querySelector(".settings-tabs .active").textContent`), "General");
  const on = `document.activeElement.getAttribute("role") + ":" + document.activeElement.textContent`;
  assert.equal(await t.js(on), "tab:General", "it opens with the keyboard on its tab, not on ✕");
  await t.key("ArrowRight");
  assert.equal(await t.js(on), "tab:Theme", "→ on the tabs moves to the next, the keyboard along");
  await t.key("ArrowLeft");
  const size =() => t.js(`(({ width, height }) => width + "x" + height)(document.querySelector(".settings").getBoundingClientRect())`);
  const first = await size();
  for (let i = 1; i < 4; i++) {
    await t.click(`.settings-tabs button:nth-child(${i + 1})`);
    assert.equal(await size(), first, "settings changed size between tabs");
  }
  // The window's text size (Theme): its text smaller; the terminals' stays.
  await t.click(`.settings-tabs button:nth-child(2)`);
  const px = () => t.js(`parseFloat(getComputedStyle(document.querySelector(".sidebar .action")).fontSize)`);
  const was = await px();
  await t.js(`(() => { const s = document.querySelector('select[aria-label="Text size"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(s, "85"); s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await t.until(`parseFloat(getComputedStyle(document.querySelector(".sidebar .action")).fontSize) < ${was}`, "the window's text smaller");
  await t.js(`(() => { const s = document.querySelector('select[aria-label="Text size"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(s, "100"); s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await t.until(`parseFloat(getComputedStyle(document.querySelector(".sidebar .action")).fontSize) === ${was}`, "and back");
  await t.key("Escape");
  await t.until(`!document.querySelector(".settings")`, "settings to close");
});
step("theme switch recolors the window", async (t) => {
  const bg = () => t.js(`getComputedStyle(document.documentElement).getPropertyValue("--bg").trim()`);
  const before = await bg();
  await t.key("Ctrl+Shift+L");
  assert.notEqual(await bg(), before);
  await t.key("Ctrl+Shift+L"); // leave it as it was for the next run's eyes
});
step("the terminal font size setting applies to open terminals", async (t) => {
  const size = `(async () => [...(await import("/src/terminals.ts")).terminals.terms.values()].map((e) => e.term.options.fontSize).join())()`;
  const set = (v) => t.js(`(async () => (await import("/src/client.ts")).client.request({ t: "setsetting", key: "font_size", value: ${v} }))()`);
  await set(16);
  await t.until(`${size}.then((s) => s.split(",").every((n) => n === "16"))`, "the terminals at 16");
  await set(13);
});
devStep("a flow run shows as its graph: its checkpoint answered there, a node opens its pane", async (t) => {
  const exe = join(TARGET, "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
  const file = join(state, "e2e-flow.toml");
  writeFileSync(file, 'name = "e2e"\n[[node]]\nid = "plan"\nagent = "fake"\nrole = "planner"\ntask = """plan it\nfake: answer {"summary": "the plan"}"""\n[[node]]\nid = "gate"\nask = "Go on?"\nafter = ["plan"]\n');
  const flow = (...a) => spawnSync(exe, ["flow", ...a], { encoding: "utf8", cwd: state, env: { ...process.env, KAPTN_STATE_DIR: state } });
  const run = flow("run", file, "e2e").stdout.trim();
  assert.match(run, /^\d{8}-\d{6}-/, "a run started");
  await t.key("Ctrl+Shift+P");
  await t.until(`!!document.querySelector(".palette")`, "the palette");
  await t.type("Flow runs");
  await t.key("Enter");
  await t.until(`!!document.querySelector(".runs .run-node.needs .run-node-decide")`, "the checkpoint waiting in the graph");
  assert.equal(await t.js(`[...document.querySelectorAll(".runs .run-col")].length`), 2, "two steps: plan, then the checkpoint");
  await axe(t, "flow runs");
  await t.click(".run-node-decide .btn");
  await t.until(`document.querySelector(".runs .run-status")?.textContent.startsWith("Done")`, "the run done once approved");
  const pane = JSON.parse(flow("show", run, "--json").stdout).nodes.find((n) => n.id === "plan").pane;
  await t.click(".runs .run-node.done .run-node-main");
  await t.until(`!document.querySelector(".runs")`, "the view to close");
  assert.equal(await t.js(`+document.querySelector(".stage .leaf.focused")?.dataset.pane`), pane, "the node's pane in view, focused");
});
devStep("the flow factory: a flow drawn and saved to the folder; the orchestrator picks it, previewed, and runs it", async (t) => {
  // The workspace's folder: a scratch one (it's C:\Windows by now), set as another window would (the
  // daemon doesn't echo an edit to the connection that made it), again if the window's came first.
  const folder = join(state, "flow-folder");
  mkdirSync(folder, { recursive: true });
  const setPath = (path) =>
    editLayout((layout) => {
      const w = layout.workspaces.find((w) => w.id === layout.workspace);
      const was = w.path;
      w.path = path;
      return was;
    });
  const home = await setPath(folder);
  await t.until(`document.querySelector(".sidebar .workspace.active")?.dataset.path === ${JSON.stringify(folder)}`, "the workspace in the scratch folder");
  // Marks the element of `sel` that says `text`, for a click.
  const mark = async (sel, text) => {
    const found = `(() => { document.querySelector("[data-e2e]")?.removeAttribute("data-e2e"); const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.textContent.trim() === ${JSON.stringify(text)}); e?.setAttribute("data-e2e", ""); return !!e; })()`;
    await t.until(found, `${text} in ${sel}`);
    return "[data-e2e]";
  };
  await t.click(await mark(".sidebar .action", "Flows"));
  // Flows opens on the tab it was left on (the runs, by the step before).
  await t.until(`!!document.querySelector(".flows .runs")`, "Flows, on its Runs tab");
  await t.click(await mark(".page-tabs [role=tab]", "Design"));
  await t.until(`document.querySelectorAll(".factory .fe-node").length === 2 && !document.querySelector(".tabs")`, "the factory in place of the tabs: the entry and a first step");
  await t.until(`!!document.activeElement?.closest(".factory")`, "the keyboard in the factory");
  await t.until(`document.querySelector(".fe-folder")?.title === ${JSON.stringify(folder)}`, "the flow's folder: the scratch one (never the real home)");
  const set = (sel, value, event = "input") =>
    t.js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); const proto = Object.getPrototypeOf(e); Object.getOwnPropertyDescriptor(proto, "value").set.call(e, ${JSON.stringify(value)}); e.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true })); return true; })()`);
  await set(".fe-name", "e2e-drawn");
  await t.click(".fe-node.agent");
  await t.until(`!!document.querySelector(".fe-inspector select[aria-label=Agent]")`, "the step's settings");
  await set(".fe-inspector select[aria-label=Agent]", "fake", "change");
  await set(".fe-inspector textarea[aria-label='What it does']", 'do it\nfake: answer {"summary": "drawn and run"}');
  // A role of the user's own, written in the panel and saved to the folder.
  await set(".fe-inspector select[aria-label=Role]", "", "change");
  await t.until(`!!document.querySelector(".fi-new-role")`, "the new role's form");
  await set(".fi-new-role input[aria-label='Role name']", "e2e-role");
  await set(".fi-new-role select[aria-label='Result']", "coder", "change");
  await set(".fi-new-role textarea[aria-label='Role instructions']", "E2E-ROLE: be brief.");
  await t.click(".fi-new-role .btn");
  await t.until(`document.querySelector(".fe-inspector select[aria-label=Role]")?.value === "e2e-role"`, "the step in the new role");
  assert.match(readFileSync(join(folder, ".kaptn", "roles", "e2e-role.toml"), "utf8"), /shape = "coder"[\s\S]*E2E-ROLE/);
  await t.click(".fe-add button:nth-child(4)"); // + Exit: linked to nothing yet
  await t.until(`document.querySelectorAll(".factory .fe-node").length === 3`, "the exit");
  assert.equal(await t.js(`document.querySelector(".fe-add button:nth-child(4)").getAttribute("aria-description")`), "A flow has one Exit, and this one has it.", "+ Exit says why it does nothing now");
  // A link drawn: right-click the step, Add a link › Then, and its free end dragged onto the exit.
  const pick = (label) => t.js(`(() => { const b = [...document.querySelectorAll(".menu li button")].find((e) => e.textContent.replace("›", "").trim() === ${JSON.stringify(label)}); b?.click(); return !!b; })()`);
  const pickWhenThere = async (label) => {
    await t.until(`[...document.querySelectorAll(".menu li button")].some((e) => e.textContent.replace("›", "").trim() === ${JSON.stringify(label)})`, `the menu's ${label}`);
    assert.ok(await pick(label));
  };
  await t.click(".fe-node.agent", "right");
  await pickWhenThere("Add a link");
  await pickWhenThere("Then");
  await t.until(`!!document.querySelector(".fe-pin")`, "a loose link, its free end to drag");
  await t.drag(".fe-pin", ".fe-node.exit");
  await t.until(`!document.querySelector(".fe-pin") && !!document.querySelector(".react-flow__edge[data-id='then:agent>done']")`, "linked: the agent, then the exit");
  // Undo and redo outside a text field, and a step's right-click menu.
  const linked = `!!document.querySelector(".react-flow__edge[data-id='then:agent>done']")`;
  await t.click(".fe-legend");
  await t.key("Ctrl+Z");
  await t.until(`!${linked}`, "undone: no link");
  await t.key("Ctrl+Y");
  await t.until(linked, "redone: the link back");
  await t.click(".fe-node.exit", "right");
  await pickWhenThere("Change to");
  await pickWhenThere("a check");
  await t.until(`!!document.querySelector(".fe-node.check") && !document.querySelector(".fe-node.exit")`, "the exit made a check");
  await t.click(".fe-legend");
  await t.key("Ctrl+Z");
  await t.until(`!!document.querySelector(".fe-node.exit")`, "undone: the exit again");
  await t.until(`document.querySelector(".fe-problems")?.textContent === "No problems"`, "the checker happy with it");
  await axe(t, "the flow factory");
  if (process.env.E2E_SHOTS) await t.shot(join(process.env.E2E_SHOTS, "orchestrator-edit.png"));
  assert.equal((await daemon({ t: "layout" })).layout.factory.cwd, folder, "saving goes to the scratch folder");
  const runBtn = `[...document.querySelectorAll(".factory .fe-toolbar .btn")].find((b) => b.textContent === "Run…")`;
  assert.equal(await t.js(`${runBtn}.disabled`), true, "Run… waits for the flow to be saved");
  await t.click(".fe-toolbar .btn:nth-child(2)"); // Save…
  await t.click(".menu li:nth-child(1)"); // in this folder
  const file = join(folder, ".kaptn", "flows", "e2e-drawn.toml");
  await t.until(`document.querySelector(".fe-save")?.title === "Saved"`, "saved");
  await t.until(`${runBtn}.disabled === false`, "Run… once saved");
  const toml = readFileSync(file, "utf8");
  assert.match(toml, /^name = "e2e-drawn"/m);
  assert.match(toml, /\[\[node\]\]\nid = "done"\nexit = "The change"\nafter = \["agent"\]/, "the exit after the step, as TOML a person reads");
  await t.until(`document.querySelector(".fe-list .vs-account.on")?.textContent === "e2e-drawn"`, "listed with the saved flows, as the one open");
  // A built-in flow opens as it is: its loop, its checks and its exit drawn.
  await t.click(await mark(".fe-list .vs-account", "review"));
  await t.until(`document.querySelectorAll(".factory .fe-node").length === 8`, "review's seven steps and the entry");
  assert.equal(await t.js(`document.querySelectorAll(".factory .fe-edge-loop").length`), 3, "its loop: the fix goes back to the tests and both reviews");
  if (process.env.E2E_SHOTS) await t.shot(join(process.env.E2E_SHOTS, "orchestrator-review.png"));
  // The orchestrator: the picker asks which flow, previews the one clicked, and Select opens it.
  await t.key("Ctrl+Shift+T");
  await t.until(`!!document.querySelector(".palette")`, "the new-pane picker");
  await t.click(await mark(".palette li .label", "Flow pane"));
  await t.until(`!!document.querySelector(".flow-picker")`, "the flow picker");
  assert.ok(await t.js(`document.querySelector(".flow-picker .btn.primary").disabled`), "Select waits for a flow");
  await t.click(await mark(".flow-picker .vs-account", "e2e-drawn"));
  await t.until(`document.querySelectorAll(".flow-picker .fe-node").length === 3`, "its preview");
  await axe(t, "the flow picker");
  await t.click(".flow-picker .settings-foot .btn.primary"); // Select
  await t.until(`!document.querySelector(".flow-picker") && !document.querySelector(".factory") && document.querySelectorAll(".leaf.view .fe-node").length === 3`, "the orchestrator's pane, showing it");
  await t.until(`!!document.activeElement?.closest(".leaf.view .flow-editor")`, "the keyboard in the orchestrator (its pane is the focused one)");
  assert.equal(await t.js(`document.querySelectorAll(".leaf.view .fe-add, .leaf.view .fe-inspector").length`), 0, "drawn, not edited");
  await t.click(".leaf.view .fe-toolbar .btn.primary"); // Run
  await t.until(`!!document.querySelector(".fe-run textarea")`, "the run dialog");
  await t.type("from the window");
  await t.click(".fe-run .settings-foot .btn.primary"); // Start
  await t.until(`document.querySelector(".fe-runbar .run-status")?.textContent.startsWith("Done")`, "the run done", 30000);
  assert.equal(await t.js(`document.querySelectorAll(".fe-node .fe-node-run").length`), 2, "each step shows its part in the run");
  if (process.env.E2E_SHOTS) await t.shot(join(process.env.E2E_SHOTS, "orchestrator-run.png"));
  // Its flow, edited in the factory; a workspace puts the factory away.
  await t.click(await mark(".leaf.view .fe-toolbar .btn", "Edit in Flows"));
  await t.until(`document.querySelector(".factory .fe-name")?.value === "e2e-drawn"`, "the factory, with its flow");
  const row = `.sidebar .workspace[data-path=${JSON.stringify(folder)}]`;
  await t.until(`!!document.querySelector(${JSON.stringify(row)})`, "the folder's workspace");
  await t.click(row);
  await t.until(`!document.querySelector(".factory") && !!document.querySelector(".leaf.view")`, "back to the panes");
  await t.click(".leaf.view .leaf-head .x");
  await t.until(`!document.querySelector(".leaf.view")`, "the orchestrator closed");
  // The factory kept its flow; renamed there, then deleted (what's drawn stays, not saved).
  await t.click(await mark(".sidebar .action", "Flows"));
  await t.until(`document.querySelector(".factory .fe-name")?.value === "e2e-drawn"`, "the factory, its flow kept");
  await t.click(".fe-row:has(.on) .fe-more");
  await pickWhenThere("Rename");
  await t.until(`document.activeElement?.matches(".fe-list .rename")`, "its name to edit, in place");
  await set(".fe-list .rename", "e2e-renamed");
  await t.key("Enter");
  const renamed = join(folder, ".kaptn", "flows", "e2e-renamed.toml");
  await t.until(`document.querySelector(".factory .fe-name")?.value === "e2e-renamed" && document.querySelector(".fe-list .vs-account.on")?.textContent === "e2e-renamed"`, "renamed, still the one open");
  assert.ok(existsSync(renamed) && !existsSync(file), "its file renamed");
  assert.match(readFileSync(renamed, "utf8"), /^name = "e2e-renamed"/m);
  await t.until(`document.querySelector(".fe-save")?.title === "Saved"`, "still saved");
  await t.click(".fe-row:has(.on) .fe-more");
  await pickWhenThere("Delete…");
  await t.until(`!!document.querySelector(".confirm .btn.danger")`, "asked first");
  await t.click(".confirm .btn.danger");
  await t.until(`document.querySelector(".fe-save")?.title === "Unsaved changes" && ![...document.querySelectorAll(".fe-list .vs-account")].some((e) => e.textContent === "e2e-renamed")`, "deleted: gone from the list, the drawing kept unsaved");
  assert.ok(!existsSync(renamed), "its file gone");
  await t.until(`!!document.querySelector(${JSON.stringify(row)})`, "the folder's workspace");
  await t.click(row);
  await t.until(`!document.querySelector(".factory") && !!document.querySelector(".tabs")`, "back to the tabs");
  await setPath(home);
});
step("usage opens from a terminal as a view: Escape leaves it be, its workspace's row goes back", async (t) => {
  await t.key("Ctrl+Shift+1"); // the tabs, whatever the step before left shown
  await t.until(`!!document.querySelector(".tab")`, "the tabs");
  await t.click(".tab:nth-child(1)");
  await t.until(`${panes}.length > 0`, "a tab with panes");
  await t.click(".stage [data-pane] .leaf-body");
  await t.key("Ctrl+Shift+U");
  await t.until(`!!document.querySelector(".usage") && document.querySelector(".sidebar .action.on")?.textContent.trim() === "Usage"`, "usage, its row marked");
  await t.key("Escape");
  assert.ok(await t.js(`!!document.querySelector(".usage")`), "Escape doesn't close a view");
  await t.js(`document.querySelector(".sidebar .workspace").click()`);
  await t.until(`!document.querySelector(".usage") && ${panes}.length > 0`, "back to the workspace");
});
step("a second workspace appears and workspaces reorder by dragging", async (t) => {
  await t.key("Ctrl+Shift+N");
  await t.until(`!!document.querySelector(".palette")`, "the new-workspace picker");
  assert.equal(await t.js(`document.querySelector(".palette li .label").textContent`), "Open recent…");
  await t.js(`${pickLabel("Terminal…")}.click()`);
  await t.until(`document.querySelector(".palette-title")?.textContent === "Which terminal?"`, "which terminal");
  await t.click(".palette li");
  await t.until(`document.querySelectorAll(".workspace").length === 2`, "two workspaces");
  const ids = () => t.js(`[...document.querySelectorAll(".workspace")].map((e) => e.querySelector(".workspace-name").textContent + e.className.includes("active"))`);
  const before = await ids();
  await t.js(`document.querySelectorAll(".workspace").forEach((e, i) => (e.dataset.e2e = "w" + i))`);
  await t.drag("[data-e2e=w0]", "[data-e2e=w1]", 0.5, 0.9);
  assert.deepEqual(await ids(), [before[1], before[0]]);
});
step("a workspace made on a folder: an agent opened in its middle, then a shell split beside it, both in that folder", async (t) => {
  const c = `(await import("/src/client.ts")).client`;
  const dir = join(state, "folder-ws");
  mkdirSync(dir, { recursive: true });
  // As "Choose folder…" does (its dialog can't be driven): a workspace on that folder. Made as
  // another window would, so the window hears of it, and again if its own edit (the reorder) came first.
  await daemon({ t: "addaccount", agent: "fake", name: "e2e", existing: true });
  await editLayout((layout) => layout.workspaces.push({ id: "w-folder", path: dir, tab: "t-folder", tabs: [{ id: "t-folder", root: null }] }));
  await t.until(`document.querySelectorAll(".workspace").length === 3`, "the folder's workspace");
  await t.js(`[...document.querySelectorAll(".workspace")].find((e) => e.textContent.includes("folder-ws")).dataset.e2e = "folder"`);
  await t.click(".workspace[data-e2e=folder]");
  await t.until(`!!document.querySelector(".empty")`, "the folder's empty tab");
  await t.click(".empty");
  await t.until(`!!document.querySelector(".palette")`, "the picker");
  // Recent is this folder's: what the others picked isn't here.
  assert.ok(await t.js(`!document.querySelector(".palette [role=group]")`), "nothing picked here yet: no Recent");
  await t.js(`[...document.querySelectorAll(".palette li[role=option]")].find((e) => e.textContent.includes("Fake"))?.click()`);
  await t.until(`${panes}.length === 1`, "the agent's pane");
  await t.key("Ctrl+Shift+D");
  await t.until(`!!document.querySelector(".palette")`, "the picker");
  // The agent just picked here comes first, alone in Recent.
  assert.deepEqual(await t.js(`[...document.querySelector(".palette [role=group]").querySelectorAll(".label")].map((l) => l.textContent)`), ["Fake · e2e"]);
  await t.js(`${pickLabel("Terminal…")}.click()`);
  await t.until(`document.querySelector(".palette-title")?.textContent === "Which terminal?"`, "which terminal");
  await t.key("1"); // the default shell
  await t.until(`${panes}.length === 2`, "the shell beside it");
  // Recent follows the folder: another workspace on it (as one closed and opened again is) has both
  // picks, and the terminal's star names the one last picked.
  const recent = `[...document.querySelector(".palette [role=group]").querySelectorAll(".label")].map((l) => l.textContent)`;
  await editLayout((layout) => layout.workspaces.push({ id: "w-folder-2", path: dir, tab: "t-folder-2", tabs: [{ id: "t-folder-2", root: null }] }));
  await t.until(`document.querySelectorAll(".workspace").length === 4`, "another workspace on the folder");
  await t.js(`document.querySelectorAll(".workspace")[3].click()`);
  await t.until(`!!document.querySelector(".empty")`, "its empty tab");
  await t.click(".empty");
  await t.until(`!!document.querySelector(".palette [role=group]")`, "Recent there");
  const labels = await t.js(recent);
  assert.equal(labels.length, 2, "the shell and the agent");
  assert.equal(labels[1], "Fake · e2e", "the terminal, picked last, comes first");
  await t.js(`${pickLabel("Terminal…")}.click()`);
  await t.until(`document.querySelector(".palette-title")?.textContent === "Which terminal?"`, "which terminal");
  assert.match(await t.js(`document.querySelector(".palette li .hint").textContent`), /^★ Last used here/);
  await t.key("Escape");
  await t.click(".workspace[data-e2e=folder]");
  await t.until(`${panes}.length === 2`, "back on the folder's workspace");
  await editLayout((layout) => {
    layout.workspaces = layout.workspaces.filter((w) => w.id !== "w-folder-2");
  });
  await t.until(`document.querySelectorAll(".workspace").length === 3`, "the other one gone");
  const cwds = `(async () => { const ids = ${panes}; return (await ${c}.request({ t: "list" })).panes.filter((p) => ids.includes(p.id)).map((p) => p.cwd.toLowerCase()).join("|"); })()`;
  await t.until(`${cwds}.then((s) => s === ${JSON.stringify((dir + "|" + dir).toLowerCase())})`, "both in the folder").catch(async (e) => {
    throw new Error(`${e.message}: ${await t.js(cwds)}`);
  });
});
step("Open recent (the new-workspace picker) lists the folders worked in; one picked goes to its workspace", async (t) => {
  await t.key("Ctrl+Shift+1");
  await t.key("Ctrl+Shift+N");
  await t.until(`!!${pickLabel("Open recent…")}`, "the new-workspace picker");
  await t.js(`${pickLabel("Open recent…")}.click()`);
  await t.until(`document.querySelector(".palette-title")?.textContent === "Open recent"`, "the recent folders");
  await t.until(`!!${pickLabel("folder-ws")}`, "the folder's workspace among them");
  assert.match(await t.js(`${pickLabel("folder-ws")}.querySelector(".hint").textContent`), /· open$/);
  await t.js(`${pickLabel("folder-ws")}.click()`);
  await t.until(`document.querySelector(".workspace.active")?.textContent.includes("folder-ws")`, "its workspace shown");
  assert.equal(await t.js(`document.querySelectorAll(".workspace").length`), 3, "no workspace added");
});
devStep("Changes and Files open beside an agent, once each, and close with it", async (t) => {
  const c = `(await import("/src/client.ts")).client`;
  const agent = await t.js(`(async () => { const ids = ${panes}; return (await ${c}.request({ t: "list" })).panes.find((p) => p.agent === "fake" && ids.includes(p.id))?.id; })()`);
  assert.ok(agent, "the folder's agent pane");
  const menu = (id) => t.js(`(() => { const e = document.querySelector('.stage [data-pane="${id}"]'); const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.x + 40, clientY: r.y + 60 })); })()`);
  const pick = (label) => t.js(`[...document.querySelectorAll(".menu button")].find((b) => b.textContent.startsWith(${JSON.stringify(label)})).click()`);
  const titled = (start) => `[...document.querySelectorAll(".stage .leaf-title")].filter((e) => e.textContent.startsWith(${JSON.stringify(start)})).length`;
  await menu(agent);
  await t.until(`[...document.querySelectorAll(".menu button")].some((b) => b.textContent.startsWith("Changes"))`, "Changes on its menu");
  await pick("Changes");
  await t.until(`${titled("Changes · ")} === 1`, "a Changes pane beside it, named for it");
  await menu(agent);
  await t.until(`!!document.querySelector(".menu")`, "its menu again");
  await pick("Files");
  await t.until(`${titled("Files · ")} === 1`, "a Files pane too");
  await menu(agent);
  await t.until(`!!document.querySelector(".menu")`, "its menu once more");
  await pick("Changes");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await t.js(titled("Changes · ")), 1, "opened again: the one there is, not a second");
  await t.js(`(async () => ${c}.request({ t: "kill", id: ${agent} }).then(() => 1))()`);
  await t.until(`${titled("Changes · ")} === 0 && ${titled("Files · ")} === 0`, "both gone with their agent");
});
/** A repository in the state dir with a.txt committed, and a fake agent (started from the command
 *  line: kaptn places it, in a workspace for the folder) told `prompt` there, shown. Its pane's id. */
async function agentInRepo(t, name, prompt) {
  const repo = join(state, name);
  mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync("git", ["-c", "user.email=k@k", "-c", "user.name=k", ...a], { cwd: repo });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  // A workspace of its own (the daemon places the agent there, not in the one shown).
  await editLayout((layout) => layout.workspaces.push({ id: `w-${name}`, path: repo, tab: `t-${name}`, tabs: [{ id: `t-${name}`, root: null }] }));
  const exe = join(TARGET, "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
  const env = { ...process.env, KAPTN_STATE_DIR: state, KAPTN_PANE_ID: "", KAPTN_PANE_TOKEN: "" };
  const spawned = spawnSync(exe, ["pane", "spawn", "--agent", "fake", "--cwd", repo, "--prompt", prompt], { encoding: "utf8", env });
  const id = +spawned.stdout.trim();
  assert.ok(id, spawned.stderr);
  // Placed in a tab of its own (its folder's workspace, or the one shown): that one clicked.
  const holds = (t) => JSON.stringify(t.root ?? null).includes(`"pane":${id}}`);
  let at;
  for (let i = 0; i < 50 && !at; i++, await sleep(200)) {
    const { layout } = await daemon({ t: "layout" });
    const w = layout.workspaces.findIndex((w) => w.tabs.some(holds));
    if (w >= 0) at = [w, layout.workspaces[w].tabs.findIndex(holds)];
  }
  assert.ok(at, `pane ${id} placed`);
  await t.js(`document.querySelectorAll(".workspace")[${at[0]}].click()`);
  await t.until(`document.querySelectorAll(".tabs .tab").length > ${at[1]}`, "its tab");
  await t.js(`document.querySelectorAll(".tabs .tab")[${at[1]}].click()`);
  await t.until(`${panes}.includes(${id})`, "its pane shown").catch(async (e) => {
    throw new Error(`${e.message}: pane ${id}, on screen ${await t.js(panes)}, layout ${JSON.stringify((await daemon({ t: "layout" })).layout)}`);
  });
  return { repo, id, wait: () => spawnSync(exe, ["pane", "wait", String(id), "--timeout", "60s"], { env }) };
}
/** Opens pane `id`'s Changes pane from its menu. */
async function openChanges(t, id) {
  await t.js(`(() => { const e = document.querySelector('.stage [data-pane="${id}"]'); const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.x + 40, clientY: r.y + 60 })); })()`);
  await t.until(`[...document.querySelectorAll(".menu button")].some((b) => b.textContent.startsWith("Changes"))`, "Changes on its menu");
  await t.js(`[...document.querySelectorAll(".menu button")].find((b) => b.textContent.startsWith("Changes")).click()`);
}
const button = (label) => `[...document.querySelectorAll(".changes button")].find((b) => b.textContent.trim().startsWith(${JSON.stringify(label)}))`;
devStep("Changes: a comment goes to the agent; once it's done, an edit is saved and a file undone", async (t) => {
  const c = `(await import("/src/client.ts")).client`;
  const a = await agentInRepo(t, "chg-repo", "fake: write b.txt hello\nfake: answer ok");
  assert.equal(a.wait().status, 0, "it finished");
  await openChanges(t, a.id);
  await t.until(`[...document.querySelectorAll(".change-files button")].some((b) => b.textContent.includes("b.txt"))`, "b.txt among its changes");
  await t.until(`!!document.querySelector(".changes .cm-content")`, "its diff, in the editor");
  // Compared with a commit instead: its work, committed, is no change since that commit.
  const git = (...x) => execFileSync("git", ["-c", "user.email=k@k", "-c", "user.name=k", ...x], { cwd: join(state, "chg-repo") });
  git("add", "-A");
  git("commit", "-qm", "the work");
  const pick = `document.querySelector(".change-against select")`;
  const choose = (i) => t.js(`(() => { const s = ${pick}; s.value = s.options[${i}].value; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  // Opening the list reads it again (a focus; dispatched, as the window may not have the system's).
  await t.until(`(${pick}.dispatchEvent(new FocusEvent("focusin", { bubbles: true })), ${pick}.options[1]?.text.includes("the work"))`, "its commits, offered");
  await choose(1);
  await t.until(`(document.querySelector(".changes .side-none")?.textContent ?? "").startsWith("No changes (since ")`, "nothing since that commit");
  await choose(0);
  await t.until(`[...document.querySelectorAll(".change-files button")].some((b) => b.textContent.includes("b.txt"))`, "where it started again: b.txt");
  await t.until(`!!document.querySelector(".changes .cm-content") && !!${button("Comment on line 1")}`, "its diff, in the editor again");
  // A comment on line 1, sent: the agent gets where it is.
  await t.js(`${button("Comment on line 1")}.click()`);
  await t.until(`!!document.querySelector(".change-note textarea")`, "the comment box");
  await t.js(`document.querySelector(".change-note textarea").focus()`);
  await t.type("Say hello properly");
  await t.js(`${button("Add comment")}.click()`);
  await t.js(`${button("Send the comment")}.click()`);
  await t.until(`(async () => (await ${c}.request({ t: "read", id: ${a.id}, lines: 80 })).text.includes("b.txt:1"))()`, "the comment in the agent's pane");
  // Done (its folder free again: the editor takes typing): an edit, saved with Ctrl+S, is on disk.
  await t.until(`(async () => (await ${c}.request({ t: "list" })).panes.find((p) => p.id === ${a.id})?.state === "done")()`, "its second turn done", 60000);
  await t.until(`document.querySelector(".changes .cm-content")?.getAttribute("aria-readonly") !== "true"`, "the editor editable");
  await t.js(`document.querySelector(".changes .cm-content").focus()`);
  await t.key("Ctrl+End");
  await t.type(" world");
  await t.key("Ctrl+S");
  for (let i = 0; i < 50 && !readFileSync(join(a.repo, "b.txt"), "utf8").includes("world"); i++) await sleep(200);
  assert.match(readFileSync(join(a.repo, "b.txt"), "utf8"), /world/, "saved");
  // Saved: nothing left to save, the editor keeps what was saved; a second edit, saved, keeps both.
  await t.until(`!${button("Save")} && (document.querySelector(".changes .cm-content")?.textContent ?? "").includes("world")`, "saved: no Save, the text kept");
  await sleep(2500); // a read of its changes again (every 2 s) leaves it as it is
  assert.ok(!(await t.js(`!!${button("Save")}`)) && (await t.js(`document.querySelector(".changes .cm-content").textContent`)).includes("world"), "still saved, still its text");
  await t.js(`document.querySelector(".changes .cm-content").focus()`);
  await t.key("Ctrl+End");
  await t.type(" again");
  await t.key("Ctrl+S");
  for (let i = 0; i < 50 && !readFileSync(join(a.repo, "b.txt"), "utf8").includes("world again"); i++) await sleep(200);
  assert.match(readFileSync(join(a.repo, "b.txt"), "utf8"), /world again/, "both edits saved");
  // Undone (asked first): the file it added is gone.
  await t.js(`${button("Undo file")}.click()`);
  await t.until(`(document.querySelector(".confirm .confirm-title")?.textContent ?? "").startsWith("Undo all of b.txt")`, "asked first");
  await t.js(`[...document.querySelectorAll(".confirm button")].find((b) => b.textContent === "Undo").click()`);
  for (let i = 0; i < 50 && existsSync(join(a.repo, "b.txt")); i++) await sleep(200);
  assert.ok(!existsSync(join(a.repo, "b.txt")), "undone");
  await axe(t, "the changes pane");
});
devStep("Files: the agent's folder, its changes marked, a file opens in the editor or its diff", async (t) => {
  const a = await agentInRepo(t, "files-repo", "fake: write b.txt hello\nfake: answer ok");
  assert.equal(a.wait().status, 0, "it finished");
  await t.js(`(() => { const e = document.querySelector('.stage [data-pane="${a.id}"]'); const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.x + 40, clientY: r.y + 60 })); })()`);
  await t.until(`[...document.querySelectorAll(".menu button")].some((b) => b.textContent.startsWith("Files"))`, "Files on its menu");
  await t.js(`[...document.querySelectorAll(".menu button")].find((b) => b.textContent.startsWith("Files")).click()`);
  const rows = `[...document.querySelectorAll(".files-tree [data-file]")].map((e) => e.dataset.file + ":" + (e.querySelector(".change-mark")?.textContent ?? "")).join(",")`;
  await t.until(`${rows} === "a.txt:,b.txt:A"`, "its files, the one it added marked").catch(async (e) => {
    throw new Error(`${e.message}: ${await t.js(rows)}`);
  });
  await t.js(`document.querySelector(".files [aria-label='Changed only']").click()`);
  await t.until(`${rows} === "b.txt:A"`, "changed only");
  await t.js(`document.querySelector(".files [aria-label='Changed only']").click()`);
  await t.until(`${rows}.startsWith("a.txt")`, "all again");
  await t.js(`document.querySelector('.files-tree [data-file="a.txt"]').click()`);
  await t.until(`(document.querySelector(".files .cm-content")?.textContent ?? "").includes("one")`, "a.txt in the editor");
  await t.js(`document.querySelector('.files-tree [data-file="b.txt"]').click()`);
  await t.until(`(document.querySelector(".files .cm-content")?.textContent ?? "").includes("hello") && !!document.querySelector(".files .cm-changedLine, .files .cm-insertedLine")`, "b.txt as its diff");
  await axe(t, "the files pane");
  // Its Changes pane open too: a comment added in Files is one of the same list, there at once.
  await openChanges(t, a.id);
  await t.until(`!!document.querySelector(".changes:not(.files)")`, "its Changes pane");
  await t.js(`[...document.querySelectorAll(".files button")].find((b) => b.textContent.trim().startsWith("Comment on")).click()`);
  await t.until(`!!document.querySelector(".files .change-note textarea")`, "the comment box");
  await t.js(`document.querySelector(".files .change-note textarea").focus()`);
  await t.type("From the Files pane");
  await t.js(`[...document.querySelectorAll(".files button")].find((b) => b.textContent.trim() === "Add comment").click()`);
  await t.until(`(document.querySelector(".changes:not(.files) .change-comments")?.textContent ?? "").includes("From the Files pane")`, "the comment in the Changes pane too");
});
devStep("Changes: while its agent works, read and comment only", async (t) => {
  const a = await agentInRepo(t, "busy-repo", "fake: write c.txt x\nfake: stall");
  await openChanges(t, a.id);
  await t.until(`(document.querySelector(".side-lock")?.textContent ?? "").includes("is working")`, "the line saying it works");
  await t.until(`document.querySelector(".changes .cm-content")?.getAttribute("aria-readonly") === "true"`, "the editor read-only");
  assert.ok(!(await t.js(`!!${button("Undo file")}`)), "no undo");
  assert.ok(await t.js(`!!${button("Comment on")}`), "comments still");
  await t.js(`(async () => (await import("/src/client.ts")).client.request({ t: "kill", id: ${a.id} }).then(() => 1))()`);
});
step("sessions: a past conversation listed, found by its folder, continued in its folder's workspace, in a new tab", async (t) => {
  const dir = join(state, "folder-ws");
  // A conversation of the fake account's (its home), as Claude keeps one: its folder, what was typed.
  const project = join(state, "fake-home", "projects", "e2e-past");
  mkdirSync(project, { recursive: true });
  const line = (v) => JSON.stringify(v) + "\n";
  writeFileSync(join(project, "e2e-past.jsonl"), line({ type: "user", isMeta: true, cwd: dir, message: { content: "Caveat" } }) + line({ type: "user", cwd: dir, message: { content: "E2E past conversation\nmore" } }));
  await t.js(`document.querySelector(".workspace").dataset.e2e = "first"`);
  await t.click(".workspace[data-e2e=first]"); // from another workspace
  const tabs = `[...document.querySelectorAll(".workspace")].find((e) => e.textContent.includes("folder-ws")) && document.querySelectorAll(".tabs .tab").length`;
  await t.js(`[...document.querySelectorAll(".sidebar .action")].find((e) => e.textContent.trim() === "Conversations").click()`);
  const row = `[...document.querySelectorAll(".sessions .ses-row")].find((e) => e.querySelector(".ses-title")?.textContent === "E2E past conversation")`;
  await t.until(`!!${row}`, "the conversation, by what was typed first");
  assert.equal(await t.js(`${row}.querySelector(".ses-meta").textContent`), "Fake · e2e · folder-ws", "its agent, account and folder");
  assert.match(await t.js(`${row}.closest("[role=group]").getAttribute("aria-label")`), /^Today$/, "under today");
  assert.ok(await t.js(`[...document.querySelectorAll(".sessions .nav-item .nav-name")].some((e) => e.textContent === "folder-ws")`), "its folder among the folders");
  await axe(t, "sessions");
  await t.type("folder-ws");
  await t.until(`document.querySelectorAll(".sessions .ses-row").length === 1 && !!${row}`, "found by its folder");
  await t.key("Enter");
  await t.until(`document.querySelector(".workspace.active")?.textContent.includes("folder-ws") && ${tabs} === 2`, "continued in its folder's workspace, in a new tab");
  await t.until(`${panes}.length === 1`, "its pane");
});
step("a conversation in a folder without a workspace continues in a new workspace on it; one is deleted from its right-click menu", async (t) => {
  const dir = join(state, "no-ws");
  mkdirSync(dir);
  const project = join(state, "fake-home", "projects", "e2e-elsewhere");
  mkdirSync(project, { recursive: true });
  const line = (v) => JSON.stringify(v) + "\n";
  writeFileSync(join(project, "e2e-elsewhere.jsonl"), line({ type: "user", cwd: dir, message: { content: "E2E elsewhere" } }));
  writeFileSync(join(project, "e2e-doomed.jsonl"), line({ type: "user", cwd: dir, message: { content: "E2E doomed" } }));
  const open = () => t.js(`[...document.querySelectorAll(".sidebar .action")].find((e) => e.textContent.trim() === "Conversations").click()`);
  const row = (title) => `[...document.querySelectorAll(".sessions .ses-row")].find((e) => e.querySelector(".ses-title")?.textContent === ${JSON.stringify(title)})`;
  await open();
  await t.until(`!!${row("E2E elsewhere")}`, "the conversation");
  await t.js(`${row("E2E elsewhere")}.click()`);
  await t.until(`document.querySelector(".workspace.active")?.dataset.path === ${JSON.stringify(dir)} && document.querySelectorAll(".tabs .tab").length === 1 && ${panes}.length === 1`, "a new workspace on its folder, the conversation in its tab");
  // Deleted: asked first, then gone from the list and from the agent's own files.
  await open();
  await t.until(`!!${row("E2E doomed")}`, "the other conversation");
  await t.js(`(() => { const r = ${row("E2E doomed")}.getBoundingClientRect(); ${row("E2E doomed")}.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.x + 20, clientY: r.y + 10 })); })()`);
  await t.until(`[...document.querySelectorAll(".menu button")].some((b) => b.textContent.includes("Delete conversation"))`, "its menu");
  await t.js(`[...document.querySelectorAll(".menu button")].find((b) => b.textContent.includes("Delete conversation")).click()`);
  await t.until(`!!document.querySelector(".confirm")`, "asked first");
  await t.js(`document.querySelector(".confirm .btn.danger").click()`);
  await t.until(`!${row("E2E doomed")} && !!${row("E2E elsewhere")}`, "off the list");
  assert.ok(!existsSync(join(project, "e2e-doomed.jsonl")), "its file deleted");
  assert.ok(existsSync(join(project, "e2e-elsewhere.jsonl")), "the other one kept");
  await t.js(`document.querySelector(".workspace").click()`);
  await t.until(`${panes}.length > 0`, "a workspace with panes");
});
devStep("Home's message box opens the Captain view with the message sent; the Captain answers, runs a kaptn command, and waits for the user to allow closing a pane (denied)", async (t) => {
  const c = `(await import("/src/client.ts")).client`;
  await t.js(`(async () => ${c}.request({ t: "setsetting", key: "captain_agent", value: "fake" }))()`);
  await t.js(`[...document.querySelectorAll(".sidebar .action")].find((e) => e.textContent.trim() === "Home").click()`);
  const chip = `.home-folder[data-path=${JSON.stringify(join(state, "folder-ws"))}]`;
  await t.until(`!!document.querySelector(${JSON.stringify(chip)})`, "the folder among the recent ones");
  await t.js(`document.querySelector(".home-captain .composer textarea").focus()`);
  await t.type("hello captain");
  await t.key("Enter");
  await t.until(`document.querySelector(".captain .msg-user")?.textContent === "hello captain"`, "the Captain view, the message sent");
  await t.until(`document.querySelector(".captain .msg-captain .md strong")?.textContent === "hello captain"`, "its answer");
  await t.until(`document.activeElement === document.querySelector(".captain .composer textarea")`, "the keyboard in the message box");
  // Lines after the first go on new lines of the same message (Shift+Enter).
  const say = async (...lines) => {
    await t.js(`document.querySelector(".captain .composer textarea").focus()`);
    for (const [i, line] of lines.entries()) {
      if (i) await t.key("Shift+Enter");
      await t.type(line);
    }
    await t.key("Enter");
  };
  await say("fake: run pane list");
  await t.until(`[...document.querySelectorAll(".msg-steps code")].some((e) => e.textContent === "kaptn pane list")`, "the command it ran");
  // A turn's steps: one line, the latest named; a click opens them all (what they printed shown),
  // Enter folds them again.
  const steps = `[...document.querySelectorAll(".msg-steps")].pop()`;
  assert.match(await t.js(`${steps}.querySelector("summary").textContent`), /^1 step.kaptn pane list$/, "how many, and the latest");
  assert.ok(await t.js(`!${steps}.open && [...document.querySelectorAll(".cap-turn")].every((e) => e.querySelectorAll(".msg-steps").length <= 1)`), "folded, one line a turn");
  await t.js(`${steps}.querySelector("summary").click()`);
  await t.until(`${steps}.open && !!${steps}.querySelector(".cap-tool pre")?.offsetHeight`, "the steps open, what they printed shown");
  await t.js(`${steps}.querySelector("summary").focus()`);
  await t.key("Enter");
  await t.until(`!${steps}.open`, "folded again from the keyboard");
  await say("fake: run pane close 99999");
  await t.until(`document.querySelector(".cap-ask")?.textContent.includes("Close pane 99999")`, "it asks first");
  await axe(t, "the Captain asking");
  await t.js(`[...document.querySelectorAll(".cap-ask button")].find((b) => b.textContent === "Deny").click()`);
  // Denied: the user's answer, not a failure (a quiet step, left folded).
  await t.until(`document.querySelector(".cap-ask.answered .muted")?.textContent === "Denied" && !!document.querySelector(".cap-tool.denied")`, "denied: the step says so");
  const denied = `document.querySelector(".cap-tool.denied").closest(".msg-steps")`;
  assert.ok(await t.js(`!${denied}.open && !${denied}.classList.contains("failed") && ${denied}.querySelector("summary").textContent.endsWith("kaptn pane close 99999denied by you")`), "folded, neutral, saying it was denied");
  // A step that fails opens by itself, saying why.
  await say("fake: run pane frob");
  await t.until(`document.querySelector(".msg-steps.failed")?.open && document.querySelector(".msg-steps.failed summary").textContent.trim().startsWith("Failed: ")`, "the failed step open by itself, saying why");
  assert.ok(await t.js(`!!document.querySelector(".cap-lane .msg-acts [aria-label='Copy the reply']") && [...document.querySelectorAll(".cap-lane .msg-act")].some((b) => b.textContent.trim() === "Retry")`), "a reply's Copy and Retry");
  // Allowed for this chat: the next close passes with a quiet line, until that's stopped.
  const open = `document.querySelector(".cap-ask:not(.answered)")`;
  await say("fake: run pane close 99998");
  await t.until(`${open}?.textContent.includes("Close pane 99998")`, "it asks again");
  await t.js(`[...${open}.querySelectorAll("button")].find((b) => b.textContent === "Allow for this chat").click()`);
  await t.until(`[...document.querySelectorAll(".cap-ask.answered .muted")].some((e) => e.textContent.startsWith("Allowed for this chat"))`, "allowed for the chat");
  await say("fake: run pane close 99997");
  const line = `[...document.querySelectorAll(".chat .msg-note")].find((e) => e.textContent.startsWith("Allowed: Close pane 99997"))`;
  await t.until(`!!${line}?.querySelector(".stop-allowing")`, "passed without a card, a quiet line saying so");
  assert.equal(await t.js(`!${open}`), true, "no card for it");
  await t.js(`${line}.querySelector(".stop-allowing").click()`);
  await t.until(`!document.querySelector(".chat .stop-allowing")`, "no longer allowed");
  // Claude's own check refusing a command doesn't cost the chat its reply.
  await say("fake: denied", "after the refusal");
  await t.until(`[...document.querySelectorAll(".captain .msg-captain .md strong")].pop()?.textContent === "after the refusal"`, "the reply after a refusal");
  // Stopped with a message still waiting: the chat says it wasn't read, the next message carries it.
  await say("fake: sleep 60000");
  await t.until(`!!document.querySelector(".captain .composer-stop")`, "working");
  await say("the waiting message");
  await t.until(`[...document.querySelectorAll(".captain .msg-user")].pop()?.textContent === "the waiting message"`, "the message sent");
  await t.js(`document.querySelector(".captain .composer-stop").click()`);
  await t.until(`document.querySelector(".captain")?.textContent.includes("You were stopped before these reached you")`, "what it didn't read shown");
  await say("after the stop");
  await t.until(`[...document.querySelectorAll(".captain .msg-captain .md strong")].pop()?.textContent.startsWith("[kaptn] You were stopped")`, "the next message carries it");
  // An `@` mention, picked from the list: the Captain gets what it stands for, the chat what was typed.
  await t.js(`document.querySelector(".captain .composer textarea").focus()`);
  await t.type("@folder-w");
  await t.until(`document.querySelector(".mentions .mention.sel .mention-label")?.textContent === "folder-ws"`, "the list, the folder first");
  await axe(t, "the mention list");
  await t.key("Enter");
  await t.until(`document.querySelector(".captain .composer textarea").value === "@folder-ws " && !document.querySelector(".mentions")`, "picked: its token typed in, the list closed");
  await t.type("look");
  await t.key("Enter");
  await t.until(`[...document.querySelectorAll(".chat .msg-user")].pop()?.textContent === "@folder-ws look"`, "the message as typed");
  const ctx = `([...document.querySelectorAll(".chat .msg-captain .md strong")].pop()?.textContent ?? "")`;
  await t.until(`${ctx}.startsWith("[context]")`, "the Captain told what it stands for");
  assert.equal(await t.js(ctx), `[context] @folder-ws = ${join(state, "folder-ws")}`);
  // What the Captain's chats kept has `text` (what a command of its printed, say).
  const kept = (text) => `(async () => { const c = (await import("/src/client.ts")).client; for (const t of (await c.request({ t: "captainthreads" })).threads) if (JSON.stringify((await c.request({ t: "captainthread", id: t.id })).events).includes(${JSON.stringify(text)})) return true; return false; })()`;
  // An agent that can change things, with no plan: refused.
  await say("fake: run pane spawn --agent fake --name e2e-unplanned --prompt hello");
  await t.until(kept("show the user your plan first"), "refused without a plan");
  // A plan before agents start: Edit sends it back with what to change; allowed, its agents start.
  const plan = `document.querySelector(".cap-ask.plan:not(.answered)")`;
  await say("fake: run plan look-around");
  await t.until(`${plan}?.textContent.includes("- look-around")`, "the plan, to allow first");
  await t.js(`[...${plan}.querySelectorAll("button")].find((b) => b.textContent === "Edit").click()`);
  await t.until(`document.activeElement?.matches(".cap-ask-note")`, "what to change, typed in place");
  await t.type("two agents instead");
  await t.key("Enter");
  await t.until(`[...document.querySelectorAll(".cap-ask.answered .muted")].some((e) => e.textContent === "Changed: two agents instead")`, "sent back with the change");
  await t.until(kept("wants this instead: two agents instead"), "the Captain told what to change");
  // An agent it starts: listed under its turn by name, as it is now; once the Captain read its
  // answer, its pane closes and it reads done (no link).
  await say("fake: run plan start-the-helper", "fake: run pane spawn --agent fake --name e2e-helper --prompt hello");
  await t.until(`${plan}?.textContent.includes("- start-the-helper")`, "the plan");
  // The crew, beside the chat: its button says something waits; there it's answered too, and goes
  // from both; then the agent it started and every step are listed there.
  await t.until(`/1 waiting/.test(document.querySelector(".cap-crew-btn.needs")?.textContent ?? "")`, "the crew's button: one waiting");
  await t.click(".cap-crew-btn");
  await t.until(`!!document.querySelector(".cap-crew .cap-ask.plan")`, "the plan in the crew");
  assert.equal(await t.js(`localStorage.getItem("captain-crew")`), "open", "the crew open, remembered");
  await axe(t, "the Captain's crew");
  await t.js(`[...document.querySelectorAll(".cap-crew .cap-ask.plan button")].find((b) => b.textContent === "Allow").click()`);
  await t.until(`!document.querySelector(".cap-crew .cap-ask") && !document.querySelector(".cap-ask.plan:not(.answered)")`, "allowed there, gone from both");
  await t.until(`[...document.querySelectorAll(".captain .cap-chat .msg-agent-name")].some((e) => e.textContent === "e2e-helper")`, "the agent it started, by name");
  await t.until(`[...document.querySelectorAll(".cap-crew .msg-agent-name")].some((e) => e.textContent === "e2e-helper") && [...document.querySelectorAll(".cap-crew-steps code")].some((e) => e.textContent.includes("pane spawn"))`, "the crew: the agent and its steps");
  await t.click(".cap-crew-head button[aria-label='Hide the crew']");
  await t.until(`!document.querySelector(".cap-crew") && localStorage.getItem("captain-crew") === ""`, "the crew hidden");
  const helper = Number(await t.js(`(async () => (await import("/src/client.ts")).client.request({ t: "list" }).then((m) => m.panes.find((p) => p.thread !== undefined)?.id))()`));
  assert.ok(helper > 0, "the window knows which chat started it");
  // The Captain's, not a workspace's: listed under the Captain, its card opening it beside the chat.
  assert.ok(!JSON.stringify((await daemon({ t: "layout" })).layout.workspaces).includes(`"pane":${helper}}`), "in no workspace");
  assert.equal((await daemon({ t: "layout" })).layout.names[helper], "e2e-helper", "named as it was started");
  await t.until(`!!document.querySelector(".sidebar .ws-chev[aria-label*='Captain']")`, "the Captain's list of agents");
  await t.click(".sidebar .ws-chev[aria-label*='Captain']");
  await t.until(`[...document.querySelectorAll(".sidebar .ws-pane")].some((e) => e.textContent.includes("e2e-helper"))`, "listed under the Captain");
  await t.js(`[...document.querySelectorAll(".captain .msg-agent")].find((e) => e.textContent.includes("e2e-helper")).click()`);
  await t.until(`!!document.querySelector(".captain .cap-helper .xterm")`, "beside the chat, its terminal");
  await t.click(".cap-helper button[aria-label=Hide]");
  await t.until(`!document.querySelector(".cap-helper")`, "hidden again (it goes on)");
  // With the crew open, the agent's terminal takes its place; the crew's button puts it back.
  await t.click(".cap-crew-btn");
  await t.until(`!!document.querySelector(".cap-crew")`, "the crew open");
  await t.js(`[...document.querySelectorAll(".captain .cap-chat .msg-agent")].find((e) => e.textContent.includes("e2e-helper")).click()`);
  await t.until(`!!document.querySelector(".captain .cap-helper .xterm") && !document.querySelector(".cap-crew") && document.querySelector(".cap-crew-btn")?.getAttribute("aria-expanded") === "false"`, "its terminal in the crew's place");
  await t.click(".cap-crew-btn");
  await t.until(`!document.querySelector(".cap-helper") && !!document.querySelector(".cap-crew")`, "the crew back, the terminal hidden");
  await t.click(".cap-crew-head button[aria-label='Hide the crew']");
  await t.until(`!document.querySelector(".cap-crew") && document.activeElement?.matches(".cap-crew-btn")`, "the crew hidden, the keyboard on its button");
  await t.until(`(async () => (await import("/src/client.ts")).client.request({ t: "list" }).then((m) => m.panes.some((p) => p.id === ${helper} && p.state === "done")))()`, "the agent done");
  await say(`fake: run pane result ${helper}`);
  await t.until(`[...document.querySelectorAll(".captain .msg-agent")].some((e) => e.disabled && e.textContent.includes("e2e-helper") && e.textContent.includes("done"))`, "closed: done");
  // A reply in Markdown, as chatbots write it: headings, lists (nested, tasks), a table, a highlighted
  // code block with its language and Copy, a quote, a link, a rule.
  await say("fake: markdown");
  const md = `[...document.querySelectorAll(".chat .msg-captain .md")].pop()`;
  await t.until(`!!${md}?.querySelector("table")`, "a reply in Markdown");
  const got = await t.js(`(() => { const m = ${md}; const q = (s) => m.querySelector(s); return JSON.stringify({
    h: q("h4")?.textContent, h2: q("h5")?.textContent, ol: m.querySelectorAll("ol > li").length, nested: m.querySelectorAll("ol > li ul > li").length,
    tasks: [...m.querySelectorAll(".md-check")].map((i) => i.getAttribute("aria-label")), th: [...m.querySelectorAll("th")].map((e) => e.style.textAlign), rows: m.querySelectorAll("tbody tr").length,
    lang: q(".md-code-lang")?.textContent, kw: q(".md-code .tok-k")?.textContent, comment: q(".md-code .tok-c")?.textContent, copy: !!q(".md-code [aria-label='Copy the code']"),
    quote: q("blockquote")?.textContent, link: q("a")?.getAttribute("href"), del: q("del")?.textContent, hr: !!q("hr"), code: q("p code")?.textContent }); })()`);
  assert.deepEqual(JSON.parse(got), {
    h: "Where the crew stands", h2: "Next", ol: 2, nested: 2, tasks: ["done", "not done"], th: ["left", "left", "right"], rows: 2,
    lang: "ts", kw: "const", comment: "// close the finished panes", copy: true,
    quote: "The Captain asks before anything risky.", link: "https://github.com/example/kaptn/pull/42", del: "gone", hr: true, code: "kaptn pane list",
  });
  await axe(t, "a reply in Markdown");
  // Only the log scrolls, never the window around it: after a long reply, and after Jump to latest.
  const still = `document.scrollingElement.scrollTop === 0 && document.querySelector(".app").getBoundingClientRect().top === 0`;
  assert.ok(await t.js(still), "the window unscrolled after a long reply");
  await t.js(`document.querySelector(".cap-log").scrollTop = 0`);
  await t.until(`!!document.querySelector(".cap-latest")`, "Jump to latest, scrolled up");
  await t.click(".cap-latest");
  await t.until(`(() => { const l = document.querySelector(".cap-log"); return l.scrollHeight - l.scrollTop - l.clientHeight < 48; })() && !document.querySelector(".cap-latest")`, "back at the newest");
  assert.ok(await t.js(still), "the window unscrolled after Jump to latest");
  if (process.env.E2E_SHOTS) await t.shot(join(process.env.E2E_SHOTS, "captain-chat.png"));
  // An alert (what a watch found) and a watch, set up once the user allows it: both on Home. The public
  // edition has no watches: the Captain is refused at once, the user not asked.
  await say("fake: run alert e2e-alert-text", "fake: run watch add --every 10m e2e-watch");
  const asked = `document.querySelector(".cap-ask:not(.answered)")`;
  if (DEV) {
    await t.until(`${asked}?.textContent.includes("Watch every 10 minutes: e2e-watch")`, "asked before a watch");
    await t.js(`[...${asked}.querySelectorAll("button")].find((b) => b.textContent === "Allow").click()`);
    await t.until(`(async () => (await import("/src/client.ts")).client.request({ t: "watches" }).then((m) => m.watches.some((w) => w.text === "e2e-watch")))()`, "the watch made");
  } else {
    await t.until(`[...document.querySelectorAll(".msg-steps.failed summary")].some((e) => e.textContent.includes("dev edition"))`, "the watch refused, saying why");
    assert.ok(await t.js(`!${asked}`), "no card for it");
  }
  // Home's Captain box has the chat as it stands (its last reply's first line: the Markdown one, or
  // its word on the agent it started, which may have finished meanwhile); a recent folder opens its
  // workspace.
  await t.js(`[...document.querySelectorAll(".sidebar .action")].find((e) => e.textContent.trim() === "Home").click()`);
  await t.until(`document.querySelector(".home-captain-thread")?.textContent === "hello captain" && !["", "No reply yet.", "Working on it…"].includes(document.querySelector(".home-said")?.textContent ?? "")`, "Home's Captain box");
  // The alert until cleared; the watch paused, then deleted.
  const homeLine = (text) => `[...document.querySelectorAll(".home .box-line")].find((e) => e.textContent.includes(${JSON.stringify(text)}))`;
  const press = (text, label) => t.js(`[...${homeLine(text)}.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(label)}).click()`);
  await t.until(`!!${homeLine("e2e-alert-text")}`, "the alert on Home");
  await press("e2e-alert-text", "Clear");
  await t.until(`!${homeLine("e2e-alert-text")}`, "cleared");
  if (DEV) {
    await t.until(`!!${homeLine("e2e-watch")}?.textContent.includes("every 10 minutes")`, "the watch on Home");
    await press("e2e-watch", "Pause");
    await t.until(`!!${homeLine("e2e-watch")}?.textContent.includes("paused")`, "paused");
    await press("e2e-watch", "Delete");
    await t.until(`!${homeLine("e2e-watch")}`, "deleted");
  }
  await t.until(`!!document.querySelector(${JSON.stringify(chip)})`, "the folders read again");
  await t.click(chip);
  await t.until(`!document.querySelector(".home")`, "the project's workspace");
});
devStep("what's typed to the Captain and not sent stays through another view; an agent that ends on its own says so", async (t) => {
  const box = (where) => `document.querySelector("${where} .composer textarea")`;
  await t.key("Ctrl+Shift+K");
  await t.until(`!!${box(".captain")}`, "the Captain view");
  await t.js(`${box(".captain")}.focus()`);
  await t.type("a draft kept");
  // Another view in its place (Usage: the active workspace stays the one the steps after expect).
  await t.key("Ctrl+Shift+U");
  await t.until(`!document.querySelector(".captain") && !!document.querySelector(".usage")`, "another view shown");
  await t.key("Ctrl+Shift+K");
  await t.until(`${box(".captain")}?.value === "a draft kept"`, "the draft back");
  // Home's message box is the same chat's: the same draft, cleared there for the steps after.
  await t.key("Ctrl+Shift+H");
  await t.until(`${box(".home")}?.value === "a draft kept"`, "on Home too");
  await t.js(`(() => { const b = ${box(".home")}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(b, ""); b.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  // An agent that ends by itself (not closed): said, not just gone.
  const exe = join(TARGET, "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
  const env = { ...process.env, KAPTN_STATE_DIR: state, KAPTN_PANE_ID: "", KAPTN_PANE_TOKEN: "" };
  // In the workspace the step before left shown (not a new one, for the steps after).
  const spawned = spawnSync(exe, ["pane", "spawn", "--agent", "fake", "--cwd", join(state, "folder-ws"), "--prompt", "fake: sleep 1500\nfake: crash"], { encoding: "utf8", env });
  assert.equal(spawned.status, 0, spawned.stderr);
  await t.until(`(document.querySelector(".status")?.textContent ?? "").includes("(pane ${spawned.stdout.trim()}) ended on its own with an error")`, "said");
  await t.click(".status");
  await t.until(`!document.querySelector(".status")`, "the message closed");
});
devStep("the Captain's chats: a new one started, renamed, pinned, found, walked with arrows, deleted", async (t) => {
  const rows = `[...document.querySelectorAll(".cap-thread")]`;
  const titles = `${rows}.map((e) => e.querySelector(".cap-thread-title").textContent)`;
  // The chats are a menu from the title; its shortcut from another view opens the Captain view
  // with it open, the keyboard in its search.
  await t.key("Ctrl+Shift+U");
  await t.until(`!document.querySelector(".captain")`, "another view");
  await t.key("Ctrl+Shift+J");
  await t.until(`!!document.querySelector(".captain .cap-list .cap-thread") && document.activeElement?.matches(".cap-search input")`, "the Captain view, the chats, the keyboard in their search");
  await t.key("Escape");
  await t.until(`!document.querySelector(".cap-list") && document.activeElement?.matches(".cap-fold")`, "closed by Escape, the keyboard back on its button");
  await t.click(".cap-new");
  await t.until(`!!document.querySelector(".cap-start") && document.activeElement === document.querySelector(".captain .composer textarea")`, "a new chat, the keyboard in its box");
  await axe(t, "a new Captain chat");
  await t.type("second chat");
  await t.key("Enter");
  await t.until(`document.querySelector(".cap-chat-title")?.textContent === "second chat"`, "the new chat open");
  await t.key("Ctrl+Shift+J");
  await t.until(`${rows}.length === 2 && document.querySelector(".cap-thread.on .cap-thread-title")?.textContent === "second chat"`, "listed");
  await t.js(`document.querySelector(".cap-thread.on").focus()`);
  await t.key("F2");
  await t.until(`!!document.querySelector(".cap-thread .rename")`, "renaming in place");
  await t.type("Renamed chat");
  await t.key("Enter");
  await t.until(`document.querySelector(".cap-thread.on .cap-thread-title")?.textContent === "Renamed chat" && document.querySelector(".cap-chat-title")?.textContent === "Renamed chat"`, "renamed");
  // Pin, rename and delete are in the row's menu (the menu key, Shift+F10 or a right-click).
  await t.js(`document.querySelector(".cap-thread.on").focus()`);
  await t.key("Shift+F10");
  await t.until(`!!document.querySelector(".menu")`, "the row's menu");
  await t.js(`[...document.querySelectorAll(".menu button")].find((b) => b.textContent.startsWith("Pin to the top")).click()`);
  await t.until(`document.querySelector(".cap-group")?.textContent === "Pinned" && ${titles}[0] === "Renamed chat"`, "pinned at the top");
  await t.js(`document.querySelector(".cap-search input").focus()`);
  await t.type("hello");
  await t.until(`${titles}.join() === "hello captain"`, "found by its title");
  await t.js(`(() => { const i = document.querySelector(".cap-search input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, ""); i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await t.until(`${rows}.length === 2`, "all of them again");
  await t.js(`document.querySelector(".cap-thread").focus()`);
  await t.key("ArrowDown");
  assert.equal(await t.js(`document.activeElement?.dataset.thread === ${rows}[1].dataset.thread`), true, "the arrow moves down the list");
  await t.click(".cap-thread.on", "right");
  await t.until(`!!document.querySelector(".menu")`, "its menu, right-clicked");
  await t.js(`[...document.querySelectorAll(".menu button")].find((b) => b.textContent.startsWith("Delete chat")).click()`);
  await t.until(`!!document.querySelector(".confirm .btn.danger")`, "asked first");
  await t.click(".confirm .btn.danger");
  await t.until(`${titles}.join() === "hello captain" && !!document.querySelector(".cap-start")`, "deleted, a new chat in its place");
  // A click elsewhere closes it; one picked there opens it, and closes it.
  await t.click(".captain .composer textarea");
  await t.until(`!document.querySelector(".cap-list")`, "closed by a click elsewhere");
  await t.click(".cap-chat-head .cap-fold");
  await t.until(`!!document.querySelector(".cap-thread")`, "open again, from the title");
  await t.click(".cap-thread");
  await t.until(`!document.querySelector(".cap-list") && document.querySelector(".cap-chat-title")?.textContent === "hello captain"`, "picked: open, the menu closed");
  // Left open with the view, it's closed when you come back.
  await t.key("Ctrl+Shift+J");
  await t.until(`!!document.querySelector(".cap-list")`, "open");
  await t.key("Ctrl+Shift+U");
  await t.until(`!document.querySelector(".captain")`, "another view");
  await t.key("Ctrl+Shift+K");
  await t.until(`!!document.querySelector(".captain .cap-chat-head")`, "back");
  assert.ok(!(await t.js(`!!document.querySelector(".cap-list")`)), "the menu closed");
});
devStep("memory: the folder's and the account's files, one written; one an agent changed meanwhile isn't saved over", async (t) => {
  const dir = join(state, "folder-ws");
  // The dev edition's (the one tested): in the sidebar, and on its shortcut.
  assert.ok(await t.js(`[...document.querySelectorAll(".sidebar .action")].some((e) => e.textContent.trim() === "Memory")`), "Memory in the sidebar");
  await t.key("Ctrl+Shift+M");
  const nav = `[...document.querySelectorAll(".memory .nav-head")].map((e) => e.textContent).join("|")`;
  await t.until(`${nav} === "This folder folder-ws|Fake e2e"`, "the folder's group, then the account's");
  await axe(t, "memory");
  const pick = (i) => t.js(`document.querySelectorAll(".memory .nav-item")[${i}].click()`);
  const type = (text) =>
    t.js(`(() => { const e = document.querySelector(".memory-text"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(e, ${JSON.stringify(text)}); e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  const save = ".memory-actions .btn.primary";
  await pick(0);
  await t.until(`document.querySelector(".memory .vs-file span")?.title === ${JSON.stringify(join(dir, "FAKE.md"))}`, "the folder's file");
  await type("folder rules");
  await t.click(save);
  await t.until(`document.querySelector(${JSON.stringify(save)}).disabled`, "saved");
  assert.equal(readFileSync(join(dir, "FAKE.md"), "utf8"), "folder rules");
  // The account's: the agent writes it after the window read it.
  const mine = join(state, "fake-home", "FAKE.md");
  await pick(1);
  await t.until(`(document.querySelector(".memory .vs-file span")?.title ?? "").replaceAll("\\\\", "/").endsWith("fake-home/FAKE.md")`, "the account's file (in its home)");
  writeFileSync(mine, "the agent's note");
  await type("mine");
  await t.click(save);
  await t.until(`/changed since you opened it/.test(document.querySelector(".memory .vs-warn")?.textContent ?? "")`, "refused: it changed");
  assert.equal(readFileSync(mine, "utf8"), "the agent's note", "not saved over");
  const row = `.sidebar .workspace[data-path=${JSON.stringify(dir)}]`;
  await t.click(row);
  await t.until(`!document.querySelector(".memory")`, "the workspace instead");
  await t.key("Ctrl+Shift+M");
  await t.until(`document.querySelectorAll(".memory .nav-item")[1]?.querySelector(".nav-count")?.textContent === "unsaved"`, "the edit kept while away");
  await pick(1);
  await t.click(save);
  await t.until(`/changed since you opened it/.test(document.querySelector(".memory .vs-warn")?.textContent ?? "")`, "still refused");
  await t.click(".memory-actions .btn:not(.primary)"); // Read it again
  await t.until(`document.querySelector(".memory-text")?.value === "the agent's note"`, "read again: the agent's note, the edit dropped");
  await t.click(row);
  await t.until(`!document.querySelector(".memory")`, "back to the workspace");
});
step("usage limits: switching accounts lists them to tick and order", async (t) => {
  const set = (key, v) => t.js(`(async () => (await import("/src/client.ts")).client.request({ t: "setsetting", key: "${key}", value: ${JSON.stringify(v)} }))()`);
  await set("switch_auto", true);
  await t.key("Ctrl+Shift+,");
  await t.until(`!!document.querySelector(".settings .switch-row")`, "the accounts to switch between");
  const row = `[...document.querySelectorAll(".settings .switch-row")].find((r) => r.textContent.includes("Fake · e2e"))`;
  await t.js(`${row}.querySelector("input").click()`);
  await t.until(`${row}.querySelector(".switch-rank").textContent === "1"`, "ticked: first");
  await axe(t, "usage limit settings");
  await t.key("Escape");
  await t.until(`!document.querySelector(".settings")`, "settings to close");
  await set("switch_accounts", []);
  await set("switch_auto", false);
});
devStep("worktree: an agent in a new worktree of the repo, its branch shown, .env copied; its changes reviewed, a comment sent, committed, a push without a remote said plainly; closing it merges its work back", async (t) => {
  // A repo, and a workspace on it (as "Choose folder…" would make).
  const repo = join(state, "wt-repo");
  mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@e2e", ...a], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("config", "user.name", "e2e"); // the user's commits from the review: never the machine's identity
  git("config", "user.email", "e2e@e2e");
  writeFileSync(join(repo, ".env"), "KEY=1\n");
  const c = `(await import("/src/client.ts")).client`;
  await t.js(`(async () => { const c = ${c}; const { layout, rev } = await c.request({ t: "layout" }); const tab = "t-repo";
    layout.workspaces.push({ id: "w-repo", path: ${JSON.stringify(repo)}, tab, tabs: [{ id: tab, root: null }] });
    await c.request({ t: "setlayout", layout, rev }); c.onOpen(); })()`);
  await t.until(`[...document.querySelectorAll(".workspace")].some((e) => e.textContent.includes("wt-repo"))`, "the repo's workspace");
  await t.js(`[...document.querySelectorAll(".workspace")].find((e) => e.textContent.includes("wt-repo")).click()`);
  await t.until(`!!document.querySelector(".empty")`, "its empty tab");
  // From the palette (the new-pane picker keeps to terminals and agents).
  await t.key("Ctrl+Shift+P");
  await t.until(`!!document.querySelector(".palette")`, "the palette");
  await t.type("New pane in a worktree");
  await t.key("Enter");
  await t.until(`document.querySelector(".palette-title")?.textContent === "New pane in a worktree"`, "what, in the worktree");
  await t.js(`[...document.querySelectorAll(".palette li[role=option]")].find((e) => e.textContent.includes("Fake")).click()`); // the fake agent (comments are sent to an agent, not a shell)
  await t.until(`(document.querySelector(".leaf-branch")?.textContent.trim() ?? "").startsWith("kaptn/fake-")`, "its branch, in its header");
  const branch = await t.js(`document.querySelector(".leaf-branch").textContent.trim()`);
  const tree = join(state, `wt-repo-${branch.slice("kaptn/".length)}`);
  assert.equal(readFileSync(join(tree, ".env"), "utf8"), "KEY=1\n", ".env copied in");
  writeFileSync(join(tree, "work.txt"), "the pane's work\n"); // left uncommitted: committed when merged
  // Its changes (from its branch, in its header): its Changes pane beside it; a comment on a line goes to the pane.
  await t.click(".leaf-branch");
  const work = `[...document.querySelectorAll(".change-files button")].find((b) => b.textContent.includes("work.txt"))`;
  await t.until(`!!${work}`, "its changes: the new file");
  await axe(t, "changes");
  await t.js(`${work}.click()`);
  await t.until(`!!document.querySelector(".changes .cm-content")`, "its diff, in the editor");
  await t.js(`${button("Comment on line 1")}.click()`);
  await t.until(`!!document.querySelector(".change-note textarea")`, "the comment box");
  await t.js(`document.querySelector(".change-note textarea").focus()`);
  await t.type("E2E-REVIEW: say more");
  await t.js(`${button("Add comment")}.click()`);
  await t.until(`!!${button("Send the comment")}`, "the comment, kept");
  await t.js(`${button("Send the comment")}.click()`);
  const paneId = await t.js(`+document.querySelector(".leaf-branch").closest("[data-pane]").dataset.pane`);
  await t.until(`(async () => { const r = await ${c}.request({ t: "read", id: ${paneId}, lines: 80 }); return r.text.includes("E2E-REVIEW: say more") && r.text.includes("work.txt:1"); })()`, "the pane got it, where it is");
  // Committed from its Changes pane, as the user; pushing with no remote says what to do.
  await t.until(`!!document.querySelector(".change-ship")`, "the branch's actions");
  await t.js(`${button("Commit…")}.click()`);
  await t.until(`document.activeElement?.matches(".change-ship textarea")`, "the commit message box");
  await t.type("E2E commit");
  await t.key("Ctrl+Enter");
  await t.until(`(document.querySelector(".status")?.textContent ?? "").startsWith("Committed on ${branch}")`, "committed");
  assert.equal(execFileSync("git", ["log", "-1", "--format=%s %an", branch], { cwd: repo, encoding: "utf8" }).trim(), "E2E commit e2e");
  await t.js(`${button("Push")}.click()`);
  await t.until(`(document.querySelector(".status")?.textContent ?? "").includes("no remote called origin")`, "no remote: said plainly");
  await t.js(`document.querySelector(".changes").closest("[data-pane]").querySelector('.leaf-head .x[aria-label="Close"]').click()`);
  await t.until(`!document.querySelector(".changes")`, "its Changes pane closed");
  // Reload: a new pane in its place, on the same worktree.
  const was = (await t.js(panes))[0];
  await t.click(`.stage [data-pane] .leaf-head .x[aria-label="Reload"]`);
  await t.until(`${panes}.length === 1 && ${panes}[0] !== ${was} && document.querySelector(".leaf-branch")?.textContent.includes("${branch}")`, "reloaded in place, its worktree kept");
  await t.click(`.stage [data-pane] .leaf-head .x[aria-label="Close"]`);
  await t.until(`document.querySelector(".palette-title")?.textContent.includes("the worktree on ${branch}")`, "asked: keep, merge or delete");
  await t.key("2"); // merge
  await t.until(`!document.querySelector(".stage [data-pane]") && (document.querySelector(".status")?.textContent ?? "").startsWith("Merged ")`, "merged, the pane closed");
  assert.equal(readFileSync(join(repo, "work.txt"), "utf8").replace(/\r/g, ""), "the pane's work\n", "its work in the repo");
  assert.ok(!existsSync(tree), "its folder gone");
  assert.equal(git("branch", "--list", "kaptn/*").trim(), "", "its branch gone");
  await t.js(`document.querySelector(".workspace").click()`); // back where the panes are, for the steps after
  await t.until(`${panes}.length > 0`, "a workspace with panes");
});
devStep("a worktree whose pane closed without ending it: in Home's Needs you, reviewed there, then deleted", async (t) => {
  const repo = join(state, "wt-repo");
  const c = `(await import("/src/client.ts")).client`;
  const spawned = await t.js(`(async () => ${c}.request({ t: "spawn", cwd: ${JSON.stringify(repo)}, worktree: true }))()`);
  const tree = join(state, `wt-repo-${spawned.worktree.slice("kaptn/".length)}`);
  writeFileSync(join(tree, "left.txt"), "left behind\n");
  await t.js(`(async () => ${c}.request({ t: "kill", id: ${spawned.id} }).then(() => 1))()`);
  await t.until(`(async () => !(await ${c}.request({ t: "list" })).panes.some((p) => p.id === ${spawned.id}))()`, "its pane gone");
  await t.js(`[...document.querySelectorAll(".sidebar .action")].find((e) => e.textContent.trim() === "Home").click()`);
  const line = `[...document.querySelectorAll(".home .box-line")].find((e) => e.textContent.includes(${JSON.stringify(spawned.worktree)}))`;
  await t.until(`${line}?.textContent.includes("1 file not committed")`, "the worktree in Needs you, how far it's ahead");
  await t.js(`${line}.querySelector(".box-row").click()`);
  await t.until(`[...document.querySelectorAll(".review .vs-account .rv-path")].some((e) => e.textContent === "left.txt")`, "its changes");
  await t.key("Escape");
  await t.until(`!document.querySelector(".review")`, "the review closed");
  await t.js(`[...${line}.querySelectorAll(".btn")].find((b) => b.textContent === "Delete…").click()`);
  await t.until(`!!document.querySelector(".confirm .btn.danger")`, "asked first");
  await t.click(".confirm .btn.danger");
  await t.until(`!${line}`, "gone from Needs you");
  assert.ok(!existsSync(tree), "its folder gone");
  await t.js(`document.querySelector(".workspace").click()`);
  await t.until(`${panes}.length > 0`, "a workspace with panes");
});
devStep("an archived worktree: under Conversations, restored from its branch on origin into a pane in its workspace, off the list", async (t) => {
  // As kaptn leaves one archived: its branch pushed (to a local origin), its folder and local branch gone.
  const repo = join(state, "wt-repo");
  const bare = join(state, "wt-origin.git");
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git("remote", "add", "origin", bare);
  git("branch", "kaptn/e2e-done");
  git("push", "-q", "origin", "kaptn/e2e-done");
  git("branch", "-D", "kaptn/e2e-done");
  const path = join(state, "wt-repo-e2e-done");
  const entry = { repo, path, branch: "kaptn/e2e-done", base: "main", commit: "", cwd: path, pr: "https://github.com/o/r/pull/71", merged: true, workspace: "w-repo", workspace_name: "wt-repo", agent: null, account: null, session: null, title: "E2E archived task", at: Date.now() };
  writeFileSync(join(state, "archived.json"), JSON.stringify([entry]));
  await t.js(`[...document.querySelectorAll(".sidebar .action")].find((e) => e.textContent.trim() === "Conversations").click()`);
  await t.until(`!!document.querySelector(".sessions .arch-nav")`, "the archived worktrees, under the folders");
  await t.click(".sessions .arch-nav");
  const row = `[...document.querySelectorAll(".sessions .arch-row")].find((e) => e.querySelector(".ses-title")?.textContent === "E2E archived task")`;
  await t.until(`!!${row}`, "the archived task");
  assert.equal(await t.js(`${row}.querySelector(".ses-meta").textContent`), "kaptn/e2e-done · wt-repo · PR #71", "its branch, workspace and pull request");
  await axe(t, "archived worktrees");
  await t.js(`[...${row}.querySelectorAll(".btn")].find((b) => b.textContent === "Restore").click()`);
  await t.until(`[...document.querySelectorAll(".stage .leaf-branch")].some((e) => e.textContent.trim() === "kaptn/e2e-done")`, "a pane on its branch");
  await t.until(`document.querySelector(".workspace.active")?.textContent.includes("wt-repo")`, "in its workspace");
  assert.ok(existsSync(join(path, "README.md")), "its folder made again from origin");
  const c = `(await import("/src/client.ts")).client`;
  assert.equal(await t.js(`(async () => (await ${c}.request({ t: "archives" })).archived.length)()`), 0, "off the list");
  // Ended again, for the steps after.
  const id = await t.js(`(async () => (await ${c}.request({ t: "list" })).panes.find((p) => p.worktree === "kaptn/e2e-done").id)()`);
  await t.js(`(async () => ${c}.request({ t: "worktreeend", pane: ${id}, merge: false }).then(() => 1))()`);
  await t.until(`!${panes}.includes(${id})`, "its pane closed");
  await t.js(`document.querySelector(".workspace").click()`);
  await t.until(`${panes}.length > 0`, "a workspace with panes");
});
devStep("issues: two GitHub accounts, one signed in from Settings; a folder linked to one lists its issues; an agent started on one works on it in a worktree", async (t) => {
  const repo = join(state, "issue-repo");
  mkdirSync(repo);
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@e2e", "commit", "-q", "--allow-empty", "-m", "init");
  git("remote", "add", "origin", "https://github.com/e2e/demo.git");
  await editLayout((layout) => layout.workspaces.push({ id: "w-issues", path: repo, tab: "t-issues", tabs: [{ id: "t-issues", root: null }] }));
  // Its repository under its name in the sidebar (no account yet: github.com says GitHub).
  const repoLine = `[...document.querySelectorAll(".workspace")].find((e) => e.dataset.path === ${JSON.stringify(repo)})?.querySelector(".ws-repo")`;
  await t.until(`${repoLine}?.textContent === "e2e/demo"`, "its repository in the sidebar");
  assert.equal(await t.js(`${repoLine}.querySelector("svg").getAttribute("aria-label")`), "GitHub");
  // Settings: the usual gh login, then an account of kaptn's, signed in there.
  await t.key("Ctrl+Shift+,");
  await t.until(`!!document.querySelector(".settings")`, "settings");
  await t.js(`[...document.querySelectorAll(".settings-tabs [role=tab]")].find((b) => b.textContent === "Issue trackers").click()`);
  await t.until(`[...document.querySelectorAll(".settings .btn")].some((b) => b.textContent === "+ Use my gh login")`, "GitHub's accounts");
  await t.js(`[...document.querySelectorAll(".settings .btn")].find((b) => b.textContent === "+ Use my gh login").click()`);
  await t.until(`(document.querySelector(".settings .account-card .account-dir")?.textContent ?? "").includes("signed in as e2e")`, "the usual login, signed in");
  await t.js(`[...document.querySelectorAll(".settings .btn")].find((b) => b.textContent === "+ Add another account").click()`);
  await t.until(`document.activeElement?.name === "name"`, "the new account's name");
  await t.type("work");
  await t.key("Enter");
  // The sign-in (the fake gh's) ends by itself, and the accounts come back.
  await t.until(`[...document.querySelectorAll(".settings .account-dir")].some((e) => e.textContent.includes("signed in as e2e-work"))`, "the new account, signed in");
  await axe(t, "issue trackers");
  await t.key("Escape");
  await t.until(`!document.querySelector(".settings")`, "settings closed");
  // Issues: two accounts on github.com, so the folder needs one chosen.
  await t.js(`[...document.querySelectorAll(".sidebar .action")].find((e) => e.textContent.trim() === "Issues").click()`);
  await t.until(`!!document.querySelector(".issues")`, "the issues view");
  const pick = (sel, value) => t.js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await pick(".issues select[aria-label=Workspace]", repo);
  await t.until(`/several accounts/.test(document.querySelector(".issues-error")?.textContent ?? "")`, "asked which account");
  await pick(".issues-source select", "gh-work");
  await t.until(`[...document.querySelectorAll(".issues .box-row-text")].map((e) => e.textContent).join("|") === "#7 Crash on start|#8 Docs typo"`, "its issues, from the account chosen");
  await t.js(`document.querySelector(".issues-mine input").click()`);
  await t.until(`document.querySelectorAll(".issues .box-row-text").length === 1`, "only those assigned to it");
  await axe(t, "issues");
  // Agents ask kaptn for issues too.
  const exe = join(TARGET, "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
  const cli = spawnSync(exe, ["home", "issues"], { cwd: repo, encoding: "utf8", env: { ...process.env, KAPTN_STATE_DIR: state } });
  assert.match(cli.stdout, /^#7\tCrash on start\tbug, kaptn\t/m, cli.stderr);
  const labelled = spawnSync(exe, ["home", "issues", "--label", "kaptn", "--folder", repo], { encoding: "utf8", env: { ...process.env, KAPTN_STATE_DIR: state } });
  assert.deepEqual(labelled.stdout.trim().split("\n").map((l) => l.split("\t")[0]), ["#7"], labelled.stderr);
  // Picked up on their own: a Captain watch, set up from here once.
  const pickUp = `[...document.querySelectorAll(".issues-source button")].find((b) => b.textContent.startsWith("Pick up issues labelled"))`;
  await t.until(`!!${pickUp}`, "the pick-up button");
  await t.js(`${pickUp}.click()`);
  await t.until(`(document.querySelector(".issues-source")?.textContent ?? "").includes("picked up every 15 minutes")`, "the watch set up");
  const watch = (await daemon({ t: "watches" })).watches.find((w) => w.text.includes("labelled \"kaptn\"") && w.text.includes(repo));
  assert.equal(watch?.every, 15, "every quarter of an hour");
  await daemon({ t: "watchset", id: watch.id, remove: true }); // not run during the test
  // Started on #7: an agent in a worktree of its own, the issue in its header and in its task.
  await t.js(`[...document.querySelectorAll(".issues .box-line .btn")].find((b) => b.textContent === "Start").click()`);
  await t.until(`document.querySelector(".palette-title")?.textContent === "#7 · Which agent?"`, "which agent");
  await t.js(`[...document.querySelectorAll(".palette li[role=option]")].find((e) => e.textContent.includes("Fake")).click()`);
  await t.until(`document.querySelector(".stage .leaf-issue")?.textContent.trim() === "#7"`, "the issue, in its header");
  await t.until(`document.querySelector(".workspace.active")?.dataset.path === ${JSON.stringify(repo)}`, "in the folder's workspace");
  const c = `(await import("/src/client.ts")).client`;
  const pane = await t.js(`(async () => (await ${c}.request({ t: "list" })).panes.find((p) => p.issue?.number === 7))()`);
  assert.match(pane.worktree, /^kaptn\/fake-\d+-issue-7$/);
  await t.until(`(async () => (await ${c}.request({ t: "result", id: ${pane.id} }).catch(() => ({ text: "" }))).text.includes("read issue 7"))()`, "the agent read the issue");
  const tree = join(state, `issue-repo-${pane.worktree.slice("kaptn/".length)}`);
  const task = readFileSync(join(tree, ".kaptn", "in", `${pane.id}.md`), "utf8");
  assert.match(task, /Work on GitHub issue #7 in e2e\/demo\./);
  assert.match(task, /<issue title="Crash on start" author="reporter">/);
  assert.match(task, /<comment author="reporter"[^>]*>\nStill crashes\.\n<\/comment>/);
  // In its worktree too, the issue comes from the account the repository is linked to.
  const shown = spawnSync(exe, ["home", "issue", "7"], { cwd: tree, encoding: "utf8", env: { ...process.env, KAPTN_STATE_DIR: state } });
  assert.match(shown.stdout, /^#7 Crash on start\n[^]*\n--- reporter \([^)]*\)\nStill crashes\./, shown.stderr);
  // One agent per issue.
  const again = spawnSync(exe, ["pane", "spawn", "--agent", "fake", "--issue", "7", "--cwd", repo], { encoding: "utf8", env: { ...process.env, KAPTN_STATE_DIR: state } });
  assert.match(again.stderr, new RegExp(`issue #7 has an agent already, in pane ${pane.id}`));
  // Home's Your issues: every account's, the repository's workspace known; and for agents too.
  const mine = spawnSync(exe, ["home", "my-issues"], { encoding: "utf8", env: { ...process.env, KAPTN_STATE_DIR: state } });
  assert.equal(mine.stdout.trim().split("\n").length, 1, "listed once, though both accounts see it");
  const fields = mine.stdout.trim().split("\t");
  assert.deepEqual([fields[0], fields[1], fields[2], fields[4]], ["#7", "Crash on start", "e2e/demo", repo], mine.stderr);
  await t.js(`[...document.querySelectorAll(".sidebar .action")].find((e) => e.textContent.trim() === "Home").click()`);
  const yours = `document.querySelector(".home .box[aria-label='Your issues']")`;
  await t.until(`(${yours}?.querySelector(".box-row-text")?.textContent ?? "") === "#7 Crash on start" && !!${yours}.querySelector(".box-line .btn")`, "Your issues on Home, with Start");
  await axe(t, "home with your issues");
  await t.js(`(async () => ${c}.request({ t: "worktreeend", pane: ${pane.id}, merge: false }).then(() => 1))()`);
  await t.until(`!${panes}.includes(${pane.id})`, "its pane closed");
  await t.js(`document.querySelector(".workspace").click()`);
  await t.until(`${panes}.length > 0`, "a workspace with panes");
});
devStep("remote access: the door opened from Settings; a device paired with a one-time code may watch but only what it was allowed, and is cut off once removed", async (t) => {
  const port = 48259; // not the default: a kaptn of the user's may use that one
  await daemon({ t: "setsetting", key: "remote_port", value: port });
  await t.key("Ctrl+Shift+,");
  await t.until(`!!document.querySelector(".settings")`, "settings");
  await t.js(`[...document.querySelectorAll(".settings-tabs [role=tab]")].find((b) => b.textContent === "Remote access").click()`);
  await t.until(`!!document.querySelector(".settings [role=switch][aria-label='Let paired phones connect']")`, "the switch");
  await t.click(".settings [role=switch][aria-label='Let paired phones connect']");
  // Asked from here, not the page (it can't read another origin's answers).
  const door = () => fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok && r.text(), () => false);
  const untilDoor = async (open, what) => {
    for (let i = 0; i < 50 && !!(await door()) !== open; i++) await sleep(200);
    assert.equal(!!(await door()), open, what);
  };
  await untilDoor(true, "the door open");
  assert.match(await door(), /<title>kaptn<\/title>/, "serving the phone page");
  const sw = await fetch(`http://127.0.0.1:${port}/sw.js`);
  assert.equal(sw.headers.get("content-type"), "text/javascript", "and its service worker (notifications), as a script");
  await t.until(`[...document.querySelectorAll(".settings .set-row b")].some((b) => /^Tailscale isn't (installed|connected)$|^Your phone opens$|^This computer on Tailscale$/.test(b.textContent))`, "how Tailscale is");
  await t.until(`[...document.querySelectorAll(".settings .btn")].some((b) => b.textContent === "Show the code")`, "add a phone");
  await axe(t, "remote access");
  // Paired as watch-only (the switches turned off), from the link the code shows.
  for (const title of ["Answer", "Start and stop agents", "Type into terminals"]) await t.click(`.settings [role=switch][aria-label='${title}']`);
  await t.js(`[...document.querySelectorAll(".settings .btn")].find((b) => b.textContent === "Show the code").click()`);
  await t.until(`!!document.querySelector(".pairing-qr") && (document.querySelector(".pairing-link")?.textContent ?? "").includes("/?pair=")`, "the code, as a QR code and a link");
  const code = new URL(await t.js(`document.querySelector(".pairing-link").textContent`)).searchParams.get("pair");
  const pair = (c) => fetch(`http://127.0.0.1:${port}/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: c, name: "E2E phone" }) });
  assert.equal((await pair("nope")).status, 403, "a wrong code");
  const paired = await (await pair(code)).json();
  assert.ok(paired.token && paired.device.name === "E2E phone", JSON.stringify(paired));
  assert.equal((await pair(code)).status, 403, "the code works once");
  // Its connection: a window's token isn't taken at this door, its own key is.
  const { token } = JSON.parse(readFileSync(join(state, "daemon.json"), "utf8"));
  const refused = await new Promise((r) => { const w = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`); w.onopen = () => r(false); w.onerror = () => r(true); });
  assert.ok(refused, "the daemon's token opens nothing here");
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?device=${paired.token}`);
  await new Promise((r, e) => ((ws.onopen = r), (ws.onerror = e)));
  let rid = 0;
  const ask = (req) => new Promise((r) => { const id = ++rid; const on = (e) => { const m = JSON.parse(e.data); if (m.rid === id) (ws.removeEventListener("message", on), r(m)); }; ws.addEventListener("message", on); ws.send(JSON.stringify({ ...req, rid: id })); });
  assert.equal((await ask({ t: "list" })).t, "panes", "watching");
  assert.match((await ask({ t: "input", id: 1, data: "x" })).error ?? "", /isn't allowed/, "typing, not allowed it");
  assert.match((await ask({ t: "setsetting", key: "remote", value: false })).error ?? "", /isn't allowed/, "settings stay on the computer");
  // Its notifications, turned on and off from the phone: the computer's key to subscribe with, and
  // the subscription kept with the device (push.rs; the push service itself isn't reached here).
  const { key } = await ask({ t: "pushkey" });
  assert.match(key, /^[\w-]{87}$/, "a P-256 public key, base64url");
  assert.equal((await ask({ t: "pushkey" })).key, key, "the same one each time (phones subscribed with it)");
  const devices = () => JSON.parse(readFileSync(join(state, "devices.json"), "utf8"));
  const sub = { endpoint: "https://push.invalid/e2e", keys: { p256dh: key, auth: "AAAAAAAAAAAAAAAAAAAAAA" } };
  assert.match((await ask({ t: "pushset", sub: { ...sub, endpoint: "http://push.invalid/e2e" } })).error ?? "", /bad address/, "only an https push service");
  assert.equal((await ask({ t: "pushset", sub })).t, "ok", "subscribed");
  assert.equal(devices()[0].push.endpoint, sub.endpoint, "kept with the device");
  assert.equal((await ask({ t: "pushset", sub: null })).t, "ok", "unsubscribed");
  assert.ok(!devices()[0].push, "and gone");
  await t.js(`[...document.querySelectorAll(".settings .btn")].find((b) => b.textContent === "Done").click()`);
  await t.until(`[...document.querySelectorAll(".settings .device b")].some((b) => b.textContent === "E2E phone")`, "listed among the paired phones");
  const closed = new Promise((r) => (ws.onclose = () => r(true)));
  await t.js(`[...document.querySelectorAll(".settings .device .btn")].find((b) => b.textContent === "Remove").click()`);
  await t.js(`[...document.querySelectorAll(".settings .device .btn")].find((b) => b.textContent === "Remove?").click()`);
  assert.ok(await Promise.race([closed, sleep(5000).then(() => false)]), "cut off once removed");
  await t.click(".settings [role=switch][aria-label='Let paired phones connect']");
  await untilDoor(false, "the door closed");
  await t.key("Escape");
  await t.until(`!document.querySelector(".settings")`, "settings closed");
});
step("a pane closed from outside the window (`kaptn pane close`, the Captain) takes the tab it was alone in along", async (t) => {
  const exe = join(TARGET, "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
  const cli = (...a) => spawnSync(exe, ["pane", ...a], { encoding: "utf8", env: { ...process.env, KAPTN_STATE_DIR: state } });
  await t.key("Ctrl+Shift+1"); // the tabs, whatever the step before left shown
  const tabs = `document.querySelectorAll(".tabs .tab").length`;
  const before = await t.js(tabs);
  const id = cli("spawn", "--tab").stdout.trim();
  await t.until(`${tabs} === ${before + 1}`, "its tab");
  assert.equal(cli("close", id).status, 0);
  await t.until(`${tabs} === ${before}`, "its tab gone with it, no empty one left");
});
step("right-click on a workspace offers rename, change folder, open in the file manager and close", async (t) => {
  await t.click(".workspace", "right");
  assert.deepEqual(await t.js(`[...document.querySelectorAll(".menu li")].map((e) => e.textContent)`), ["Rename workspace", "Change workspace folder", "Workspace notepad", "Workspace notepad in a pane", "Open in File Explorer", "Close workspace"]);
  await t.key("Escape");
  await t.until(`!document.querySelector(".menu")`, "the menu to close");
});

step("notepads: a workspace's in a pop-up, then in a pane, with what an agent adds (`kaptn note`); Home's on Home and the Captain's a tab of its view (dev)", async (t) => {
  const exe = join(TARGET, "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
  const c = `(await import("/src/client.ts")).client`;
  const ws = await t.js(`(async () => (await ${c}.request({ t: "layout" })).layout.workspace)()`);
  const noteIs = (key, text) => `(async () => ((await ${c}.request({ t: "notes" })).notes[${JSON.stringify(key)}] ?? "") === ${JSON.stringify(text)})()`;
  await t.click('.tabs button[aria-label^="Workspace notepad"]');
  await t.until(focusIn(".notes-sheet textarea"), "the notepad pop-up, its text box focused");
  await t.type("buy milk");
  await t.until(noteIs(ws, "buy milk"), "saved as typed");
  // An agent in this workspace adds a line (its pane's workspace's notepad is its default).
  const [pane] = await t.js(panes);
  const added = spawnSync(exe, ["note", "add", "from", "an", "agent"], { encoding: "utf8", env: { ...process.env, KAPTN_STATE_DIR: state, KAPTN_PANE_ID: String(pane) } });
  assert.equal(added.status, 0, added.stderr);
  await t.until(`document.querySelector(".notes-sheet textarea").value === "buy milk\\nfrom an agent"`, "the agent's line shown");
  await t.js(`[...document.querySelectorAll(".notes-sheet button")].find((b) => b.textContent === "Open in a pane").click()`);
  await t.until(`!document.querySelector(".notes-sheet") && [...document.querySelectorAll(".stage .notepad textarea")].some((e) => e.value.startsWith("buy milk"))`, "the notepad in a pane");
  assert.ok(await t.js(`!!document.querySelector(".tabs .has-notes")`), "the tab bar's notepad button marked");
  const shown = spawnSync(exe, ["note", "--workspace", ws], { encoding: "utf8", env: { ...process.env, KAPTN_STATE_DIR: state } });
  assert.equal(shown.stdout.trim(), "buy milk\nfrom an agent", shown.stderr);
  if (!DEV) return; // Home and the Captain are the dev edition's
  // Home's is on Home (and no branches box there now).
  await t.key("Ctrl+Shift+H");
  await t.until(`!!document.querySelector(".home .notepad textarea")`, "Home's notepad");
  assert.ok(!(await t.js(`!!document.querySelector(".home .box[aria-label='Branches in flight']")`)), "no branches box on Home");
  await daemon({ t: "noteset", note: "home", text: "for home" });
  await t.until(`document.querySelector(".home .notepad textarea").value === "for home"`, "Home's note, set elsewhere, shown");
  // The Captain's: a tab of its view.
  await t.key("Ctrl+Shift+K");
  await t.until(`!!document.querySelector(".captain [role=tab]")`, "the Captain's tabs");
  await t.js(`[...document.querySelectorAll(".captain [role=tab]")].find((b) => b.textContent === "Notepad").click()`);
  await t.until(focusIn(".cap-notes textarea"), "the Captain's notepad");
  await t.type("ask about deploys");
  await t.until(noteIs("captain", "ask about deploys"), "the Captain's note saved");
  // Shift+arrows in a text field select its text (they point at tabs and rows elsewhere).
  await t.key("Shift+ArrowLeft");
  assert.ok(await t.js(`(() => { const e = document.activeElement; return e.matches(".cap-notes textarea") && e.selectionStart < e.selectionEnd; })()`), "Shift+Left selected text in the notepad");
  await axe(t, "the Captain's notepad");
  await t.js(`[...document.querySelectorAll(".captain [role=tab]")].find((b) => b.textContent === "Chats").click()`);
  await t.until(`!!document.querySelector(".captain .composer")`, "back to the chats");
  await t.js(`document.querySelector(".sidebar .workspace").click()`);
  await t.until(`!document.querySelector(".captain") && !!document.querySelector(".stage")`, "back to a workspace");
});

// ---- run ----
step("F6 walks the keyboard through the sidebar, the tabs and the panes; a row reached so keeps it", async (t) => {
  await t.key("F6");
  assert.equal(await t.js(where), "sidebar");
  await t.key("Enter"); // the workspace it's on: the keyboard stays on its row
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await t.js(where), "sidebar");
  await t.key("F6");
  assert.equal(await t.js(where), "tabs");
  await t.key("F6");
  await t.until(`(${where}) === "stage"`, "the focused pane");
  await t.key("Shift+F6");
  assert.equal(await t.js(where), "tabs");
  await t.key("F6");
  await t.until(`(${where}) === "stage"`, "back in the pane");
});
step("Shift+arrows point at a workspace or a tab (Enter goes there, back in its pane; Escape goes back); Shift+Alt+arrows walk the panes", async (t) => {
  const c = `(await import("/src/client.ts")).client`;
  const now = `(async () => { const l = (await ${c}.request({ t: "layout" })).layout; const w = l.workspaces.find((w) => w.id === l.workspace); return { ws: l.workspaces.indexOf(w), tab: w.tab, focus: w.tabs.find((t) => t.id === w.tab).focus }; })()`;
  const keysIn = `document.activeElement?.closest("[data-pane]")?.dataset.pane`;
  // Workspace 1, a new tab, two panes in it.
  await t.key("Ctrl+Shift+1");
  await t.click(".stage .leaf-body");
  await t.until(`(${where}) === "stage"`, "the first workspace's pane");
  for (const [chord, count] of [["Ctrl+Shift+T", `document.querySelectorAll(".tab").length`], ["Ctrl+Shift+D", `${panes}.length`]]) {
    const n = await t.js(count);
    await t.key(chord);
    await t.until(`!!document.querySelector(".palette")`, "the picker");
    await t.key("1"); // the last picked
    await t.until(`${count} > ${n}`, "the new pane");
  }
  await t.until(`(${where}) === "stage"`, "the new pane's keyboard");
  const tab = (await t.js(now)).tab;
  // Shift+Alt+arrows: the next pane takes the keyboard at once, from a pointed row too.
  const first = (await t.js(now)).focus;
  await t.key("Shift+Alt+ArrowRight");
  await t.until(`${now}.then((n) => n.focus !== ${first} && String(n.focus) === ${keysIn})`, "the next pane focused, with the keyboard");
  await t.key("Shift+ArrowDown");
  assert.equal(await t.js(where), "sidebar");
  await t.key("Shift+Alt+ArrowLeft");
  await t.until(`${now}.then((n) => n.focus === ${first} && String(n.focus) === ${keysIn})`, "from the pointer: back to the first pane, with the keyboard");
  // Down the sidebar: only the pointer moves; Enter goes there, and the keyboard to its pane.
  await t.key("Shift+ArrowDown");
  assert.equal(await t.js(where), "sidebar");
  assert.equal((await t.js(now)).ws, 0, "pointing doesn't switch");
  assert.ok(await t.js(`document.activeElement === document.querySelectorAll(".sidebar .workspace")[1]`), "the pointer on workspace 2");
  await t.key("Enter");
  await t.until(`${now}.then((n) => n.ws === 1)`, "workspace 2 shown");
  await t.until(`(${where}) === "stage"`, "the keyboard in its pane");
  await t.key("Ctrl+Shift+1");
  await t.until(`${now}.then((n) => n.ws === 0 && n.tab === ${JSON.stringify(tab)})`, "back in workspace 1, its new tab");
  await t.until(`(${where}) === "stage"`, "the keyboard in its pane");
  // Left along the tabs: Escape gives the keyboard back where it was; Enter goes there.
  await t.key("Shift+ArrowLeft");
  assert.equal(await t.js(where), "tabs");
  await t.key("Escape");
  await t.until(`(${where}) === "stage" && ${keysIn} === String(${first})`, "Escape: back in the same pane");
  assert.equal((await t.js(now)).tab, tab, "Escape went nowhere");
  await t.key("Shift+ArrowLeft");
  await t.key("Enter");
  await t.until(`${now}.then((n) => n.tab !== ${JSON.stringify(tab)})`, "the tab on the left shown");
  await t.until(`(${where}) === "stage"`, "the keyboard in its pane");
  // From the palette too: the pointer stays on the row once the palette has closed.
  await t.key("Ctrl+Shift+P");
  await t.until(`!!document.querySelector(".palette")`, "the palette");
  await t.type("Point down the sidebar");
  await t.until(`document.querySelector(".palette li[role=option].sel")?.textContent.includes("Point down the sidebar")`, "the command listed");
  await t.key("Enter");
  await t.until(`!document.querySelector(".palette") && (${where}) === "sidebar"`, "the pointer from the palette");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await t.js(where), "sidebar", "the pane didn't take the keyboard back");
  await t.key("Escape");
  await t.until(`(${where}) === "stage"`, "Escape: back in the pane");
  // Any command that moves the keyboard, from the palette: it stays where the command put it.
  await t.key("Ctrl+Shift+P");
  await t.until(`!!document.querySelector(".palette")`, "the palette");
  await t.type("Focus the next area");
  await t.until(`document.querySelector(".palette li[role=option].sel")?.textContent.includes("Focus the next area")`, "the command listed");
  await t.key("Enter");
  await t.until(`!document.querySelector(".palette") && (${where}) === "sidebar"`, "the next area from the palette");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await t.js(where), "sidebar", "the pane didn't take the keyboard back from F6");
  await t.click(".stage .leaf-body");
  await t.until(`(${where}) === "stage"`, "back in the pane");
});
step("Shift+arrows point at Settings' sections and on into Conversations' folders", async (t) => {
  const active = `document.activeElement?.textContent`;
  // Settings: only the pointer moves; Escape gives the keyboard back, and Settings stays; Enter goes there.
  await t.key("Ctrl+Shift+,");
  await t.until(`document.activeElement?.closest(".settings-tabs")?.isConnected`, "Settings' first section");
  const section = `document.querySelector(".settings-tabs .active").textContent`;
  const first = await t.js(section);
  await t.key("Shift+ArrowRight");
  const second = await t.js(active);
  assert.notEqual(second, first, "the pointer on the next section");
  assert.equal(await t.js(section), first, "pointing doesn't switch");
  await t.key("Escape");
  await t.until(`${active} === ${JSON.stringify(first)}`, "Escape: the keyboard back");
  assert.ok(await t.js(`!!document.querySelector(".settings-tabs")`), "Settings still open");
  await t.key("Shift+ArrowRight");
  await t.key("Enter");
  await t.until(`${section} === ${JSON.stringify(second)}`, "Enter: that section");
  await t.key("Escape");
  await t.until(`!document.querySelector(".settings-tabs")`, "Escape: Settings closed");
  // Conversations: from the search box, down the folders; Enter narrows to it, the keyboard in the search.
  await t.key("Ctrl+Shift+O");
  await t.until(`document.activeElement?.matches(".sessions input[type=search]")`, "the search box");
  await t.key("Shift+ArrowDown");
  assert.ok(await t.js(`document.activeElement === document.querySelectorAll(".vs-nav .nav-item")[1]`), "the pointer on the first folder");
  assert.ok(await t.js(`document.querySelector(".vs-nav .nav-item").getAttribute("aria-current") === "true"`), "pointing doesn't narrow");
  await t.key("Enter");
  await t.until(`document.querySelectorAll(".vs-nav .nav-item")[1].getAttribute("aria-current") === "true" && document.activeElement?.matches(".sessions input[type=search]")`, "the folder, the keyboard in the search");
  // Up past the list's top: the sidebar.
  await t.key("Shift+ArrowUp");
  await t.key("Shift+ArrowUp");
  assert.ok(await t.js(`!!document.activeElement?.closest(".sidebar")`), "on up into the sidebar");
  await t.key("Escape");
  await t.until(`document.activeElement?.matches(".sessions input[type=search]")`, "Escape: back in the search");
  await t.key("Ctrl+Shift+1");
  await t.until(`!document.querySelector(".sessions")`, "back in a workspace");
});
if (!DEV)
  step("the public edition leaves out the dev edition's features: not in the window, refused by the daemon", async (t) => {
    const labels = (sel) => t.js(`[...document.querySelectorAll(${JSON.stringify(sel)})].map((e) => e.textContent.trim())`);
    const side = await labels(".sidebar .action");
    for (const v of ["Home", "Captain", "Issues", "Flows", "Memory"]) assert.ok(!side.includes(v), `no ${v} in the sidebar`);
    for (const [key, view] of [["Ctrl+Shift+M", ".memory"], ["Ctrl+Shift+H", ".home"], ["Ctrl+Shift+K", ".captain"]]) {
      await t.key(key);
      await sleep(300);
      assert.ok(await t.js(`!document.querySelector("${view}")`), `${key} does nothing`);
    }
    // The palette lists none of their commands.
    await t.key("Ctrl+Shift+P");
    await t.until(`!!document.querySelector(".palette")`, "the palette");
    const listed = await labels(".palette li .label");
    for (const c of ["Home", "Captain", "The Captain's chats", "Issues", "Flows", "Flow runs", "Memory", "Changes", "Files", "New pane in a worktree…"]) assert.ok(!listed.includes(c), `no ${c} in the palette`);
    await t.key("Escape");
    // Settings: no issue trackers, remote access or agent options; no Captain; no retro themes.
    await t.key("Ctrl+Shift+,");
    await t.until(`!!document.querySelector(".settings")`, "settings");
    assert.deepEqual(await labels(".settings-tabs [role=tab]"), ["General", "Theme", "Accounts", "Keyboard shortcuts"]);
    assert.ok(!(await t.js(`document.querySelector(".settings").textContent.includes("Captain")`)), "no Captain settings");
    await t.click(".settings-tabs button:nth-child(2)");
    await t.until(`!!document.querySelector('[role="radiogroup"][aria-label="Theme"]')`, "the themes");
    assert.ok(!(await t.js(`document.querySelector(".settings").textContent.includes("Retro palettes")`)), "no retro palettes");
    await t.key("Escape");
    await t.until(`!document.querySelector(".settings")`, "settings to close");
    // The daemon refuses their requests, and `kaptn` with them.
    const refused = (req) => t.js(`(async () => (await import("/src/client.ts")).client.request(${JSON.stringify(req)}).then(() => "answered", (e) => e.message))()`);
    for (const req of [{ t: "flowruns" }, { t: "trackers" }, { t: "remotestatus" }, { t: "worktrees" }, { t: "memory", cwd: state }, { t: "captainsend", text: "hi" }, { t: "plan", steps: ["a"] }]) assert.match(await refused(req), /dev edition/, JSON.stringify(req));
    const exe = join(TARGET, "debug", `kaptn${process.platform === "win32" ? ".exe" : ""}`);
    const env = { ...process.env, KAPTN_STATE_DIR: state, KAPTN_PANE_ID: "", KAPTN_PANE_TOKEN: "" };
    const cli = spawnSync(exe, ["home", "worktrees"], { encoding: "utf8", env });
    assert.ok(cli.status !== 0 && /dev edition/.test(cli.stdout + cli.stderr), "kaptn home worktrees refused: " + cli.stdout + cli.stderr);
    const tree = spawnSync(exe, ["pane", "spawn", "--agent", "fake", "--worktree", "--prompt", "hi"], { encoding: "utf8", env });
    assert.ok(tree.status !== 0 && /dev edition/.test(tree.stdout + tree.stderr), "a worktree pane refused: " + tree.stdout + tree.stderr);
    const note = spawnSync(exe, ["note", "--home"], { encoding: "utf8", env });
    assert.ok(note.status !== 0 && /dev edition/.test(note.stdout + note.stderr), "Home's notepad refused: " + note.stdout + note.stderr);
  });
step("the palette says when nothing matches", async (t) => {
  await t.key("Ctrl+Shift+P");
  await t.until(`!!document.querySelector(".palette")`, "the palette");
  await t.type("zzqq");
  await t.until(`document.querySelector(".palette-none")?.textContent.includes("zzqq")`, "the empty state");
  await t.key("Escape");
  await t.until(`!document.querySelector(".palette")`, "the palette to close");
});
step("the sidebar collapses to icons and initials, its button and Ctrl+Shift+B, and expands again", async (t) => {
  await t.click(".sidebar .brand .icon-btn");
  await t.until(`!!document.querySelector(".sidebar.narrow") && document.querySelector(".sidebar").offsetWidth < 80 && !!document.querySelector(".sidebar .workspace .ws-initial")?.offsetWidth`, "a narrow rail with initials");
  await t.until(`document.querySelector(".sidebar .side-label")?.offsetWidth === 0`, "no names on it");
  await t.key("Ctrl+Shift+B");
  await t.until(`!document.querySelector(".sidebar.narrow") && document.querySelector(".sidebar .workspace-name")?.offsetWidth > 0`, "the names back");
});
step("Terminal… lists the terminals installed here; one picked runs in the new pane", async (t) => {
  const label = (text) => `[...document.querySelectorAll(".palette li[role=option]")].find((l) => l.querySelector(".label")?.textContent === ${JSON.stringify(text)})`;
  await t.key("Ctrl+Shift+T");
  await t.until(`!!${label("Terminal…")}`, "the picker, with Terminal…");
  await t.js(`${label("Terminal…")}.click()`);
  await t.until(`!!${label("Command Prompt")}`, "the terminals, Command Prompt among them");
  await t.js(`${label("Command Prompt")}.click()`);
  await t.until(`(async () => (await import("/src/client.ts")).client.request({ t: "list" }).then((m) => m.panes.some((p) => p.title === "cmd")))()`, "cmd in a new pane");
});
// E2E_ONLY="orchestrator": only the steps whose name has it (or one of "a|b"), and the first two,
// which every one needs.
const only = process.env.E2E_ONLY?.split("|");
if (only) steps.splice(0, steps.length, ...steps.filter(([name], i) => i < 2 || only.some((o) => name.includes(o))));
let failed = 0;
try {
  const t = await connect((await page()).webSocketDebuggerUrl);
  await t.until(`!!document.querySelector(".app")`, "the app to connect to its daemon", 60000);
  for (const [name, fn] of steps) {
    try {
      await fn(t);
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      const seen = await t.js(`JSON.stringify({ view: document.querySelector(".page-title")?.textContent, panes: ${panes}, status: document.querySelector(".status")?.textContent, popup: document.querySelector(".palette-title, .settings-title, .menu")?.textContent, focus: document.activeElement?.className })`);
      // E2E_SHOTS=<folder>: what the window looked like when a step failed.
      if (process.env.E2E_SHOTS) await t.shot(join(process.env.E2E_SHOTS, `fail-${failed}.png`));
      console.log(`FAIL ${name}\n     ${e.message}\n     on screen: ${seen}`);
    }
  }
  if (t.errors.length) {
    failed++;
    console.log(`FAIL page errors:\n     ${t.errors.join("\n     ")}`);
  }
  t.close();
} finally {
  shutdown();
}
console.log(failed ? `${failed} failed` : "e2e ok");
process.exit(failed ? 1 : 0);
