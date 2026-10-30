// A unified diff (git's) as files, hunks and lines, each line with its numbers in the old and the
// new file; and review comments on lines, as the message an agent gets. Pure functions only.

export type Line = { kind: "add" | "del" | "ctx"; text: string; old?: number; new?: number };
export type Hunk = { header: string; lines: Line[] };
export type FileDiff = { path: string; from?: string; status: "added" | "deleted" | "modified" | "renamed"; binary: boolean; hunks: Hunk[]; adds: number; dels: number };

/** `a/x` / `b/x` → `x`; `/dev/null` → undefined. git ends a name with a space in it with a tab. */
const side = (s: string) => (s === "/dev/null" ? undefined : s.replace(/^[ab]\//, "").replace(/\t$/, ""));

/** git's `diff` output (no color, quotePath off) as its files. */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let f: FileDiff | undefined;
  let h: Hunk | undefined;
  let at = { old: 0, new: 0 };
  for (const l of text.split(/\r?\n/)) {
    const git = l.match(/^diff --git a\/(.*) b\/(.*)$/);
    if (git) {
      f = { path: git[2], status: "modified", binary: false, hunks: [], adds: 0, dels: 0 };
      h = undefined;
      files.push(f);
    } else if (!f) continue;
    else if (l.startsWith("@@")) {
      const m = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      at = { old: +(m?.[1] ?? 0), new: +(m?.[2] ?? 0) };
      f.hunks.push((h = { header: l, lines: [] }));
    } else if (h) line(f, h, at, l);
    else header(f, l);
  }
  return files;
}

/** A line of a hunk, numbered where it is in the old and the new file (`at`: the next ones). */
function line(f: FileDiff, h: Hunk, at: { old: number; new: number }, l: string) {
  const text = l.slice(1);
  if (l.startsWith("+")) {
    h.lines.push({ kind: "add", text, new: at.new++ });
    f.adds++;
  } else if (l.startsWith("-")) {
    h.lines.push({ kind: "del", text, old: at.old++ });
    f.dels++;
  } else if (l.startsWith(" ")) h.lines.push({ kind: "ctx", text, old: at.old++, new: at.new++ });
}

/** A file's header line (before its first hunk): what happened to it. */
function header(f: FileDiff, l: string) {
  if (l.startsWith("new file")) f.status = "added";
  else if (l.startsWith("deleted file")) f.status = "deleted";
  else if (l.startsWith("rename from ")) {
    f.status = "renamed";
    f.from = l.slice("rename from ".length);
  } else if (l.startsWith("Binary files")) f.binary = true;
  else if (l.startsWith("+++ ") && side(l.slice(4))) f.path = side(l.slice(4))!;
}

/** A comment on one line of a file's diff, or on lines `line`..`end` of the new file. */
export type Comment = { path: string; line: Line; end?: number; text: string };

/** Where a comment is, as the agent reads it: the new file's line (or lines), or the line it removed. */
export function where(c: Comment) {
  if (c.line.new === undefined) return `${c.path}, the removed line ${c.line.old}`;
  return c.end !== undefined && c.end !== c.line.new ? `${c.path}:${c.line.new}-${c.end}` : `${c.path}:${c.line.new}`;
}

/** The file as it was, from its text now and its diff's hunks (in order): what a diff view shows
 *  beside it. */
export function original(now: string, hunks: Hunk[]): string {
  const lines = now.split("\n");
  const out: string[] = [];
  let p = 0;
  for (const h of hunks) {
    // Where the hunk starts in the new file: after line n when it has no lines there (",0").
    const m = h.header.match(/\+(\d+)(,0)? /);
    const at = Math.max(0, +(m?.[1] ?? 1) - (m?.[2] ? 0 : 1));
    out.push(...lines.slice(p, at));
    p = at;
    for (const l of h.lines) {
      if (l.kind !== "add") out.push(l.text);
      if (l.kind !== "del") p++;
    }
  }
  out.push(...lines.slice(p));
  return out.join("\n");
}

/** Hunk `i` of file `path` in diff `text`, as `git apply` takes it: the file's header, then it. */
export function hunkPatch(text: string, path: string, i: number): string {
  const blocks = text.split(/^(?=diff --git )/m);
  const block = blocks.find((b) => b.split("\n", 1)[0].endsWith(` b/${path}`)) ?? "";
  const [head, ...hunks] = block.split(/^(?=@@)/m);
  return (head + (hunks[i] ?? "")).replace(/\n?$/, "\n");
}

/** The comments as one message to the agent: each where it is, the line, and what was said. */
export function message(comments: Comment[]) {
  const items = comments.map((c, i) => `${i + 1}. ${where(c)}: \`${c.line.text.trim()}\`\n   ${c.text.trim().replace(/\n/g, "\n   ")}`);
  return `I reviewed your changes. Please address these comments:\n\n${items.join("\n\n")}`;
}
