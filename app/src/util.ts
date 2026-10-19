// Small helpers shared across the UI.
import { useCallback, useRef } from "react";

/** A stable function that always runs the latest `fn`: for handlers registered once (window keys,
 *  daemon events) that must still see current state. */
export function useLatest<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

// Per-window conveniences (last picked agent, theme). The layout itself lives in the daemon.
export const stored = (k: string, d: string) => {
  try {
    return localStorage.getItem(k) ?? d;
  } catch {
    return d;
  }
};
export const store = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    // private mode etc.
  }
};

/** A checkpoint's or check's answer, said after the fact. */
export const DECIDED = { approve: "approved", reject: "rejected" } as const;

/** 1234567 → "1.2M", 45600 → "46k" (as the daemon writes them). */
export function tokens(n: number) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
}

/** "5M", "500k", "2.5m" or a plain number → tokens; NaN when it's none of those. */
export function parseTokens(s: string) {
  const m = s.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km]?)$/);
  return m ? Math.round(Number(m[1]) * (m[2] === "m" ? 1e6 : m[2] === "k" ? 1e3 : 1)) : NaN;
}
