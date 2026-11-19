// A notepad (notes.rs): Home's, the Captain's, or a workspace's. Typing saves it (a moment after
// the last key); agents read and write the same note with `kaptn note`, and what they write shows
// here, unless a save of the user's is still to go or on its way (that save comes after, and wins).
import { useEffect, useId, useRef, useState } from "react";
import { client } from "./client";
import { fresh, going, landed, news } from "./noteSync";
import { useLatest } from "./util";
import { Keys, Sheet, useEscape } from "./widgets";

type Props = {
  /** "home", "captain", or a workspace's id. */
  note: string;
  /** Every notepad, as the daemon has them (null: not read yet). */
  notes: Record<string, string> | null;
  /** Who else can read it, under it: "Agents in this workspace…". */
  hint: string;
  report: (e: Error) => void;
  label: string;
  autoFocus?: boolean;
};

/** A workspace notepad's hint. */
export const WS_HINT = "Agents in this workspace read and edit it too (kaptn note).";

const WAIT = 400;
const RETRY = 3000;

export function Notepad({ note, notes, hint, report, label, autoFocus }: Props) {
  const text = notes && (notes[note] ?? "");
  const [draft, setDraft] = useState(text ?? "");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** What this box sent, and what was on its way (noteSync.ts). */
  const sent = useRef(fresh(text));
  const latest = useRef(text);
  latest.current = text;
  const hintId = useId();
  const later = (t: string, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => save(t), ms);
  };
  const save = (t: string) => {
    timer.current = undefined;
    sent.current = going(sent.current, t, latest.current);
    client
      .request({ t: "noteset", note, text: t })
      // Not saved (the daemon away, restarting): tried again, unless the user typed on meanwhile.
      .catch((e: Error) => (report(e), !timer.current && later(t, RETRY)))
      .finally(() => {
        sent.current = { ...sent.current, flying: sent.current.flying - 1 };
        // An agent's text that came while it was on its way (never the text from before it).
        if (landed(sent.current, latest.current, !!timer.current)) setDraft(latest.current);
      });
  };
  // Another writer's text (an agent's, another window's), never this box's own coming back.
  useEffect(() => void (news(sent.current, text, !!timer.current) && setDraft(text)), [text]);
  // Leaving with a save still to go: it goes now.
  const flush = useLatest(() => {
    if (!timer.current) return;
    clearTimeout(timer.current);
    save(draft);
  });
  useEffect(() => flush, [flush]);
  const onChange = (t: string) => {
    setDraft(t);
    later(t, WAIT);
  };
  return (
    <div className="notepad">
      <textarea aria-label={label} aria-describedby={hintId} placeholder="Notes, to-dos, anything to keep in mind…" value={draft} disabled={text === null} onChange={(e) => onChange(e.target.value)} onBlur={flush} autoFocus={autoFocus} data-autofocus={autoFocus || undefined} spellCheck />
      <p className="notepad-hint" id={hintId}>
        {hint}
      </p>
    </div>
  );
}

/** A workspace's notepad in a pop-up (`onPane`: moved to a pane instead). */
export function NotesSheet({ name, onPane, onClose, ...p }: Omit<Props, "label" | "hint" | "autoFocus"> & { name: string; onPane: () => void; onClose: () => void }) {
  useEscape(onClose);
  const foot = (
    <>
      <button onClick={onPane}>Open in a pane</button>
      <button onClick={onClose}>
        <Keys k="Esc" /> Close
      </button>
    </>
  );
  return (
    <Sheet title={`Notepad · ${name}`} className="notes-sheet" onClose={onClose} foot={foot}>
      <Notepad {...p} label={`${name}'s notepad`} hint={WS_HINT} autoFocus />
    </Sheet>
  );
}
