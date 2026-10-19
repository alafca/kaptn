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
  /** The daemon's latest layout and revision. What this window shows is `unsent` made on top of it. */
  const base = useRef<{ layout: Layout | null; rev: number }>({ layout: null, rev: 0 });
  /** Our edits the daemon hasn't taken yet, in order; the first `sending` of them are on their way. */
  const unsent = useRef<Edit[]>([]);
  const sending = useRef(0);

  const show = (l: Layout) => {
    ref.current = l;
    setLayout(l);
  };
  /** Our edits made again on the daemon's layout, as this window was looking at it (`keepView`). */
  const redo = () => base.current.layout && show(unsent.current.reduce((l, f) => f(l), keepView(base.current.layout, ref.current)));

  /** One edit on its way at a time, made on the revision the daemon has: one sent on a revision that
   *  changed meanwhile comes back refused with the latest layout, and is made again on that. Never
   *  dropped: an edit cut off by a lost connection goes out after the next `replace`. */
  const flush = () => {
    const l = ref.current;
    if (sending.current || !unsent.current.length || !l) return;
    sending.current = unsent.current.length;
    client.request({ t: "setlayout", layout: l, rev: base.current.rev }).then(
      (m) => {
        const sent = sending.current;
        sending.current = 0;
        if (m.t === "laid") {
          base.current = { layout: l, rev: m.rev };
          unsent.current = unsent.current.slice(sent);
        } else {
          base.current = { layout: m.layout, rev: m.rev };
          redo();
        }
        flush();
      },
      () => (sending.current = 0),
    );
  };

  /** Takes the daemon's layout (a change made elsewhere, or on connecting), with our edits on top. */
  const replace = useCallback((next: Layout, rev: number) => {
    base.current = { layout: next, rev };
    redo();
    flush();
  }, []);

  /** Applies `f`; `send` = make it the daemon's (and every window's). Without it (a divider being
   *  dragged) it lasts until the next layout comes in. */
  const update = useCallback((f: Edit, send = true) => {
    if (!ref.current) return;
    show(f(ref.current));
    if (!send) return;
    unsent.current.push(f);
    flush();
  }, []);

  return { layout, ref, update, replace };
}
