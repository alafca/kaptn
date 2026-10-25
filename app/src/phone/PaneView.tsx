// A pane on the phone: its screen as text (read again every second or two while shown; the
// computer's terminal keeps its size, so lines wrap to the phone's), and, if this phone may type, a
// line to send and the keys its state calls for (an agent asking: Allow or Deny; working: Stop).
import { useEffect, useRef, useState } from "react";
import { client } from "../client";
import type { Layout } from "../layout";
import { paneName, type PaneInfo, type Panes } from "../names";
import { Dot } from "../widgets";
import { fit } from "./screen";

/** The keys a pane's state calls for: an agent asking (its highlighted choice, or no), one working (stop). */
function keysFor(state: string): [string, string, string?][] {
  if (state === "needs") return [["Allow", "\r", "primary"], ["Deny", "\u001b"]];
  if (state === "working") return [["Stop", "\u001b"]];
  return [];
}

export function PaneView({ id, pane, layout, panes, typing, report }: { id: number; pane?: PaneInfo; layout: Layout | null; panes: Panes; typing: boolean; report: (e: Error) => void }) {
  const [text, setText] = useState("");
  const [line, setLine] = useState("");
  const screen = useRef<HTMLDivElement>(null);
  // Following the end, as a terminal does; scrolled up to read, it stays put.
  const follow = useRef(true);
  // ponytail: polled (every 1.5 s, only while the page shows and the pane is open); the pane's own
  // output stream (as the window attaches) if that ever lags.
  useEffect(() => {
    if (!pane) return;
    let on = true;
    const read = () => !document.hidden && client.request({ t: "read", id, lines: 120 }).then((m) => on && setText(m.text), () => {});
    void read();
    const t = setInterval(read, 1500);
    return () => ((on = false), clearInterval(t));
  }, [id, !pane]);
  useEffect(() => void (follow.current && screen.current?.scrollTo({ top: screen.current.scrollHeight })), [text]);
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };
  const input = (data: string) => void client.request({ t: "input", id, data }).catch(report);
  // An empty line is Enter alone.
  const send = () => (line ? void client.request({ t: "send", id, text: line }).then(() => setLine(""), report) : input("\r"));
  if (!pane) return <p className="settings-help">This pane is closed.</p>;
  const keys = typing ? keysFor(pane.state) : [];
  return (
    <section className="phone-pane" aria-label={paneName(layout, panes, id)}>
      <div className="phone-pane-head">
        <Dot state={pane.state} />
        <b>{paneName(layout, panes, id)}</b>
        {keys.map(([label, data, tone]) => (
          <button key={label} className={"btn " + (tone ?? "")} onClick={() => input(data)}>
            {label}
          </button>
        ))}
      </div>
      {pane.asking && <div className="phone-asking">{pane.asking}</div>}
      <div ref={screen} className="phone-screen mono" tabIndex={0} aria-label="Its screen" onScroll={onScroll}>
        {text.split("\n").map((l, i) => {
          const f = fit(l);
          return f === null ? <hr key={i} /> : <div key={i}>{f || " "}</div>;
        })}
      </div>
      {typing && (
        <form className="phone-send" onSubmit={(e) => (e.preventDefault(), send())}>
          <input aria-label="Send to the pane" placeholder="Message (empty: Enter)" enterKeyHint="send" autoCapitalize="off" autoCorrect="off" value={line} onChange={(e) => setLine(e.target.value)} />
          <button className="btn primary">Send</button>
        </form>
      )}
    </section>
  );
}
