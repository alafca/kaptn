// One WebSocket to the daemon, shared by the whole window (the panes' terminals, terminals.ts, write
// what comes for them) or by the phone page.
import { invoke } from "@tauri-apps/api/core";
import type { Msg, Reply, Req } from "./protocol";

export const MAC = navigator.userAgent.includes("Mac");

class Client {
  /** The one connection, from the moment it's opened (not only once it's open). */
  private ws?: WebSocket;
  private connecting = false;
  private rid = 0;
  private pending = new Map<number, (m: Msg) => void>();
  /** A pane's output, for its terminal (terminals.ts). */
  onBytes: (id: number, data: Uint8Array) => void = () => {};
  /** Every (re)connect, first: the panes' terminals attach again (terminals.ts). */
  onConnected: () => void = () => {};
  /** A pane ended: its terminal goes (terminals.ts). */
  onExited: (id: number) => void = () => {};
  /** The panes the daemon has, after (re)connecting: the others' terminals go (terminals.ts). */
  onLive: (ids: Set<number>) => void = () => {};
  /** Unsolicited messages: layout from another window, pane exits. */
  onEvent: (m: Msg) => void = () => {};
  /** Called after every (re)connect, once requests can be sent. */
  onOpen: () => void = () => {};
  /** A note on the connection (`kind`: a failure, or a wait that lasts until the next note). */
  onStatus: (s: string | null, kind?: "error" | "note" | "wait") => void = () => {};
  /** Whether the daemon runs an older build than this window's (kaptn was updated since it started). */
  onStale: (stale: boolean) => void = () => {};

  /** Where to connect: the window's daemon (Tauri starts it if need be), whether it's an older
   *  build. The phone page connects through kaptn's door for devices instead (phone/main.tsx). */
  locate: () => Promise<{ url: string; stale?: boolean }> = async () => {
    const info: { port: number; token: string; stale?: boolean } = await invoke("daemon_info");
    return { url: `ws://127.0.0.1:${info.port}/ws?token=${info.token}`, stale: info.stale };
  };

  /** Connects, once: a second connection would attach every pane again and write its output twice
   *  (doubled letters). Called while connected (an effect run again, a hot reload), it resyncs. */
  async connect() {
    if (this.ws) return void (this.ws.readyState === WebSocket.OPEN && this.onOpen());
    if (this.connecting) return;
    this.connecting = true;
    let info: { url: string; stale?: boolean };
    try {
      info = await this.locate();
    } catch (e) {
      this.onStatus(`Can't start kaptn: ${e}`, "wait");
      return void setTimeout(() => this.connect(), 2000);
    } finally {
      this.connecting = false;
    }
    const ws = new WebSocket(info.url);
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      this.onStatus(null);
      this.onStale(!!info.stale);
      this.onConnected();
      this.onOpen();
    };
    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        this.onBytes(new DataView(e.data).getUint32(0, true), new Uint8Array(e.data, 4));
        return;
      }
      const m: Msg & { rid?: number } = JSON.parse(e.data);
      if (m.t === "resync") return this.onOpen();
      const done = m.rid !== undefined && this.pending.get(m.rid);
      if (done) {
        this.pending.delete(m.rid!);
        done(m);
      } else this.onEvent(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      // Their replies died with the connection.
      this.pending.forEach((done) => done({ t: "error", error: "daemon disconnected" }));
      this.pending.clear();
      this.onStatus("Reconnecting to kaptn…", "wait");
      setTimeout(() => this.connect(), 1000);
    };
  }

  /** A request that failed, told in the window's toast (for actions with nowhere better to say it). */
  report = (e: Error) => this.onStatus(e.message, "error");

  /** Ends the daemon (an older build's, after an update); the connection comes back to this build's. */
  restart() {
    invoke("restart_daemon").catch((e) => this.onStatus(`Couldn't restart kaptn: ${e}`, "error"));
  }

  /** Sends a request without waiting for its reply (one that fails comes back as an error event). */
  send(m: Req & { rid?: number }) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  /** Sends a request and resolves with its reply; rejects with the daemon's message when it fails. */
  request<R extends Req>(m: R): Promise<Reply<R>> {
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("daemon not connected"));
    const rid = ++this.rid;
    return new Promise((resolve, reject) => {
      this.pending.set(rid, (reply) => (reply.t === "error" ? reject(new Error(reply.error)) : resolve(reply as Reply<R>)));
      this.send({ ...m, rid });
    });
  }
}

export const client = new Client();
