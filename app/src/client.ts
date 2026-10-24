// One WebSocket to the daemon, shared by every pane, plus the xterm instances.
// Terminals live outside React so re-shaping the split tree never tears them down.
import { invoke } from "@tauri-apps/api/core";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { linkify } from "./links";
import type { Msg, Reply, Req } from "./protocol";

/** `gl`: the WebGL renderer while the pane is on screen (browsers cap live WebGL contexts at ~16). */
type Entry = {
  term: Terminal;
  fit: FitAddon;
  el: HTMLDivElement;
  opened: boolean;
  gl?: WebglAddon;
  /** Its WebGL context goes back this long after the pane leaves the screen (see `hide`). */
  glTimer?: number;
  resizeTimer?: number;
  /** The size the daemon was last told. */
  sent?: string;
};

/** WebGL failed here once (no WebGL2): the DOM renderer from then on, without trying again. */
let noGl = false;

export const MAC = navigator.userAgent.includes("Mac");

/** Undo / redo as this platform spells them, as the bytes of Ctrl+Z / Ctrl+Y: Cmd+Z / Cmd+Shift+Z on
 *  macOS, Ctrl+Shift+Z (the other common redo) elsewhere. Plain Ctrl+Z / Ctrl+Y already are. The
 *  daemon turns them into the pane's agent's own keys (agents/*.toml, [keys]). */
function undoRedo(e: KeyboardEvent): string | undefined {
  if (e.code !== "KeyZ" || e.altKey) return;
  const [UNDO, REDO] = ["\u001a", "\u0019"]; // Ctrl+Z, Ctrl+Y
  if (MAC) return e.metaKey && !e.ctrlKey ? (e.shiftKey ? REDO : UNDO) : undefined;
  return e.ctrlKey && e.shiftKey && !e.metaKey ? REDO : undefined;
}

/** Editing keys as in a Windows terminal. Ctrl+C copies when text is selected (else it's ^C as usual).
 *  Ctrl+V is left to the browser, whose paste event xterm turns into a (bracketed) paste. With no
 *  text on the clipboard (an image), the program gets ^V and can read the clipboard itself. Undo and
 *  redo: see `undoRedo`. */
function editingKeys(term: Terminal, el: HTMLElement, sendRaw: (data: string) => void) {
  term.attachCustomKeyEventHandler((e) => {
    const seq = undoRedo(e);
    if (seq) {
      if (e.type === "keydown") sendRaw(seq);
      return false;
    }
    const plain = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
    if (plain && e.code === "KeyV") return false;
    if (plain && e.code === "KeyC" && term.hasSelection()) {
      if (e.type === "keydown") {
        void navigator.clipboard.writeText(term.getSelection());
        term.clearSelection();
      }
      return false;
    }
    return true;
  });
  el.addEventListener("paste", (e) => !e.clipboardData?.getData("text/plain") && sendRaw("\x16"), true);
  // The right button opens kaptn's pane menu and nothing else: neither xterm nor the program (one
  // that reads the mouse, like Claude Code, pastes on it) sees it.
  for (const type of ["mousedown", "mouseup"]) el.addEventListener(type, (e) => (e as MouseEvent).button === 2 && e.stopPropagation(), true);
}

/** The daemon answers terminal queries; xterm must not answer them a second time. */
function swallowQueries(term: Terminal) {
  const csi: { prefix?: string; intermediates?: string; final: string }[] = [
    { final: "n" }, { prefix: "?", final: "n" }, // DSR / cursor position
    { final: "c" }, { prefix: ">", final: "c" }, { prefix: "=", final: "c" }, // device attributes
    { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" }, // DECRQM
    { prefix: ">", final: "q" }, // XTVERSION
    { prefix: "?", final: "u" }, // kitty keyboard query
  ];
  csi.forEach((id) => term.parser.registerCsiHandler(id, () => true));
  [4, 10, 11, 12].forEach((n) => term.parser.registerOscHandler(n, (data) => data.includes("?")));
  term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true); // DECRQSS
  term.parser.registerDcsHandler({ intermediates: "+", final: "q" }, () => true); // XTGETTCAP
}

const FONT = '"Cascadia Mono", Consolas, Menlo, "DejaVu Sans Mono", monospace';
type TermLook = { fontFamily: string; fontSize: number; scrollback: number; screenReaderMode: boolean };

/** Gives a terminal's WebGL context back now, not when it's garbage collected. */
function dropGl(e: Entry) {
  if (!e.gl) return;
  e.el.querySelectorAll("canvas").forEach((c) => c.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext());
  e.gl.dispose();
  e.gl = undefined;
}

