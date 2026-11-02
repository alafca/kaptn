// The new-pane picker's memory (this window's): what was picked (a terminal, an agent with an
// account) and in which folder, for its Recent rows and the one it recommends.
import { sameDir } from "./layout.ts";

/** A pick: an agent with an account, or a terminal (`cmd`), by the name it's shown with. */
export type Picked = { name: string; agent?: string; account?: string; cmd?: string[]; cwd: string };

// ponytail: the newest 40 picks; the recommendation counts only those.
const KEEP = 40;

export const same = (a: Picked, b: Picked) => a.name === b.name && a.agent === b.agent && a.account === b.account;

/** `p` at the head of `list` (newest first). */
export const remember = (list: Picked[], p: Picked) => [p, ...list].slice(0, KEEP);

/** The last `n` different picks, newest first. */
export const recent = (list: Picked[], n: number) => list.filter((p, i) => list.findIndex((q) => same(p, q)) === i).slice(0, n);

/** What to pick in folder `cwd`: the last pick there, else the pick made most often; and why. */
export function recommend(list: Picked[], cwd: string): { pick: Picked; why: string } | undefined {
  const here = list.find((p) => sameDir(p.cwd, cwd));
  if (here) return { pick: here, why: "last used in this folder" };
  const count = (p: Picked) => list.filter((q) => same(p, q)).length;
  const top = recent(list, KEEP).sort((a, b) => count(b) - count(a))[0];
  return top && { pick: top, why: "your most used" };
}
