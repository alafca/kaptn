// Markdown for the Captain's answers, as chatbots write it (GFM): headings, paragraphs and line
// breaks, lists (nested, ordered, tasks), quotes, tables, rules, code blocks (highlighted, with their
// language and a Copy button), and inline code, bold, italic, strikethrough and links. It makes React
// elements, never HTML from the text, so nothing in an answer can run in the window. Links open
// through `open` (the browser), not in the window. A reply cut short (an unclosed fence, a table of
// only its head) still reads sensibly.
import { Fragment, memo, useEffect, useState, type ReactNode } from "react";
import { Check, Copy as CopyIcon, Square, SquareCheck } from "lucide-react";

type Open = (url: string) => void;

// ---- inline ----

const INLINE =
  /(?<code>`[^`\n]+`)|\\(?<esc>[\\`*_~[\]()#+\-.!|>])|\*\*(?<b1>.+?)\*\*|__(?<b2>.+?)__|~~(?<s>.+?)~~|\*(?<i1>[^*\s](?:[^*\n]*[^*\s])?)\*|(?<!\w)_(?<i2>[^_\s](?:[^_\n]*[^_\s])?)_(?!\w)|!?\[(?<lt>[^\]\n]+)\]\((?<lh>[^)\s]+)\)|(?<url>https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

/** Only web and mail links open; anything else (a file, a script) stays text. */
const SAFE = /^(https?:\/\/|mailto:)/i;

/** No `open` (inside a link's own text): plain text, since a link in a link would open twice. */
function link(k: number, text: ReactNode, url: string, open?: Open) {
  if (!open || !SAFE.test(url)) return <Fragment key={k}>{text}</Fragment>;
  return (
    <a key={k} href={url} title={url} onClick={(e) => (e.preventDefault(), open(url))}>
      {text}
    </a>
  );
}

/** One inline match as an element. */
function span(g: Record<string, string | undefined>, k: number, open?: Open): ReactNode {
  if (g.code) return <code key={k}>{g.code.slice(1, -1)}</code>;
  if (g.esc) return g.esc;
  if (g.b1 ?? g.b2) return <strong key={k}>{inline(g.b1 ?? g.b2!, open)}</strong>;
  if (g.s) return <del key={k}>{inline(g.s, open)}</del>;
  if (g.i1 ?? g.i2) return <em key={k}>{inline(g.i1 ?? g.i2!, open)}</em>;
  if (g.lt) return link(k, inline(g.lt), g.lh!, open);
  return link(k, g.url, g.url!, open);
}

function inline(text: string, open?: Open): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(span(m.groups!, m.index, open));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A paragraph's lines, each break kept (as chat replies mean them). */
const lined = (lines: string[], open: Open) => lines.map((l, i) => <Fragment key={i}>{i > 0 && <br />}{inline(l.trim(), open)}</Fragment>);

// ---- code ----

/** The few languages highlighted: their comments, string quotes and keywords. Others show plain. */
type Lang = { c?: string; q?: string; k?: string };
const C_LIKE = String.raw`\/\/.*|\/\*[\s\S]*?(?:\*\/|$)`;
const HASH = "#.*";
const JS: Lang = { c: C_LIKE, q: "\"'`", k: "const let var function return if else for while do break continue switch case default new class extends import from export as async await try catch finally throw typeof instanceof in of type interface enum true false null undefined this void yield" };
const LANGS: Record<string, Lang> = {
  js: JS, ts: JS, jsx: JS, tsx: JS, javascript: JS, typescript: JS,
  rust: { c: C_LIKE, q: '"', k: "fn let mut pub use mod struct enum impl trait for in if else match loop while return self Self crate super as where move ref const static async await dyn true false Some None Ok Err" },
  python: { c: HASH, q: "\"'", k: "def class return if elif else for while in not and or is import from as with try except finally raise lambda yield pass break continue None True False self async await" },
  sh: { c: HASH, q: "\"'", k: "if then else elif fi for in do done while case esac function return export local" },
  powershell: { c: HASH, q: "\"'", k: "function param if else elseif foreach for while return switch try catch finally throw" },
  json: { q: '"', k: "true false null" },
  toml: { c: HASH, q: "\"'", k: "true false" },
  css: { c: String.raw`\/\*[\s\S]*?(?:\*\/|$)`, q: "\"'" },
  c: { c: C_LIKE, q: "\"'", k: "if else for while do return break continue switch case default struct class public private protected static const void int char bool new delete true false null namespace using" },
};
const ALIAS: Record<string, string> = { rs: "rust", py: "python", bash: "sh", shell: "sh", zsh: "sh", console: "sh", ps1: "powershell", pwsh: "powershell", yaml: "toml", yml: "toml", ini: "toml", cpp: "c", cs: "c", java: "c", go: "c", jsonc: "json" };

