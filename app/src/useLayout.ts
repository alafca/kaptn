// The layout (workspaces → tabs → splits). The daemon owns it (kaptn/src/layout.rs); this window
// edits it, and takes every change made elsewhere: another window's, or the daemon's own (placing a
// pane `kaptn pane` started, dropping one that ended, following a cd).
import { useCallback, useRef, useState } from "react";
import { client } from "./client";
import { keepView, type Layout } from "./layout";

type Edit = (l: Layout) => Layout;

export function useLayout() {
  const [layout, setLayout] = useState<Layout | null>(null);
  // The latest layout, also between renders: several updates can run before React re-renders
  // (e.g. adding a workspace, then a pane into it).
  const ref = useRef<Layout | null>(null);
  /** The revision our next edit is made on. Our own edits arrive in order, so each one counts on the last. */
  const rev = useRef(0);

  /** Takes the daemon's layout, keeping what this window looks at (`keepView`). */
  const replace = useCallback((next: Layout, r: number) => {
    const l = keepView(next, ref.current);
    ref.current = l;
    rev.current = r;
    setLayout(l);
  }, []);

  /** Applies `f`; `send` = make it the daemon's (and every window's). An edit made on a revision that
   *  changed meanwhile comes back with the latest layout: it's redone on that (twice at most). */
  const update = useCallback(
    (f: Edit, send = true) => {
      const apply = (tries: number) => {
        if (!ref.current) return;
        const l = f(ref.current);
        ref.current = l;
        setLayout(l);
        if (!send) return;
        const made = rev.current++;
        client.request({ t: "setlayout", layout: l, rev: made }).then((m) => {
          if (m.t !== "layout") return;
          replace(m.layout, m.rev);
          if (tries) apply(tries - 1);
        }, () => {});
      };
      apply(2);
    },
    [replace],
  );

  return { layout, ref, update, replace };
}
