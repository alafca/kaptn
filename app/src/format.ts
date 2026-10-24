// Dates and numbers as the UI writes them: in English, as the rest of it is, whatever the system's
// language; the clock (12 or 24 hours) as the system has it.
import type { Archived, RunInfo } from "./protocol";
import type { Panes } from "./names";

const hour12 = new Intl.DateTimeFormat([], { hour: "numeric" }).resolvedOptions().hour12;
const en = (o: Intl.DateTimeFormatOptions) => {
  const f = new Intl.DateTimeFormat("en", o);
  return (t: number | Date) => f.format(t);
};

/** "3:05 PM" or "15:05". */
export const time = en({ hour: "numeric", minute: "2-digit", hour12 });
/** "Oct 23". */
export const day = en({ day: "numeric", month: "short" });
/** "Wed 23". */
export const weekday = en({ weekday: "short", day: "numeric" });
/** "Wednesday, October 23". */
export const longDay = en({ weekday: "long", day: "numeric", month: "long" });
/** "October 2026". */
export const month = en({ month: "long", year: "numeric" });
/** "Oct 23, 2025". */
export const date = en({ dateStyle: "medium" });
/** "Oct 23, 2025, 3:05 PM". */
export const dateTime = en({ year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12 });
/** "100,000". */
export const count = (n: number) => n.toLocaleString("en");
/** "1 file", "3 files". */
export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

const HOME = /^[A-Za-z]:\\Users\\[^\\]+|^\/(Users|home)\/[^/]+/;
/** The folder is a home folder (`C:\Users\me`, `/home/me`), not one inside it. */
export const isHome = (path: string) => HOME.exec(path)?.[0].length === path.replace(/[\\/]+$/, "").length;
/** A path as the UI shows it: the home folder as ~, and one longer than `max` cut in the middle
 *  ("~\…\src\kaptn"), keeping its start and as much of its end (what tells it apart) as fits. The
 *  full path goes in the title. */
export function shortPath(path: string, max = 40) {
  const p = path.replace(HOME, "~");
  const parts = p.split(/[\\/]/);
  if (p.length <= max || parts.length < 3) return p;
  const sep = p.includes("\\") ? "\\" : "/";
  let tail = parts[parts.length - 1];
  for (let i = parts.length - 2; i > 0 && parts[0].length + tail.length + parts[i].length + 4 <= max; i--) tail = parts[i] + sep + tail;
  return `${parts[0]}${sep}…${sep}${tail}`;
}

/** How long ago `ms` (unix ms) was: "now", "5 min ago", "3 h ago", "2 days ago" ("": never). */
export function ago(ms: number) {
  if (!ms) return "";
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}

/** How long since `ms` (unix ms): "under a minute", "4 min", "2 h 5 min". */
export function lasted(ms: number, now = Date.now()) {
  const m = Math.floor((now - ms) / 60000);
  if (m < 1) return "under a minute";
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

/** A pull request by its number ("PR #71"), from its address. */
export const prName = (url: string) => `PR #${/\/pull\/(\d+)/.exec(url)?.[1] ?? "?"}`;
/** "claude-3", of branch "kaptn/claude-3". */
export const shortBranch = (branch: string) => branch.replace(/^kaptn\//, "");
/** What the toast says of a worktree archived: "Archived claude-3: PR #71 merged". */
export const archivedNote = (a: Archived) => `Archived ${shortBranch(a.branch)}${a.pr ? `: ${prName(a.pr)} ${a.merged ? "merged" : "closed"}` : ""}`;

/** What waits for the user: the panes asking something (by id), and the flow runs with a step waiting. */
export function needsYou(panes: Panes, runs: Record<string, RunInfo>) {
  return { panes: Object.entries(panes).filter(([, x]) => x.state === "needs"), runs: Object.values(runs).filter((r) => !r.ended && r.nodes.some((n) => n.state === "needs")) };
}
