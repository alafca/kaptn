// A pane on the phone: its screen as text (read again every second or two while shown; the
// computer's terminal keeps its size), and, if this phone may type, a line to send and the keys an
// agent's questions take.
import { useEffect, useRef, useState } from "react";
import { client } from "../client";
import type { Layout } from "../layout";
import { paneName, type PaneInfo, type Panes } from "../names";
import { Dot } from "../widgets";

/** Keys for answering an agent from a phone keyboard that lacks them. */
const KEYS: [string, string][] = [
  ["Enter", "\r"],
  ["Esc", "\u001b"],
  ["↑", "\u001b[A"],
  ["↓", "\u001b[B"],
  ["Tab", "\t"],
  ["Ctrl+C", "\u0003"],
];

export function PaneView({ id, pane, layout, panes, typing, report }: { id: number; pane?: PaneInfo; layout: Layout | null; panes: Panes; typing: boolean; report: (e: Error) => void }) {
  const [text, setText] = useState("");
  const [line, setLine] = useState("");
  const screen = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let on = true;
    const read = () => client.request({ t: "read", id, lines: 120 }).then((m) => on && setText(m.text), (e: Error) => on && setText(e.message));
    void read();
    const t = setInterval(read, 1500);
    return () => ((on = false), clearInterval(t));
  }, [id]);
  // The newest lines in view, as a terminal shows them.
  useEffect(() => void screen.current?.scrollTo({ top: screen.current.scrollHeight }), [text]);
  const input = (data: string) => void client.request({ t: "input", id, data }).catch(report);
  const send = () => {
    if (!line) return;
    void client.request({ t: "send", id, text: line }).then(() => setLine(""), report);
  };
  if (!pane) return <p className="settings-help">This pane is closed.</p>;
  return (
    <section className="phone-pane" aria-label={paneName(layout, panes, id)}>
      <div className="phone-pane-head">
        <Dot state={pane.state} />
        <b>{paneName(layout, panes, id)}</b>
        {pane.asking && <span className="phone-asking">{pane.asking}</span>}
      </div>
      <pre ref={screen} className="phone-screen mono" tabIndex={0} aria-label="Its screen">
        {text}
      </pre>
      {typing && (
        <>
          <div className="phone-keys">
            {KEYS.map(([label, data]) => (
              <button key={label} className="btn" onClick={() => input(data)}>
                {label}
              </button>
            ))}
          </div>
          <form className="phone-send" onSubmit={(e) => (e.preventDefault(), send())}>
            <input aria-label="Send to the pane" placeholder="Type, then send (Enter included)" value={line} onChange={(e) => setLine(e.target.value)} />
            <button className="btn primary">Send</button>
          </form>
        </>
      )}
    </section>
  );
}
