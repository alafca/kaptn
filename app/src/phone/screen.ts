// A terminal's text made to read on a phone (PaneView), without a terminal.

/** A terminal line for a phone's width: no padding at its end or inside a box's right edge (a TUI
 *  pads both to the computer's width), and a line that's only a border is `null` (drawn as a rule). */
export function fit(line: string): string | null {
  const l = line.replace(/\s+$/, "").replace(/\s{2,}([│┃║|])$/, " $1");
  return /^[\s─━═╌┄╭╮╰╯┌┐└┘┏┓┗┛╔╗╚╝-]{8,}$/.test(l) ? null : l;
}
