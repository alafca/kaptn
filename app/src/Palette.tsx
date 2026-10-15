import { useEffect, useState } from "react";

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
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-title">// {props.title}</div>
        <input
          autoFocus
          className={props.filter ? "" : "hidden-input"}
          value={q}
          placeholder="type to filter"
          onChange={(e) => props.filter && setQ(e.target.value)}
          onKeyDown={onKey}
          onBlur={(e) => e.target.focus()}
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