const TOKENS = new Map<Lang, RegExp>();
/** The language's one pattern: comment | string | number | keyword. */
function tokens(l: Lang) {
  if (!TOKENS.has(l)) {
    const q = [...(l.q ?? "")].map((c) => `${c}(?:[^${c}\\\\\\n]|\\\\.)*(?:${c}|$)`).join("|") || "(?!)";
    const k = l.k ? String.raw`\b(?:${l.k.split(" ").join("|")})\b` : "(?!)";
    TOKENS.set(l, new RegExp(`(${l.c ?? "(?!)"})|(${q})|(\\b(?:0x[\\da-fA-F]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b)|(${k})`, "gm"));
  }
  return TOKENS.get(l)!;
}
const KIND = ["", "tok-c", "tok-s", "tok-n", "tok-k"];

/** `code` coloured for `lang` (a diff by its lines). */
function highlight(code: string, lang: string): ReactNode {
  if (lang === "diff") return code.split("\n").map((l, i) => <Fragment key={i}>{i > 0 && "\n"}<span className={/^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l) ? (l[0] === "+" ? "tok-add" : "tok-del") : l.startsWith("@@") ? "tok-k" : undefined}>{l}</span></Fragment>);
  const l = LANGS[ALIAS[lang] ?? lang];
  if (!l) return code;
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of code.matchAll(tokens(l))) {
    if (!m[0]) continue;
    if (m.index > last) out.push(code.slice(last, m.index));
    out.push(<span key={m.index} className={KIND[m.findIndex((g, i) => i > 0 && g !== undefined)]}>{m[0]}</span>);
    last = m.index + m[0].length;
  }
  if (last < code.length) out.push(code.slice(last));
  return out;
}

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  return (
    <div className="md-code">
      <div className="md-code-head">
        <span className="md-code-lang">{lang || "text"}</span>
        <Copy text={code} what="code" />
      </div>
      {/* focusable, so a long line scrolls from the keyboard */}
      <pre tabIndex={0}>
        <code>{highlight(code, lang.toLowerCase())}</code>
      </pre>
    </div>
  );
}

// ---- blocks ----

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:\s+(.*))?$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const indent = (l: string) => l.length - l.trimStart().length;
const blank = (l?: string) => !l?.trim();
const isTable = (lines: string[], i: number) => lines[i].includes("|") && TABLE_SEP.test(lines[i + 1] ?? "") && lines[i + 1].includes("-");
/** Whether line `i` starts a block other than a paragraph. */
const starts = (lines: string[], i: number) => [FENCE, HEADING, RULE, QUOTE, ITEM].some((r) => r.test(lines[i])) || isTable(lines, i);

type Parsed = [ReactNode, number];

