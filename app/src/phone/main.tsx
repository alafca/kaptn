// The phone page: kaptn from a paired phone (remote.rs). Opened from the pairing link it pairs (the
// one-time code in `?pair=`) and keeps its key; then it connects through kaptn's door for devices.
import ReactDOM from "react-dom/client";
import "../main.css";
import "./phone.css";
import { client } from "../client";
import { applyUi, themeById } from "../themes";
import { Phone } from "./Phone";

/** Where the key this phone was given is kept (this page's own storage, on this phone). */
export const KEY = "kaptn-device";

const stored = () => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
};

/** Pairs with the code in the address, if there's one: the key kept, the code off the address. */
async function pair(): Promise<string | null> {
  const code = new URLSearchParams(location.search).get("pair");
  if (!code) return stored();
  const name = /Android/.test(navigator.userAgent) ? "Android phone" : /iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : "Phone";
  const r = await fetch("./pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, name }) });
  history.replaceState(null, "", location.pathname);
  const m = await r.json();
  if (!r.ok) throw new Error(m.error ?? "pairing failed");
  localStorage.setItem(KEY, m.token);
  return m.token;
}

applyUi(themeById("dark"));
const root = ReactDOM.createRoot(document.getElementById("root")!);
pair().then(
  (token) => {
    if (token) {
      const ws = location.protocol === "https:" ? "wss:" : "ws:";
      const base = location.pathname.replace(/[^/]*$/, "");
      client.locate = async () => {
        // Removed on the computer: the key is forgotten, and the page says how to pair again.
        if ((await fetch(`${base}me?device=${encodeURIComponent(token)}`)).status === 403) {
          localStorage.removeItem(KEY);
          location.reload();
        }
        return { url: `${ws}//${location.host}${base}ws?device=${encodeURIComponent(token)}` };
      };
    }
    root.render(<Phone paired={!!token} />);
  },
  (e: Error) => root.render(<Phone paired={false} error={e.message} />),
);
