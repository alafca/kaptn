// The phone's notifications (push.rs on the computer, sw.js here): on or off from the phone, and a
// tapped one opening what it's about.
import { useEffect, useRef, useState } from "react";
import { client } from "../client";

/** This browser can get them (a secure page: kaptn's Tailscale address, or this computer). */
const pushable = () => "serviceWorker" in navigator && "PushManager" in window && window.isSecureContext;

const current = async () => (await navigator.serviceWorker.ready).pushManager.getSubscription();
const drop = async () => void (await (await current())?.unsubscribe());

async function turnOn() {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are blocked for this page: allow them in the browser's settings for it.");
  const { key } = await client.request({ t: "pushkey" });
  // Anew each time: one made with another key (kaptn reinstalled elsewhere) wouldn't be delivered.
  await drop();
  const sub = await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await client.request({ t: "pushset", sub: sub.toJSON() });
}

async function turnOff() {
  await drop();
  await client.request({ t: "pushset", sub: null });
}

/** Whether this phone gets notifications (null: this browser can't), and a switch for them. Once
 *  `connected`, the subscription this browser has is told to the computer again: it may have
 *  forgotten it (the phone removed and paired again, the subscription dropped as gone). */
export function usePush(connected: boolean, report: (e: Error) => void): [boolean | null, () => void] {
  const [on, setOn] = useState<boolean | null>(null);
  const busy = useRef(false);
  useEffect(() => {
    if (!pushable()) return;
    void navigator.serviceWorker.register("sw.js").catch(report);
    void current().then((s) => setOn(!!s && Notification.permission === "granted"));
  }, []);
  useEffect(() => {
    if (connected && on) void current().then((s) => s && client.request({ t: "pushset", sub: s.toJSON() })).catch(report);
  }, [connected, on]);
  const toggle = () => {
    // One at a time: two turnOns at once could leave the computer with the one dropped.
    if (busy.current) return;
    busy.current = true;
    void (on ? turnOff() : turnOn())
      .then(() => setOn(!on), report)
      .finally(() => (busy.current = false));
  };
  return [on, toggle];
}

/** What a tapped notification opens (`pane=3`, `thread=5`): from the address the page opened at,
 *  or, the page already open, from its service worker. Gone to once `connected` (a chat's history
 *  is asked for as it opens). */
export function useOpened(connected: boolean, go: (open: string) => void) {
  const [want, setWant] = useState<string | null>(null);
  useEffect(() => {
    if (location.hash.length > 1) {
      setWant(location.hash.slice(1));
      history.replaceState(null, "", location.pathname + location.search);
    }
    if (!pushable()) return;
    const heard = (e: MessageEvent) => typeof e.data?.open === "string" && setWant(e.data.open);
    navigator.serviceWorker.addEventListener("message", heard);
    return () => navigator.serviceWorker.removeEventListener("message", heard);
  }, []);
  useEffect(() => {
    if (!connected || want === null) return;
    go(want);
    setWant(null);
  }, [connected, want]);
}
