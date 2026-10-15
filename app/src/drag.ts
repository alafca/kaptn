// Drag-to-reorder for a row or column of items (tabs, workspaces).
// While dragging, the item follows the pointer half-transparent and its neighbours slide aside;
// on drop it eases into its new slot instead of jumping.
import { useRef, useState, type CSSProperties } from "react";

type Drag = { from: number; to: number; delta: number; size: number; settling?: boolean };

/** A press that moves less than this is a click, not a drag. */
const THRESHOLD = 5;

/** Swallows the click that the browser fires right after a drag ends. */
export function swallowNextClick() {
  const stop = (e: MouseEvent) => (e.stopPropagation(), e.preventDefault());
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
}

export function useReorder(axis: "x" | "y", onMove: (from: number, to: number) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const live = useRef<Drag | null>(null);

  const start = (e: React.PointerEvent, index: number) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("input, .x")) return;
    const parent = (e.currentTarget as HTMLElement).parentElement!;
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
    let moved = false;

    const move = (ev: PointerEvent) => {
      const raw = (axis === "x" ? ev.clientX : ev.clientY) - origin;
      if (!moved && Math.abs(raw) < THRESHOLD) return;
      const delta = Math.max(min, Math.min(max, raw));
      moved = true;
      const center = mid(rects[index]) + raw; // the target follows the pointer; only the drawing is clamped
      const to = rects.filter((r, i) => i !== index && mid(r) < center).length;
      live.current = { from: index, to, delta, size };
      setDrag(live.current);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const d = live.current;
      live.current = null;
      if (!moved || !d) return setDrag(null);
      swallowNextClick();
      if (d.to !== d.from) onMove(d.from, d.to);
      // Settle: one frame at the drop position (no transitions), then let it ease into its slot.
      setDrag({ ...d, settling: true, delta: d.delta - (d.to - d.from) * d.size });
      requestAnimationFrame(() => requestAnimationFrame(() => setDrag(null)));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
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

  return { start, style, dragging: !!drag && !drag.settling };
}
