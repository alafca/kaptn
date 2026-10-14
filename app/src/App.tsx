import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";

type Info = { port: number; token: string };
type Msg =
  | { t: "panes"; panes: { id: number; title: string }[] }
  | { t: "spawned"; id: number }
  | { t: "exit"; id: number }
  | { t: "error"; error: string };

const theme = { background: "#071324", foreground: "#c7bbb2", cursor: "#c7bbb2", selectionBackground: "#363331" };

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

export default function App() {
  const el = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const term = new Terminal({
      theme,
      fontFamily: '"Cascadia Mono", Consolas, Menlo, "DejaVu Sans Mono", monospace',
      fontSize: 13,
      scrollback: 10000,
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el.current!);
    try {
      term.loadAddon(new WebglAddon());
    } catch {
      // DOM renderer fallback
    }
    swallowQueries(term);
    fit.fit();

    let ws: WebSocket | undefined;
    let pane: number | undefined;
    let exited = false;
    let closed = false;
    const send = (m: object) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
    const size = () => ({ cols: term.cols, rows: term.rows });
    const spawn = () => send({ t: "spawn", ...size() });
    const attach = (id: number) => {
      pane = id;
      exited = false;
      send({ t: "attach", id, ...size() });
    };

    async function connect() {
      let info: Info;
      try {
        info = await invoke<Info>("daemon_info");
      } catch (e) {
        term.write(`\r\n\x1b[31m[kaptn] daemon: ${e}\x1b[0m\r\n`);
        return void setTimeout(connect, 2000);
      }
      ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws?token=${info.token}`);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => send({ t: "list" });
      ws.onmessage = (e) => {
        if (e.data instanceof ArrayBuffer) {
          const id = new DataView(e.data).getUint32(0, true);
          if (id === pane) term.write(new Uint8Array(e.data, 4));
          return;
        }
        const m: Msg = JSON.parse(e.data);
        if (m.t === "panes") m.panes.length ? attach(m.panes[0].id) : spawn();
        else if (m.t === "spawned") attach(m.id);
        else if (m.t === "exit" && m.id === pane) {
          exited = true;
          term.write("\r\n\x1b[2m[process exited, press any key for a new shell]\x1b[0m");
        } else if (m.t === "error") term.write(`\r\n\x1b[31m[kaptn] ${m.error}\x1b[0m\r\n`);
      };
      ws.onclose = () => {
        if (closed) return;
        term.write("\r\n\x1b[2m[kaptn] daemon disconnected, reconnecting…\x1b[0m");
        setTimeout(connect, 1000);
      };
    }

    term.onData((data) => {
      if (exited) {
        exited = false;
        return spawn();
      }
      if (pane !== undefined) send({ t: "input", id: pane, data });
    });
    term.onResize(({ cols, rows }) => pane !== undefined && send({ t: "resize", id: pane, cols, rows }));
    const ro = new ResizeObserver(() => fit.fit());
    ro.observe(el.current!);
    term.focus();
    connect();

    return () => {
      closed = true;
      ro.disconnect();
      ws?.close();
      term.dispose();
    };
  }, []);

  return <div className="pane" ref={el} />;
}
