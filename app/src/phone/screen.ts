// A terminal's text made to read on a phone (PaneView), without a terminal.

/** A terminal line for a phone's width: no padding at its end or inside a box's right edge (a TUI
 *  pads both to the computer's width), and a line that's only a border is `null` (drawn as a rule). */
export function fit(line: string): string | null {
  const l = line.replace(/\s+$/, "").replace(/\s{2,}([│┃║|])$/, " $1");
  return /^[\s─━═╌┄╭╮╰╯┌┐└┘┏┓┗┛╔╗╚╝-]{8,}$/.test(l) ? null : l;
}

const OPTION = /^[\s│┃║|]*([❯›]\s*)?(\d+)[.)]\s+(.+?)[\s│┃║|]*$/;
/** How near the screen's end a menu's last option is (its descriptions and footer below it). */
const NEAR_END = 12;

export type Menu = { options: string[]; at: number };

/** The menu an agent asks with ("❯ 1. Yes", "  2. No"…): the last numbered list on screen, near its
 *  end and with an option highlighted (a list in what it wrote isn't one); its options and which is
 *  highlighted. Lines between (an option's description) don't break it. */
export function menu(text: string): Menu | null {
  const lines = text.replace(/\s+$/, "").split("\n");
  type List = Menu & { end: number; marked: boolean };
  let list: List | null = null;
  let last: List | null = null as List | null;
  for (let y = 0; y < lines.length; y++) {
    const m = OPTION.exec(lines[y]);
    if (!m) continue;
    const n = +m[2];
    if (n === 1) list = { options: [], at: 0, end: y, marked: false };
    if (!list || n !== list.options.length + 1) continue;
    if (m[1]) {
      list.at = n - 1;
      list.marked = true;
    }
    list.options.push(m[3]);
    list.end = y;
    if (list.options.length >= 2) last = list;
  }
  return last?.marked && lines.length - 1 - last.end <= NEAR_END ? { options: last.options, at: last.at } : null;
}

/** The keys that take a menu from option `from` to option `to`. */
export function moves(from: number, to: number) {
  return (to > from ? "\u001b[B" : "\u001b[A").repeat(Math.abs(to - from));
}
