// Dragging: one gesture for everything that drags (tabs, workspaces, panes, dividers), and
// drag-to-reorder built on it.
import { useRef, useState, type CSSProperties } from "react";

/** A press that moves less than this is a click, not a drag. */
const THRESHOLD = 5;

/** Swallows the click that the browser fires right after a drag ends. It doesn't always fire one (a
 *  reorder moves the pressed element), so the next press ends the wait too: a busy page can run that
 *  press before the timer, and its click is the user's. */
function swallowNextClick() {
  const stop = (e: MouseEvent) => (e.stopPropagation(), e.preventDefault());
  const done = () => (window.removeEventListener("click", stop, { capture: true }), window.removeEventListener("pointerdown", done, { capture: true }));
  window.addEventListener("click", stop, { capture: true, once: true });
  window.addEventListener("pointerdown", done, { capture: true });
  setTimeout(done, 0);
}

type Gesture = {
  /** The cursor everywhere while dragging. */
  cursor: string;
  /** How far to move before it's a drag; 0 = at once (dividers). */
  threshold?: number;
  move: (ev: PointerEvent) => void;
  /** On release; `dragged` = false means it was a plain click. */
  end?: (dragged: boolean) => void;
  /** Escape while dragging: put back what `move` showed. Nothing else happens on release. */
  cancel: () => void;
};

/** Starts a drag from a primary-button press. While dragging, `body.dragging` is set (terminals stop
 *  taking the pointer, no text selection) and the pointer is captured (a release outside the window
 *  still ends it); the click that follows the release is swallowed. Escape cancels it. Presses on
 *  text fields and buttons inside it (close, a pane's branch) are left alone. */
export function startDrag(e: React.PointerEvent, g: Gesture) {
  // A field or button inside what's dragged keeps its press; the dragged thing may be a button itself.
  const inner = (e.target as HTMLElement).closest("input, button");
  if (e.button !== 0 || (inner && inner !== e.currentTarget)) return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  const [x0, y0] = [e.clientX, e.clientY];
  let dragged = false;
  let cancelled = false;
  const move = (ev: PointerEvent) => {
    if (cancelled || (!dragged && Math.hypot(ev.clientX - x0, ev.clientY - y0) < (g.threshold ?? THRESHOLD))) return;
    if (!dragged) {
      dragged = true;
      document.body.style.setProperty("--drag-cursor", g.cursor);
      document.body.classList.add("dragging");
    }
    g.move(ev);
  };
  // Capture phase, before anything else that takes Escape (a terminal, a pop-up's close).
  const esc = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !dragged || cancelled) return;
    ev.preventDefault();
    ev.stopPropagation();
    cancelled = true;
    document.body.classList.remove("dragging");
    g.cancel();
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    window.removeEventListener("keydown", esc, true);
    document.body.classList.remove("dragging");
    if (dragged) swallowNextClick();
    if (!cancelled) g.end?.(dragged);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  window.addEventListener("keydown", esc, true);
}

// ---- reorder a row or column of items (tabs, workspaces): the item follows the pointer
// half-transparent and its neighbours slide aside; on drop it eases into its new slot ----

type Drag = { from: number; to: number; delta: number; size: number; settling?: boolean };

/** A drag that can also go somewhere other than the row (a tab onto the panes). */
export type Away = {
  /** Each move, with the item whose slot the pointer is over (not the dragged one). True: the
   *  pointer is somewhere else, and the row stays as it was. */
  move: (ev: PointerEvent, over: number | undefined) => boolean;
  /** On release (after a move somewhere else the row stays as it was). */
  drop: () => void;
  cancel: () => void;
};

export function useReorder(axis: "x" | "y", onMove: (from: number, to: number) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const live = useRef<Drag | null>(null);

  const start = (e: React.PointerEvent, index: number, away?: Away) => {
    // The item: the pressed element, or the one it sits in (a workspace's row in its item).
    const parent = (e.currentTarget as HTMLElement).closest("[data-reorder]")!.parentElement!;
    const rects = [...parent.querySelectorAll<HTMLElement>(":scope > [data-reorder]")].map((el) => el.getBoundingClientRect());
    const lo = (r: DOMRect) => (axis === "x" ? r.left : r.top);
    const len = (r: DOMRect) => (axis === "x" ? r.width : r.height);
    const mid = (r: DOMRect) => lo(r) + len(r) / 2;
    // One slot = item size + the gap to its neighbour (items are about the same size).
    const gap = rects.length > 1 ? lo(rects[1]) - lo(rects[0]) - len(rects[0]) : 0;
    const size = len(rects[index]) + gap;
    const origin = axis === "x" ? e.clientX : e.clientY;
    // The dragged item stays within the row: no further than the first and last slots.
    const min = lo(rects[0]) - lo(rects[index]);
    const max = lo(rects[rects.length - 1]) - lo(rects[index]);
    const still: Drag = { from: index, to: index, delta: 0, size }; // the same object: no re-render per move


    const move = (ev: PointerEvent) => {
      const at = axis === "x" ? ev.clientX : ev.clientY;
      const over = rects.findIndex((r, i) => i !== index && at >= lo(r) && at < lo(r) + len(r));
      if (away?.move(ev, over < 0 ? undefined : over)) return setDrag((live.current = still));
      const raw = at - origin;
      const delta = Math.max(min, Math.min(max, raw));
      const center = mid(rects[index]) + raw; // the target follows the pointer; only the drawing is clamped
      const to = rects.filter((r, i) => i !== index && mid(r) < center).length;
      live.current = { from: index, to, delta, size };
      setDrag(live.current);
    };
    const end = () => {
      const d = live.current;
      live.current = null;
      if (!d) return setDrag(null);
      away?.drop();
      if (d.to !== d.from) onMove(d.from, d.to);
      // Where its new slot starts, from where it was: measured, as items can differ in size (a
      // workspace with its panes listed). Moving down, it ends where the item it passed ended.
      const at = d.to > d.from ? lo(rects[d.to]) + len(rects[d.to]) - len(rects[d.from]) : lo(rects[d.to]);
      // Settle: one frame at the drop position (no transitions), then let it ease into its slot.
      setDrag({ ...d, settling: true, delta: d.delta - (at - lo(rects[d.from])) });
      requestAnimationFrame(() => requestAnimationFrame(() => setDrag(null)));
    };
    const cancel = () => ((live.current = null), setDrag(null), away?.cancel());
    startDrag(e, { cursor: "grabbing", move, end, cancel });
  };

  /** Inline style for the item at `index` (its index in the current order). */
  const style = (index: number): CSSProperties => {
    if (!drag) return {};
    const t = (v: number) => (axis === "x" ? `translateX(${v}px)` : `translateY(${v}px)`);
    if (drag.settling) {
      return index === drag.to ? { transform: t(drag.delta), transition: "none", zIndex: 5 } : { transition: "none" };
    }
    if (index === drag.from) {
      return { transform: t(drag.delta), opacity: 0.5, transition: "none", zIndex: 5, cursor: "grabbing", background: "var(--panel)" };
    }
    let shift = 0;
    if (drag.from < drag.to && index > drag.from && index <= drag.to) shift = -drag.size;
    if (drag.from > drag.to && index >= drag.to && index < drag.from) shift = drag.size;
    return { transform: t(shift) };
  };

  return { start, style };
}
