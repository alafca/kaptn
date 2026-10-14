// Daemon smoke test: spawn a shell, type, disconnect, reconnect, check the snapshot.
// usage: cargo build && node kaptn/smoke.mjs
import { execFileSync } from "node:child_process";
import assert from "node:assert";
import { fileURLToPath } from "node:url";

const exe = fileURLToPath(new URL(`../target/debug/kaptn${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
const { port, token } = JSON.parse(execFileSync(exe, ["ensure"]).toString());

function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  ws.binaryType = "arraybuffer";
  const msgs = [];
  let text = "";
  ws.onmessage = (e) => {
    if (typeof e.data === "string") msgs.push(JSON.parse(e.data));
    else text += new TextDecoder().decode(new Uint8Array(e.data).subarray(4));
  };
  const until = async (f, ms = 15000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 50))) {
      const v = f();
      if (v) return v;
    }
    throw new Error(`timeout; got text:\n${text}\nmsgs: ${JSON.stringify(msgs)}`);
  };
  const send = (m) => ws.send(JSON.stringify(m));
  return new Promise((res) => (ws.onopen = () => res({ ws, send, until, msgs, text: () => text })));
}

const a = await connect();
a.send({ t: "spawn", cols: 100, rows: 30 });
const { id } = await a.until(() => a.msgs.find((m) => m.t === "spawned"));
a.send({ t: "attach", id, cols: 100, rows: 30 });
await a.until(() => a.text().length > 0);
await new Promise((r) => setTimeout(r, 1500)); // shell prompt
const marker = `kaptn-${Date.now()}`;
a.send({ t: "input", id, data: `echo ${marker}-ok\r` });
await a.until(() => a.text().includes(`${marker}-ok`));
a.ws.close();

const b = await connect();
b.send({ t: "list" });
const { panes } = await b.until(() => b.msgs.find((m) => m.t === "panes"));
assert(panes.some((p) => p.id === id), "pane survived the disconnect");
b.send({ t: "attach", id, cols: 100, rows: 30 });
await b.until(() => b.text().includes(`${marker}-ok`));
b.send({ t: "kill", id });
await b.until(() => b.msgs.find((m) => m.t === "exit" && m.id === id));
b.ws.close();
console.log("smoke ok");
