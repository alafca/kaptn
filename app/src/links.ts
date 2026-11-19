// Links in a pane's terminal: web addresses, and paths of files and folders that are there (the
// daemon says which, kaptn/src/links.rs). They're underlined; Ctrl+click (Cmd+click on macOS) opens
// one: an address in the browser, a folder in the file manager, a file in its default app.
import type { IBufferLine, IDecoration, ILink, Terminal } from "@xterm/xterm";

const SEG = String.raw`[\p{L}\p{N}_.@+-]+`;
const ABS = String.raw`(?:[A-Za-z]:[\\/]|~[\\/]|/)(?:${SEG}[\\/])*${SEG}`;
const REL = String.raw`(?:\.{1,2}[\\/])?(?:${SEG}[\\/])+${SEG}`;
/** A line and column after a path (`:12:3`, `(12,3)`): kept, the daemon drops it. */
const LINE = String.raw`(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))?`;
const LINK = new RegExp(String.raw`https?://[^\s<>"'` + "`" + String.raw`]+|(?<![\p{L}\p{N}_.\\/:-])(?:${ABS}|${REL})${LINE}`, "gu");

/** The links in a line of text: where each starts, and whether it's a web address (else a path,
 *  which counts once the daemon says it's there). Punctuation after one isn't part of it. */
export function findLinks(text: string) {
  return [...text.matchAll(LINK)]
    .map((m) => ({ index: m.index, text: /\(\d+(?:,\d+)?\)$/.test(m[0]) ? m[0] : m[0].replace(/[.,;:!?'")\]}>]+$/u, ""), url: /^https?:/.test(m[0]) }))
    .filter((l) => l.url || /\p{L}/u.test(l.text)); // "10/21" is a date
}

/** A terminal line as text, with each character's column (a wide one takes two). */
function columns(line: IBufferLine, cols: number, cell: ReturnType<Terminal["buffer"]["active"]["getNullCell"]>) {
  let text = "";
  const col: number[] = [];
  for (let x = 0; x < cols; x++) {
    const c = line.getCell(x, cell);
    if (!c || c.getWidth() === 0) continue;
    const ch = c.getChars() || " ";
    for (let i = 0; i < ch.length; i++) col.push(x);
    text += ch;
  }
  return { text, col };
}

/** How long a path found missing isn't asked about again (it may be made any moment). */
const RECHECK_MS = 10_000;

/** Underlines `term`'s links and opens one on Ctrl+click: `ask` says which paths are there, `open`
 *  opens one. Only while it's on screen: what it returns scans it again (it's shown again). */
export function linkify(term: Terminal, ask: (paths: string[]) => Promise<string[]>, open: (target: string) => void): () => void {
  const key = navigator.userAgent.includes("Mac") ? "Cmd" : "Ctrl";
  // A program that takes the mouse (Claude Code full screen) gets the click and opens its own web
  // links: opening one here too opened it twice. A path it doesn't open: kaptn does.
  // ponytail: such a program that doesn't open web links leaves Ctrl+click on one doing nothing.
  const go = (e: MouseEvent, target: string) => (e.ctrlKey || e.metaKey) && (term.modes.mouseTrackingMode === "none" || !/^https?:/.test(target)) && open(target);
  // Links a program marks itself (OSC 8): the same click.
  term.options.linkHandler = { activate: go, allowNonHttpProtocols: true };
  /** Path → 0 if it's there, else when it was found missing. */
  const there = new Map<string, number>();
  const pending = new Set<string>();
  const known = (l: { url: boolean; text: string }) => l.url || there.get(l.text) === 0;

  const linksOn = (y: number) => {
    const buf = term.buffer.active;
    const line = buf.getLine(y);
    if (!line) return [];
    const cell = buf.getNullCell();
    const { text, col } = columns(line, term.cols, cell);
    return findLinks(text).map((l) => ({ ...l, x: col[l.index], end: col[l.index + l.text.length - 1], underlined: !!line.getCell(col[l.index], cell)?.isUnderline() }));
  };

  term.registerLinkProvider({
    provideLinks(y, done) {
      const links = linksOn(y - 1)
        .filter(known)
        .map(
          (l): ILink => ({
            range: { start: { x: l.x + 1, y }, end: { x: l.end + 1, y } },
            text: l.text,
            decorations: { pointerCursor: true, underline: true },
            activate: go,
            hover: () => term.element?.setAttribute("title", `${key}+click to open`),
            leave: () => term.element?.removeAttribute("title"),
          }),
        );
      done(links.length ? links : undefined);
    },
  });

  const askAbout = (paths: string[]) => {
    const now = Date.now();
    const fresh = [...new Set(paths)].filter((p) => !pending.has(p) && !(there.has(p) && (there.get(p) === 0 || now - there.get(p)! < RECHECK_MS))).slice(0, 200);
    if (!fresh.length) return;
    if (there.size > 5000) there.clear();
    fresh.forEach((p) => pending.add(p));
    ask(fresh)
      .then((found) => fresh.forEach((p) => there.set(p, found.includes(p) ? 0 : Date.now())))
      .catch(() => {})
      .finally(() => (fresh.forEach((p) => pending.delete(p)), later()));
  };

  // The links on screen stay underlined (the provider's underline shows only under the pointer),
  // unless the program underlined them itself. A full-screen program's screen (the alternate
  // buffer) can't hold them: there, only under the pointer.
  const shown = new Map<string, IDecoration>();
  /** An underline under columns x..end of buffer line y. */
  const underline = (y: number, x: number, end: number) => {
    const buf = term.buffer.active;
    const marker = term.registerMarker(y - buf.baseY - buf.cursorY);
    const d = marker && term.registerDecoration({ marker, x, width: end - x + 1, layer: "top" });
    if (!d) return marker?.dispose();
    d.onRender((el) => el.classList.add("term-link"));
    d.onDispose(() => marker.dispose());
    return d;
  };
  /** The screen's rows: each known link underlined (`want`: kept), each path not yet known in `unsure`. */
  const underlineAll = (want: Set<string>, unsure: string[]) => {
    const buf = term.buffer.active;
    // A full-screen program's paths are asked about too: they're links under the pointer.
    const full = buf.type !== "normal";
    for (let y = buf.viewportY; y < buf.viewportY + term.rows; y++) {
      for (const l of linksOn(y)) {
        if (!known(l)) unsure.push(l.text);
        if (!known(l) || l.underlined || full) continue;
        const k = `${y}:${l.x}:${l.text}`;
        want.add(k);
        const d = shown.get(k) ?? underline(y, l.x, l.end);
        if (d) shown.set(k, d);
      }
    }
  };
  const scan = () => {
    // Off screen (another tab or workspace): nothing to underline, and output may come fast.
    if (!term.element?.isConnected) return;
    const want = new Set<string>();
    const unsure: string[] = [];
    underlineAll(want, unsure);
    for (const [k, d] of shown) {
      if (want.has(k)) continue;
      d.dispose();
      shown.delete(k);
    }
    askAbout(unsure);
  };
  // At most every 200 ms, however fast output comes.
  let timer = 0;
  const later = () => (timer ||= window.setTimeout(() => ((timer = 0), scan()), 200));
  term.onWriteParsed(later);
  term.onScroll(later);
  term.onResize(later);
  return later;
}
