// The new-pane picker's memory (this window's), per workspace: what was picked there (a terminal,
// an agent with an account), for its Recent rows.

/** A pick: an agent with an account, or a terminal (`cmd`), by the name it's shown with. */
export type Picked = { name: string; agent?: string; account?: string; cmd?: string[] };

// More than the picker shows: some may no longer start (an account removed).
const KEEP = 8;

const same = (a: Picked, b: Picked) => a.name === b.name && a.agent === b.agent && a.account === b.account;

/** `p` at the head of `list` (newest first), each pick once. */
export const remember = (list: Picked[], p: Picked) => [p, ...list.filter((q) => !same(p, q))].slice(0, KEEP);