function fence(lines: string[], i: number): Parsed {
  const [, mark, lang] = FENCE.exec(lines[i])!;
  const close = new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}\\s*$`);
  let end = i + 1;
  while (end < lines.length && !close.test(lines[end])) end++;
  // unclosed (a reply still coming in): the rest is code
  return [<CodeBlock code={lines.slice(i + 1, end).join("\n")} lang={lang} />, end + 1];
}

function heading(lines: string[], i: number, open: Open): Parsed {
  const [, hashes, text] = HEADING.exec(lines[i])!;
  // Inside a chat they sit under the view's own headings: h3 and down.
  const H = `h${Math.min(hashes.length + 2, 6)}` as "h3";
  return [<H className={`md-h md-h${Math.min(hashes.length, 4)}`}>{inline(text, open)}</H>, i + 1];
}

function quote(lines: string[], i: number, open: Open): Parsed {
  const body: string[] = [];
  for (; i < lines.length && (QUOTE.test(lines[i]) || (!blank(lines[i]) && body.length && !blank(body[body.length - 1]) && !starts(lines, i))); i++) body.push(lines[i].replace(QUOTE, ""));
  return [<blockquote>{blocks(body, open)}</blockquote>, i];
}

const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
const ALIGN = (c: string) => (/^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : /^:/.test(c) ? "left" : undefined);

function table(lines: string[], i: number, open: Open): Parsed {
  const head = cells(lines[i]);
  const align = cells(lines[i + 1]).map(ALIGN);
  let end = i + 2;
  while (end < lines.length && lines[end].includes("|") && !blank(lines[end])) end++;
  const row = (l: string, j: number) => (
    <tr key={j}>
      {head.map((_, c) => (
        <td key={c} style={{ textAlign: align[c] }}>
          {inline(cells(l)[c] ?? "", open)}
        </td>
      ))}
    </tr>
  );
  return [
    <div className="md-table" tabIndex={0}>
      <table>
        <thead>
          <tr>
            {head.map((h, c) => (
              <th key={c} style={{ textAlign: align[c] }}>
                {inline(h, open)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{lines.slice(i + 2, end).map(row)}</tbody>
      </table>
    </div>,
    end,
  ];
}

type Entry = { body: string[]; at: number };

/** Whether line `j` still belongs to item `it` (its own text indented under it, or a line run on). */
function within(lines: string[], j: number, it: Entry, base: number) {
  const l = lines[j];
  // a blank line, when the list goes on after it (more of this item, or the next one)
  if (blank(l)) {
    const next = lines.slice(j).find((x) => !blank(x));
    return next !== undefined && (indent(next) > base || (ITEM.test(next) && indent(next) === base));
  }
  if (indent(l) > base) return true;
  return !blank(it.body[it.body.length - 1]) && !starts(lines, j);
}

function list(lines: string[], i: number, open: Open): Parsed {
  const [, sp, marker] = ITEM.exec(lines[i])!;
  const base = sp.length;
  const ordered = /\d/.test(marker);
  const items: Entry[] = [];
  let j = i;
  for (; j < lines.length; j++) {
    const m = ITEM.exec(lines[j]);
    if (m && m[1].length === base && /\d/.test(m[2]) === ordered) items.push({ body: [m[3] ?? ""], at: m[0].length - (m[3] ?? "").length });
    else if (within(lines, j, items[items.length - 1], base)) items[items.length - 1].body.push(lines[j].replace(new RegExp(`^ {0,${items[items.length - 1].at}}`), ""));
    else break;
  }
  const List = ordered ? "ol" : "ul";
  return [
    <List start={ordered && parseInt(marker) !== 1 ? parseInt(marker) : undefined}>
      {items.map((it, k) => (
        <ListItem key={k} body={it.body} open={open} />
      ))}
    </List>,
    j,
  ];
}

function ListItem({ body, open }: { body: string[]; open: Open }) {
  const task = /^\[([ xX])\]\s+/.exec(body[0]);
  const rest = task ? [body[0].slice(task[0].length), ...body.slice(1)] : body;
  return (
    <li className={task ? "md-task" : undefined}>
      {/* a mark, not a field: the reply's list can't be ticked here */}
      {task && (task[1] !== " " ? <SquareCheck size={13} className="md-check done" role="img" aria-label="done" /> : <Square size={13} className="md-check" role="img" aria-label="not done" />)}
      {blocks(rest, open)}
    </li>
  );
}

function paragraph(lines: string[], i: number, open: Open): Parsed {
  let end = i + 1;
  while (end < lines.length && !blank(lines[end]) && !starts(lines, end)) end++;
  return [<p>{lined(lines.slice(i, end), open)}</p>, end];
}

/** The block at line `i`, and the line after it. */
function block(lines: string[], i: number, open: Open): Parsed {
  const l = lines[i];
  if (FENCE.test(l)) return fence(lines, i);
  if (HEADING.test(l)) return heading(lines, i, open);
  if (RULE.test(l)) return [<hr />, i + 1];
  if (QUOTE.test(l)) return quote(lines, i, open);
  if (isTable(lines, i)) return table(lines, i, open);
  if (ITEM.test(l) && (ITEM.exec(l)![3] !== undefined || indent(l) > 0)) return list(lines, i, open);
  return paragraph(lines, i, open);
}

function blocks(lines: string[], open: Open): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < lines.length; ) {
    if (blank(lines[i])) {
      i++;
      continue;
    }
    const [node, next] = block(lines, i, open);
    out.push(<Fragment key={i}>{node}</Fragment>);
    i = next;
  }
  return out;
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

/** `text` as Markdown, read again only when it (or `open`) changes. */
export const Markdown = memo(function Markdown({ text, open }: { text: string; open: Open }) {
  return <div className="md">{blocks(text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), open)}</div>;
});
