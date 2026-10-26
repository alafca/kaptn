// A pane on the phone: its screen as text (read again every second or two while shown; the
// computer's terminal keeps its size, so lines wrap to the phone's), and, if this phone may type, a
// line to send and what its state calls for: an agent asking, its question with a button per option
// (or Allow and Deny) and the keys to move about it; one working, Stop.
import { useEffect, useRef, useState } from "react";
import { client } from "../client";
import type { Layout } from "../layout";
import { paneName, type PaneInfo, type Panes } from "../names";
import { Dot } from "../widgets";
import { fit, menu, moves } from "./screen";

/** The keys for a question the options don't cover. */
const KEYS = [
  ["↑", "\u001b[A", "Up"],
  ["↓", "\u001b[B", "Down"],
  ["Tab", "\t", "Tab"],
  ["Esc", "\u001b", "Escape"],
  ["Enter", "\r", "Enter"],
] as const;
/** An option that's a line to type into, not a choice.
 *  ponytail: Claude Code's wording; the hook's AskUserQuestion input has the options, if this drifts. */
const TYPED = /^(type something|other)\.?$/i;
/** Between moving to an option and choosing it: the agent redraws in between (sent at once, it can
 *  take the Enter first, on the option that was highlighted). */
const SETTLE_MS = 300;

export function PaneView({ id, pane, layout, panes, typing, report }: { id: number; pane?: PaneInfo; layout: Layout | null; panes: Panes; typing: boolean; report: (e: Error) => void }) {
  const [text, setText] = useState("");
  const [line, setLine] = useState("");
  // Sent, until its screen or state changes: the answer isn't sent twice.
  const [sent, setSent] = useState(false);
  const screen = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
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
  useEffect(() => setSent(false), [text, pane?.state]);
  // Or a few seconds, when it didn't change (a key it ignored).
  useEffect(() => {
    if (!sent) return;
    const t = setTimeout(() => setSent(false), 4000);
    return () => clearTimeout(t);
  }, [sent]);
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };
  const input = (data: string) => (setSent(true), void client.request({ t: "input", id, data }).catch((e: Error) => (setSent(false), report(e))));
  // An empty line is Enter alone.
  const send = () => (line ? void client.request({ t: "send", id, text: line }).then(() => setLine(""), report) : input("\r"));
  if (!pane) return <p className="settings-help">This pane is closed.</p>;
  const asking = typing && pane.state === "needs";
  return (
    <section className="phone-pane" aria-label={paneName(layout, panes, id)}>
      <div className="phone-pane-head">
        <Dot state={pane.state} />
        <b>{paneName(layout, panes, id)}</b>
        {typing && pane.state === "working" && (
          <button className="btn" onClick={() => input("\u001b")}>
            Stop
          </button>
        )}
      </div>
      {pane.asking && !asking && <div className="phone-asking">{pane.asking}</div>}
      <div ref={screen} className="phone-screen mono" tabIndex={0} aria-label="Its screen" onScroll={onScroll}>
        {text.split("\n").map((l, i) => {
          const f = fit(l);
          return f === null ? <hr key={i} /> : <div key={i}>{f || " "}</div>;
        })}
      </div>
      {asking && <Ask id={id} question={pane.asking} text={text} sent={sent} input={input} report={report} onType={() => field.current?.focus()} />}
      {typing && (
        <form className="phone-send" onSubmit={(e) => (e.preventDefault(), send())}>
          <input ref={field} aria-label="Send to the pane" placeholder="Message" enterKeyHint="send" autoCapitalize="off" autoCorrect="off" value={line} onChange={(e) => setLine(e.target.value)} />
          <button className="btn primary">{line ? "Send" : "Enter"}</button>
        </form>
      )}
    </section>
  );
}

/** What an agent asks, to answer from the phone: a button per option of the menu on its screen (the
 *  one to type into: chosen, then typed below), else Allow (Enter) and Deny (Esc); and the keys. */
type AskProps = { id: number; question?: string; text: string; sent: boolean; input: (data: string) => void; report: (e: Error) => void; onType: () => void };
function Ask({ id, question, text, sent, input, report, onType }: AskProps) {
  const m = menu(text);
  // From the menu as it is now (the one shown was read up to a second and a half ago), by its words.
  const pick = async (option: string) => {
    const now = menu((await client.request({ t: "read", id, lines: 120 })).text);
    const to = now?.options.indexOf(option) ?? -1;
    if (!now || to < 0) return report(new Error("Its question changed: look again."));
    input(moves(now.at, to));
    if (TYPED.test(option)) return onType();
    setTimeout(() => input("\r"), SETTLE_MS);
  };
  return (
    <div className="phone-ask" role="group" aria-label="It asks you">
      {question && <p className="phone-ask-q">{question}</p>}
      <div className="phone-ask-options">
        {m ? (
          m.options.map((o, i) => (
            <button key={i} className="btn" aria-current={i === m.at} disabled={sent} onClick={() => void pick(o).catch(report)}>
              <span className="phone-ask-n">{i + 1}</span>
              {o}
            </button>
          ))
        ) : (
          <>
            <button className="btn primary" disabled={sent} onClick={() => input("\r")}>
              Allow
            </button>
            <button className="btn" disabled={sent} onClick={() => input("\u001b")}>
              Deny
            </button>
          </>
        )}
      </div>
      <div className="phone-keys">
        {KEYS.map(([label, data, name]) => (
          <button key={label} className="btn" aria-label={name} onClick={() => input(data)}>
            {label}
          </button>
        ))}
        <span className="phone-sent" role="status">
          {sent ? "Sent, waiting…" : ""}
        </span>
      </div>
    </div>
  );
}
