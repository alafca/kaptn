// A small Markdown renderer for the Captain's answers: paragraphs, headings, lists, code blocks (each
// with a Copy button), and inline code, bold, italic and links. It makes React elements, never HTML
// from the text, so nothing in an answer can run in the window. Links open through `open` (the
// browser), not in the window.
import { useEffect, useState, type ReactNode } from "react";
import { Check, Copy as CopyIcon } from "lucide-react";

type Open = (url: string) => void;

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

function inline(text: string, open: Open): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const [all, code, bold, em, link, href, bare] = m;
    const k = m.index;
    if (code) out.push(<code key={k}>{code.slice(1, -1)}</code>);
    else if (bold) out.push(<strong key={k}>{inline(bold.slice(2, -2), open)}</strong>);
    else if (em) out.push(<em key={k}>{em.slice(1, -1)}</em>);
    else if (link || bare) {
      const url = href ?? bare!;
      out.push(
        <a key={k} href={url} onClick={(e) => (e.preventDefault(), open(url))}>
          {link ? link.slice(1, link.indexOf("](")) : url}
        </a>,
      );
    } else out.push(all);
    last = k + all.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const FENCE = /^```/;
const HEADING = /^#{1,6}\s/;
const ITEM = /^\s*([-*]|\d+[.)])\s/;

/** Lines from `i` while `keep` holds: them, and where they end. */
function run(lines: string[], i: number, keep: (l: string) => boolean): [string[], number] {
  const out: string[] = [];
  for (; i < lines.length && keep(lines[i]); i++) out.push(lines[i]);
  return [out, i];
}

/** The block starting at line `i`, and the line after it. */
function block(lines: string[], i: number, k: number, open: Open): [ReactNode, number] {
  const line = lines[i];
  if (FENCE.test(line)) {
    const [body, end] = run(lines, i + 1, (l) => !FENCE.test(l));
    return [
      <div key={k} className="md-code">
        <pre>
          <code>{body.join("\n")}</code>
        </pre>
        <Copy text={body.join("\n")} what="code" />
      </div>,
      end + 1,
    ];
  }
  if (HEADING.test(line)) return [<p key={k} className="md-h">{inline(line.replace(/^#+\s*/, ""), open)}</p>, i + 1];
  if (ITEM.test(line)) {
    const [items, end] = run(lines, i, (l) => ITEM.test(l));
    const List = /^\s*\d/.test(line) ? "ol" : "ul";
    return [
      <List key={k}>
        {items.map((t, j) => (
          <li key={j}>{inline(t.replace(/^\s*([-*]|\d+[.)])\s+/, ""), open)}</li>
        ))}
      </List>,
      end,
    ];
  }
  const [para, end] = run(lines, i, (l) => !!l.trim() && !FENCE.test(l) && !HEADING.test(l) && !ITEM.test(l));
  return [<p key={k}>{inline(para.join("\n"), open)}</p>, end];
}

/** Copies `text` to the clipboard, and says so for a moment. `what`: what it copies, for its label. */
export function Copy({ text, what }: { text: string; what: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button className="msg-act" aria-label={`Copy the ${what}`} title={`Copy the ${what}`} onClick={() => void navigator.clipboard.writeText(text).then(() => setDone(true))}>
      {done ? <Check size={13} aria-hidden /> : <CopyIcon size={13} aria-hidden />}
      <span aria-live="polite">{done ? "Copied" : "Copy"}</span>
    </button>
  );
}

/** `text` as Markdown. */
export function Markdown({ text, open }: { text: string; open: Open }) {
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; ) {
    if (!lines[i].trim()) {
      i++;
      continue;
    }
    const [node, next] = block(lines, i, blocks.length, open);
    blocks.push(node);
    i = next;
  }
  return <div className="md">{blocks}</div>;
}
