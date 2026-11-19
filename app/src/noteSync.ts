// A notepad's box against the daemon's copy of its note (Notepad.tsx): which text the daemon says
// the note has is news to show, and which is only this box's own save coming back.

/** What a box has sent. `mine`: its latest saves, whose echoes (the daemon's broadcast of the note)
 *  can come after the save's reply, or after a later save's. `before`: what the daemon had said when
 *  the latest save went. `flying`: saves on their way. */
export type Sent = { mine: string[]; before: string | null; flying: number };

const KEPT = 20;

export const fresh = (text: string | null): Sent => ({ mine: text === null ? [] : [text], before: text, flying: 0 });

/** A save going, with `daemon`: what the daemon says the note has now. */
export const going = (s: Sent, text: string, daemon: string | null): Sent => ({ mine: [...s.mine.slice(1 - KEPT), text], before: daemon, flying: s.flying + 1 });

/** Another writer's text (an agent's, another window's) to show: not while the user's save is still
 *  to go (`typing`) or on its way (it comes after, and wins), and never this box's own coming back. */
export const news = (s: Sent, t: string | null, typing: boolean): t is string => t !== null && !typing && s.flying === 0 && !s.mine.includes(t);

/** The last save landed: what the daemon says now is news only if it changed since that save went
 *  (else it's the text from before it, not yet replaced by the save's own echo). */
export const landed = (s: Sent, daemon: string | null, typing: boolean): daemon is string => daemon !== s.before && news(s, daemon, typing);
