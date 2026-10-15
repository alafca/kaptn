// The layout (workspaces → tabs → splits). The daemon stores it; this window edits it.
import { useCallback, useRef, useState } from "react";
import { client } from "./client";
import type { Layout } from "./layout";

export function useLayout() {
  const [layout, setLayout] = useState<Layout | null>(null);
  // The latest layout, also between renders: several updates can run before React re-renders
  // (e.g. adding a workspace, then a pane into it).
  const ref = useRef<Layout | null>(null);

  /** Applies `f`; `send` = persist in the daemon and share with other windows. */
  const update = useCallback((f: (l: Layout) => Layout, send = true) => {
    if (!ref.current) return;
    const l = f(ref.current);
    ref.current = l;
    setLayout(l);
    if (send) client.send({ t: "setlayout", layout: l });
  }, []);

  /** Takes a layout as is: from the daemon (another window changed it) or restored at start. */
  const replace = useCallback((l: Layout) => {
    ref.current = l;
    setLayout(l);
  }, []);

  return { layout, ref, update, replace };
}
