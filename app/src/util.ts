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