class Client {
  /** The one connection, from the moment it's opened (not only once it's open). */
  private ws?: WebSocket;
  private connecting = false;
  private rid = 0;
  private pending = new Map<number, (m: Msg) => void>();
  private terms = new Map<number, Entry>();
  private theme: ITheme = {};
  private look: TermLook = { fontFamily: FONT, fontSize: 13, scrollback: 10000, screenReaderMode: false };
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
      this.terms.forEach((e, id) => e.opened && this.attach(id));
      this.onOpen();
    };
    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        this.terms.get(new DataView(e.data).getUint32(0, true))?.term.write(new Uint8Array(e.data, 4));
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

  /** The terminal element for a pane; mount it into the DOM, then call `show`. */
  entry(id: number): Entry {
    let e = this.terms.get(id);
    if (e) return e;
    const term = new Terminal({
      theme: this.theme,
      ...this.look,
      allowProposedApi: true,
      // Text a program colors too faintly for the background (dim grey on dark) is lifted to a
      // readable contrast (WCAG's 4.5:1), whatever the theme.
      minimumContrastRatio: 4.5,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // Character widths as the pane's program and Windows' console count them (an emoji is 2 columns).
    // xterm's own are Unicode 6's: after an emoji every redraw lands a column off.
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    swallowQueries(term);
    linkify(
      term,
      (paths) => this.request({ t: "linkpaths", id, paths }).then((m) => m.paths),
      (target) => void this.request({ t: "openlink", id, target }).catch(this.report),
    );
    const el = document.createElement("div");
    editingKeys(term, el, (data) => this.send({ t: "input", id, data }));
    term.onData((data) => this.send({ t: "input", id, data }));
    // The view refits live. The daemon (and the program in the pane) hears of the first size at once,
    // then of the last one once it settles: every resize makes it reflow its scrollback and a TUI
    // repaint its whole screen, and until it hears, what the program draws is laid out for the old size.
    const tell = () => {
      const size = `${term.cols}x${term.rows}`;
      if (size !== e!.sent) this.send({ t: "resize", id, cols: term.cols, rows: term.rows });
      e!.sent = size;
    };
    term.onResize(() => {
      if (e!.resizeTimer === undefined) tell();
      clearTimeout(e!.resizeTimer);
      e!.resizeTimer = window.setTimeout(() => (tell(), (e!.resizeTimer = undefined)), 120);
    });
    el.className = "term";
    e = { term, fit, el, opened: false };
    this.terms.set(id, e);
    return e;
  }

  /** Opens (first time), fits and attaches a pane whose element is now in the DOM. */
  show(id: number) {
    const e = this.terms.get(id);
    if (!e) return; // dropped: a late resize callback must not resurrect it
    const first = !e.opened;
    if (first) {
      e.term.open(e.el);
      e.opened = true;
    }
    clearTimeout(e.glTimer);
    if (!e.gl && !noGl) {
      try {
        const gl = new WebglAddon();
        gl.onContextLoss(() => dropGl(e)); // the DOM renderer until the pane is shown again
        e.term.loadAddon(gl);
        e.gl = gl;
      } catch {
        noGl = true;
      }
    }
    e.fit.fit();
    if (first) this.attach(id);
  }

  /** The pane left the screen (other tab or workspace): its WebGL context goes back, a moment later.
   *  A split moves a pane in the page (hidden, then shown at once): it keeps its context. Browsers
   *  keep ~16 contexts and drop the oldest, maybe a pane on screen. */
  hide(id: number) {
    const e = this.terms.get(id);
    if (e) e.glTimer = window.setTimeout(() => dropGl(e), 1000);
  }

  private attach(id: number) {
    const e = this.entry(id);
    e.sent = `${e.term.cols}x${e.term.rows}`;
    this.send({ t: "attach", id, cols: e.term.cols, rows: e.term.rows });
  }

  /** Types `text` into the pane as a paste (bracketed, when the program asked for that). */
  paste(id: number, text: string) {
    this.terms.get(id)?.term.paste(text);
  }

  /** Puts the keyboard in the pane's terminal; false when it has none (a view). */
  focus(id: number) {
    this.terms.get(id)?.term.focus();
    return this.terms.has(id);
  }

  drop(id: number) {
    const e = this.terms.get(id);
    if (!e) return;
    clearTimeout(e.resizeTimer);
    clearTimeout(e.glTimer);
    dropGl(e);
    e.term.dispose();
    this.terms.delete(id);
  }

  /** The panes the daemon has, after (re)connecting: terminals of the others (ended meanwhile) go. */
  keep(ids: Set<number>) {
    [...this.terms.keys()].filter((id) => !ids.has(id)).forEach((id) => this.drop(id));
  }

  setTheme(t: ITheme) {
    this.theme = t;
    this.terms.forEach((e) => (e.term.options.theme = t));
  }

  /** The terminals' font, scrollback and screen reader mode (kaptn settings): every one now, and the
   *  ones to come. */
  setLook(family: string, fontSize: number, scrollback: number, screenReaderMode: boolean) {
    // A name typed in settings goes first, the built-in ones after it for what it lacks.
    const name = family.trim();
    const look = { fontFamily: name ? `${/[,"']/.test(name) ? name : `"${name}"`}, ${FONT}` : FONT, fontSize, scrollback, screenReaderMode };
    if (JSON.stringify(look) === JSON.stringify(this.look)) return;
    this.look = look;
    this.terms.forEach((e) => {
      Object.assign(e.term.options, look);
      if (e.opened) e.fit.fit();
    });
  }
}

export const client = new Client();
