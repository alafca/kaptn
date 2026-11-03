// The keyboard pointer (Shift+arrows): Up and Down walk the sidebar's rows (Home, the Captain, the
// workspaces, the views under them), Left and Right the tabs (a workspace's; a view's own, as
// Flows' and the Captain's). Only the pointer moves (the row takes the keyboard, its focus ring
// shows where); Enter goes there, Escape goes back.
import { MAC } from "./client";

const ROWS = { y: ".sidebar .action, .sidebar .workspace", x: ".tabs .tab-label, .page-tabs [role=tab]" };
/** Where Shift+arrows are the field's own: they select text (a terminal's own field isn't one), or
 *  move a flow's selected steps. */
const EDITABLE = "textarea:not(.xterm-helper-textarea), [contenteditable=true], .react-flow__node, .react-flow__nodesselection-rect";
/** A one-line field (a search box): only Left and Right select there; Up and Down point on. */
const LINE = "input:not([type=checkbox], [type=radio]), select";

let pointed: HTMLElement | null = null;
/** Where the keyboard was before pointing: Escape gives it back. */
let origin: HTMLElement | null = null;
// Leaving the pointer any other way (a click, Tab, F6) ends it.
document.addEventListener("focusin", (e) => e.target !== pointed && (pointed = null));

/** The pointer moved by `d` along `axis`: from the row it's on, else from the current one. */
export function point(axis: keyof typeof ROWS, d: number) {
  const rows = [...document.querySelectorAll<HTMLElement>(ROWS[axis])];
  if (!rows.length) return;
  const on = rows.indexOf(document.activeElement as HTMLElement);
  const from = on >= 0 ? on : rows.findIndex((r) => r.matches("[aria-current=true], [aria-selected=true]"));
  if (!pointed) origin = document.activeElement as HTMLElement | null;
  pointed = rows[Math.min(rows.length - 1, Math.max(0, from + d))];
  pointed.focus();
}

/** Enter or Escape while the keyboard is still on the pointer: it ends. Escape gives the keyboard
 *  back where it was; Enter lets the row act (it goes there), then `shown` gives it to what's shown,
 *  unless that took it already (a view's own first field). */
export function pointEnds(e: KeyboardEvent, shown: () => void) {
  if (!pointed || pointed !== document.activeElement || (e.key !== "Enter" && e.key !== "Escape")) return false;
  pointed = null;
  if (e.key === "Escape" && origin?.isConnected && origin !== document.body) return (origin.focus(), true);
  setTimeout(() => {
    const a = document.activeElement;
    if (!a || a === document.body || a.closest(".sidebar, .tabs, .page-tabs")) shown();
  }, 0);
  return true;
}

/** Shift+arrows a text field may have: not with Ctrl or Meta; with Alt only on macOS. */
const fieldKeys = (e: KeyboardEvent) => e.shiftKey && !e.ctrlKey && !e.metaKey && (MAC || !e.altKey) && e.key.startsWith("Arrow");

/** Shift+arrows in a text field: its own (they select text), not kaptn's. With Alt they select
 *  words only on macOS: elsewhere they walk the panes from there too. */
export function selecting(e: KeyboardEvent) {
  if (!fieldKeys(e)) return false;
  const at = e.target as Element | null;
  const sideways = e.key === "ArrowLeft" || e.key === "ArrowRight";
  return !!at?.closest?.(EDITABLE) || (sideways && !!at?.closest?.(LINE));
}
