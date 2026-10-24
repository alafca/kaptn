// What the phone shows. Not paired: how to pair. Paired: connected to kaptn (the screens to come:
// what needs you, what runs, the Captain, your issues, a pane's screen).
import { useEffect, useState } from "react";
import { client } from "../client";
import type { PaneInfo } from "../protocol";

export function Phone({ paired, error }: { paired: boolean; error?: string }) {
  const [status, setStatus] = useState<string | null>("Connecting…");
  const [panes, setPanes] = useState<PaneInfo[] | null>(null);
  useEffect(() => {
    if (!paired) return;
    client.onStatus = (s) => setStatus(s);
    client.onOpen = () => void client.request({ t: "list" }).then((m) => (setStatus(null), setPanes(m.panes)), (e: Error) => setStatus(e.message));
    void client.connect();
  }, [paired]);
  if (!paired)
    return (
      <main className="phone">
        <h1 className="phone-brand">KAPTN</h1>
        {error && <p className="vs-warn">{error}</p>}
        <p>This phone isn't paired. On your computer, open kaptn → Settings → Remote access → Add a phone, and scan the code.</p>
      </main>
    );
  return (
    <main className="phone">
      <h1 className="phone-brand">KAPTN</h1>
      {status && <p className="phone-status">{status}</p>}
      {panes && <p>Connected. {panes.filter((p) => !p.login).length} panes open.</p>}
    </main>
  );
}
