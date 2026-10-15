import { useEffect, useRef, useState } from "react";

export type Item = { label: string; hint?: string; keys?: string; run: () => void };

/** Keyboard list used by both the command palette and the new-pane picker. */
export function Palette(props: { title: string; items: Item[]; start?: number; filter?: boolean; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(props.start ?? 0);
  const items = props.items.filter((i) => i.label.toLowerCase().includes(q.toLowerCase()));
  useEffect(() => setSel(q ? 0 : (props.start ?? 0)), [q]);

  const pick = (i: Item | undefined) => {
    if (!i) return;
    props.onClose();
    i.run();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") setSel((s) => Math.min(items.length - 1, s + 1));
    else if (e.key === "ArrowUp") setSel((s) => Math.max(0, s - 1));
    else if (e.key === "Enter") pick(items[sel]);
    else if (e.key === "Escape") props.onClose();
    else if (!props.filter && /^[1-9]$/.test(e.key)) pick(items[+e.key - 1]);
    else return;
    e.preventDefault();
  };

  return (
    <div className="overlay" onMouseDown={props.onClose}>
      {/* preventDefault: clicks must not steal focus from the input that handles the keys */}
      <div className="palette" onMouseDown={(e) => (e.stopPropagation(), e.target !== e.currentTarget.querySelector("input") && e.preventDefault())}>
        <div className="palette-title">// {props.title}</div>
        <input
          autoFocus
          className={props.filter ? "" : "hidden-input"}
          value={q}
          placeholder="type to filter"
          onChange={(e) => props.filter && setQ(e.target.value)}
          onKeyDown={onKey}
        />
        <ul>
          {items.map((i, n) => (
            <li key={i.label} className={n === sel ? "sel" : ""} onMouseEnter={() => setSel(n)} onClick={() => pick(i)}>
              <span className="num">#{n + 1}</span>
              <span className="label">{i.label}</span>
              {i.hint && <span className="hint">{i.hint}</span>}
              {i.keys && <Keys k={i.keys} />}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** A keycap, e.g. <Keys k="Ctrl+Shift+D" /> renders as CTRL⇧D. */
export function Keys({ k }: { k: string }) {
  const caps = k.replace("Ctrl+", "CTRL").replace("Shift+", "⇧").replace("Alt+", "ALT");
  return <kbd>{caps.replace("PageUp", " PGUP").replace("PageDown", " PGDN")}</kbd>;
}

export type MenuItem = { label: string; run: () => void; danger?: boolean };

/** Right-click menu at (x, y). Any click outside, Escape, or picking an item closes it. */
export function ContextMenu(props: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && props.onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);
  const x = Math.min(props.x, window.innerWidth - 200);
  const y = Math.min(props.y, window.innerHeight - 36 * props.items.length - 16);
  return (
    <div className="menu-backdrop" onMouseDown={props.onClose} onContextMenu={(e) => (e.preventDefault(), props.onClose())}>
      <ul className="menu" style={{ left: x, top: y }} onMouseDown={(e) => e.stopPropagation()}>
        {props.items.map((i) => (
          <li key={i.label} className={i.danger ? "danger" : ""} onClick={() => (props.onClose(), i.run())}>
            {i.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** In-place text field: Enter or blur saves, Escape cancels (onDone(null)). */
export function Rename(props: { value: string; onDone: (v: string | null) => void }) {
  const done = useRef(false);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    props.onDone(v);
  };
  return (
    <input
      className="rename"
      autoFocus
      defaultValue={props.value}
      onFocus={(e) => e.target.select()}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(e.currentTarget.value);
        if (e.key === "Escape") finish(null);
      }}
      onBlur={(e) => finish(e.target.value)}
    />
  );
}

/** One-line question, e.g. a new account's name. Enter answers, Escape cancels. */
export function Ask(props: { title: string; placeholder?: string; onAnswer: (v: string) => void; onClose: () => void }) {
  return (
    <div className="overlay" onMouseDown={props.onClose}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-title">// {props.title}</div>
        <input
          autoFocus
          placeholder={props.placeholder}
          onKeyDown={(e) => {
            if (e.key === "Escape") props.onClose();
            if (e.key === "Enter" && e.currentTarget.value.trim()) {
              props.onClose();
              props.onAnswer(e.currentTarget.value.trim());
            }
          }}
        />
      </div>
    </div>
  );
}

const STATE_LABEL: Record<string, string> = { working: "working", needs: "needs you", done: "done" };

/** Status dot; nothing for idle. */
export function Dot({ state }: { state?: string }) {
  if (!state || !STATE_LABEL[state]) return null;
  return <span className={"dot " + state} title={STATE_LABEL[state]} />;
}
