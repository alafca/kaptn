// Settings → Remote access: paired devices (a phone) reaching kaptn through Tailscale (remote.rs).
// The switch opens kaptn's second door on this computer; Tailscale's `serve` brings this computer's
// private address to it; a phone pairs with a one-time code (a QR code) and is listed with what it
// may do, changeable, or removed.
import { useEffect, useState } from "react";
import { client } from "./client";
import { ago } from "./format";
import type { Device, KaptnSettings, Perms, Tailscale } from "./protocol";
import { Group, SetRow, Toggle } from "./widgets";

type Status = { open: boolean; port: number; tailscale: Tailscale; devices: Device[] };
type Pairing = { link: string; svg: string; minutes: number; private: boolean };

/** What a device may do, as switches; watching is always allowed. */
const PERMS: [keyof Perms, string, string][] = [
  ["answer", "Answer", "Deny what the Captain asks, and message the Captain (which starts agents of its own). Allowing what it asks needs the powers below."],
  ["drive", "Start and stop agents", "Including on an issue, in a worktree of its own; and allow what the Captain asks, but shells."],
  ["typing", "Type into terminals", "Like sitting at this computer: anything a terminal can do, a shell the Captain asks for included."],
];

export function RemoteAccess({ settings }: { settings: KaptnSettings | null }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState("");
  const fail = (e: Error) => setError(e.message);
  const load = () => client.request({ t: "remotestatus" }).then((m) => (setStatus(m), setError("")), fail);
  useEffect(() => void load(), [settings?.remote]);
  // Back from Tailscale's admin page (in the browser): what changed there shows.
  useEffect(() => {
    const again = () => void load();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, []);
  if (!settings) return <p className="settings-help">Loading…</p>;
  const on = settings.remote;
  const toggle = (v: boolean) => void client.request({ t: "setsetting", key: "remote", value: v }).catch(fail);
  return (
    <div className="set-cards">
      <Group title="Remote access">
        <SetRow title="Let paired phones connect" help={`kaptn opens a second door on this computer (port ${settings.remote_port}), for paired devices only. Tailscale brings your phone to it.`} label>
          <Toggle on={on} label="Let paired phones connect" set={toggle} />
        </SetRow>
        {status && <TailscaleRow status={status} reload={setStatus} fail={fail} />}
      </Group>
      {on && <AddPhone fail={fail} onPaired={load} />}
      {status && <Devices devices={status.devices} reload={load} fail={fail} />}
      {error && <div className="vs-warn">{error}</div>}
    </div>
  );
}

/** Tailscale on this computer, and the address phones open. */
function TailscaleRow({ status, reload, fail }: { status: Status; reload: (s: Status) => void; fail: (e: Error) => void }) {
  const ts = status.tailscale;
  const [busy, setBusy] = useState(false);
  const serve = (on: boolean) => (setBusy(true), void client.request({ t: "remoteserve", on }).then(reload, fail).finally(() => setBusy(false)));
  if (!ts.installed)
    return (
      <SetRow title="Tailscale isn't installed" help="Install it on this computer and on your phone, signed in to the same account, then come back here.">
        <button className="btn" onClick={() => void client.request({ t: "openlink", target: "https://tailscale.com/download" })}>
          Get Tailscale
        </button>
      </SetRow>
    );
  if (!ts.running || !ts.name) return <SetRow title="Tailscale isn't connected" help="Open Tailscale on this computer and sign in, then come back here." />;
  if (!ts.https && !ts.serving)
    return (
      <SetRow title="Turn on HTTPS on Tailscale" help="In Tailscale's admin page, DNS: keep MagicDNS on and enable HTTPS Certificates, once for your network. Then come back here.">
        <button className="btn" onClick={() => void client.request({ t: "openlink", target: "https://login.tailscale.com/admin/dns" })}>
          Open the DNS page
        </button>
      </SetRow>
    );
  const address = `https://${ts.name}:${status.port}`;
  return (
    <>
      <SetRow title={ts.serving ? "Your phone opens" : "This computer on Tailscale"} help={ts.serving ? `${address} (only on your Tailscale network)` : `${ts.name}. Setting up the address runs Tailscale's \`serve\` for kaptn's port, on your private network only.`}>
        <button className="btn" disabled={busy} onClick={() => serve(!ts.serving)}>
          {ts.serving ? "Stop" : "Set up the address"}
        </button>
      </SetRow>
      <p className="settings-help">Keep it yours: turn on two-step sign-in for the account Tailscale uses, and device approval in Tailscale's admin page. Never turn on Tailscale Funnel for kaptn: it would put it on the public internet.</p>
    </>
  );
}

/** Pairing a phone: what it may do, then a QR code it scans (a one-time code, five minutes). */
function AddPhone({ fail, onPaired }: { fail: (e: Error) => void; onPaired: () => void }) {
  const [perms, setPerms] = useState<Perms>({ answer: true, drive: true, typing: true });
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const start = () => void client.request({ t: "pairstart", perms }).then(setPairing, fail);
  return (
    <Group title="Add a phone">
      {PERMS.map(([k, title, help]) => (
        <SetRow key={k} title={title} help={help} label>
          <Toggle on={perms[k]} label={title} set={(v) => setPerms({ ...perms, [k]: v })} />
        </SetRow>
      ))}
      {pairing ? (
        <div className="pairing">
          <img className="pairing-qr" alt="Pairing QR code" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.svg)}`} />
          <div className="pairing-text">
            <p>Scan it with the phone's camera, or open this link on it. It works once, for {pairing.minutes} minutes.</p>
            <p className="mono pairing-link">{pairing.link}</p>
            {!pairing.private && <p className="vs-warn">Tailscale isn't set up: this link only works on this computer.</p>}
            <button className="btn" onClick={() => (setPairing(null), onPaired())}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <SetRow title="Pair a phone" help="Shows a QR code for it to scan.">
          <button className="btn primary" onClick={start}>
            Show the code
          </button>
        </SetRow>
      )}
    </Group>
  );
}

/** The paired devices: what each may do (changeable), when it was last connected, Remove. */
function Devices({ devices, reload, fail }: { devices: Device[]; reload: () => void; fail: (e: Error) => void }) {
  const set = (d: Device, perms: Perms) => void client.request({ t: "deviceset", id: d.id, perms }).then(reload, fail);
  return (
    <Group title={`Paired phones${devices.length ? ` (${devices.length})` : ""}`}>
      {!devices.length && <p className="settings-help">None yet.</p>}
      {devices.map((d) => (
        <div key={d.id} className="device">
          <div className="device-head">
            <b>{d.name}</b>
            <span className="account-dir">{d.seen ? `last connected ${ago(d.seen)}` : "not connected yet"}</span>
            <Remove onRemove={() => void client.request({ t: "deviceremove", id: d.id }).then(reload, fail)} />
          </div>
          {PERMS.map(([k, title]) => (
            <SetRow key={k} title={title} label>
              <Toggle on={d.perms[k]} label={`${d.name}: ${title}`} set={(v) => set(d, { ...d.perms, [k]: v })} />
            </SetRow>
          ))}
        </div>
      ))}
    </Group>
  );
}

/** Remove, asked twice: it can't connect again until it's paired again. */
function Remove({ onRemove }: { onRemove: () => void }) {
  const [sure, setSure] = useState(false);
  return sure ? (
    <button className="btn danger" onClick={() => (setSure(false), onRemove())}>
      Remove?
    </button>
  ) : (
    <button className="btn" onClick={() => setSure(true)}>
      Remove
    </button>
  );
}
