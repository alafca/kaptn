// Usage: tokens and limits per account, from each agent's own local records (read by the daemon).
import { useEffect, useState } from "react";
import { client } from "./client";
import type { Agent } from "./Settings";
import { X } from "lucide-react";
import { AccountNav, EmptyAccounts, Modal, useEscape } from "./Palette";

type Tokens = { input: number; output: number; cache_read: number; cache_write: number };
type Limit = { label: string; used_percent: number; resets_at?: number };
type AccountUsage = {
  id: string;
  agent: string;
  name: string;
  usage: { days: Record<string, Tokens>; models: Record<string, number>; sessions: number; limits: Limit[]; limits_at?: number } | null;
};

const total = (t?: Tokens) => (t ? t.input + t.output + t.cache_read + t.cache_write : 0);
const fmt = (n: number) => (n >= 1e9 ? (n / 1e9).toFixed(1) + "B" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n));
const utcDay = (d: Date) => d.toISOString().slice(0, 10);
/** "resets in 3h 31m" / "resets in 5d 17h" / "resets in 12m". */
const resetsIn = (unix: number) => {
  if (unix * 1000 <= Date.now()) return "reset since (waiting for the agent's next report)";
  const mins = Math.round((unix * 1000 - Date.now()) / 60000);
  const [d, h, m] = [Math.floor(mins / 1440), Math.floor((mins % 1440) / 60), mins % 60];
  return "resets in " + (d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`);
};
/** The account's rate-limit windows, as the agent last reported them (labels come from the daemon). */
function Limits({ a, agentName }: { a: AccountUsage; agentName: string }) {
  const u = a.usage!;
  return (
    <div className="limits">
      <div className="limits-title">
        {agentName} usage · {a.name}
      </div>
      {u.limits.length ? (
        u.limits.map((l) => (
          <div key={l.label} className="limit">
            <div className="limit-head">
              <span>{l.label}</span>
              <b>{Math.round(l.used_percent)}%</b>
            </div>
            <div className="meter-track">
              <div className={"meter-fill" + (l.used_percent >= 90 ? " high" : "")} style={{ width: `${Math.max(1, Math.min(100, l.used_percent))}%` }} />
            </div>
            {l.resets_at && <div className="limit-reset">{resetsIn(l.resets_at)}</div>}
          </div>
        ))
      ) : (
        <p className="settings-help">
          {a.agent === "claude"
            ? "Claude reports its limits only inside a running session: open a Claude pane for this account in kaptn and send it one message."
            : a.agent === "codex"
              ? "Codex reports its limits after this account's first session."
              : "opencode has no limits of its own; they're its providers'."}
        </p>
      )}
      {u.limits_at && <div className="limit-reset">As of {new Date(u.limits_at * 1000).toLocaleString()}</div>}
    </div>
  );
}

/** `onSetUp`: open agent accounts in settings (shown when there are none yet). */
export function Usage({ agents, onClose, onSetUp }: { agents: Agent[]; onClose: () => void; onSetUp: () => void }) {
  const [data, setData] = useState<{ days: number; accounts: AccountUsage[] } | null>(null);
  const [sel, setSel] = useState<string>();

  useEffect(() => {
    client.request({ t: "usage" }).then((m) => {
      setData({ days: m.days, accounts: m.accounts });
      setSel((s) => s ?? m.accounts[0]?.id);
    });
  }, []);
  useEscape(onClose);

  const acct = data?.accounts.find((a) => a.id === sel);
  return (
    <Modal onClose={onClose}>
      <div className="settings usage" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-title">
          Usage
          <button className="close-x" title="Close (Esc)" aria-label="Close usage" onClick={onClose}>
            <X size={18} aria-hidden />
          </button>
        </div>
        <div className="vs">
          <nav className="vs-nav">
            {!data && <p className="settings-help">Reading…</p>}
            {data && (
              <AccountNav
                agents={agents}
                accounts={data.accounts}
                sel={sel}
                onSel={setSel}
                hint={(x) => fmt(Object.values(x.usage?.days ?? {}).reduce((s, t) => s + total(t), 0))}
              />
            )}

          </nav>
          <section className="vs-body">
            {data && !data.accounts.length && <EmptyAccounts what="Token use and limits show here for each agent account." onSetUp={onSetUp} />}
            {acct && <AccountView a={acct} days={data!.days} agentName={agents.find((x) => x.id === acct.agent)?.name ?? acct.agent} />}
          </section>
        </div>
        <div className="settings-foot">
          <span>From the agents' own local records. Limits as each agent last reported them.</span>
          <button onClick={onClose}>
            <kbd>ESC</kbd> Close
          </button>
        </div>
      </div>
    </Modal>
  );
}

function AccountView({ a, days, agentName }: { a: AccountUsage; days: number; agentName: string }) {
  const u = a.usage;
  if (!u) return <p className="settings-help">No usage recorded for this account yet.</p>;
  // The last `days` UTC days, oldest first, including days with no use.
  const series = Array.from({ length: days }, (_, i) => {
    const d = utcDay(new Date(Date.now() - (days - 1 - i) * 86400000));
    return { day: d, t: u.days[d] };
  });
  const sum = (n: number) => series.slice(-n).reduce((s, x) => s + total(x.t), 0);
  const models = Object.entries(u.models).sort((x, y) => y[1] - x[1]).slice(0, 5);

  return (
    <div className="usage-body">
      <Limits a={a} agentName={agentName} />
      <div className="tiles">
        <Tile label="Today" value={fmt(sum(1))} />
        <Tile label="Last 7 days" value={fmt(sum(7))} />
        <Tile label={`Last ${days} days`} value={fmt(sum(days))} />
        <Tile label="Sessions" value={String(u.sessions)} />
      </div>


      <div className="vs-group-name">Tokens per day</div>
      <DailyBars series={series} />

      {models.length > 0 && (
        <>
          <div className="vs-group-name">Models (last {days} days)</div>
          <table className="models">
            <tbody>
              {models.map(([m, n]) => (
                <tr key={m}>
                  <td>{m}</td>
                  <td>{fmt(n)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="tile">
      <div className="tile-value">{value}</div>
      <div className="tile-label">{label}</div>
    </div>
  );
}

/** One series (total tokens per day): bars on a baseline, hover a bar for its breakdown. */
function DailyBars({ series }: { series: { day: string; t?: Tokens }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...series.map((x) => total(x.t)));
  const W = 600, H = 140, gap = 2;
  const bw = W / series.length - gap;
  const h = series[hover ?? -1];
  return (
    <div className="bars" onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${H + 18}`} role="img" aria-label="tokens per day">
        <line x1="0" x2={W} y1={H} y2={H} className="axis" />
        {series.map((x, i) => {
          const v = total(x.t);
          const bh = v ? Math.max(2, (v / max) * (H - 8)) : 0;
          const xpos = i * (bw + gap);
          return (
            <g key={x.day} onMouseEnter={() => setHover(i)}>
              <rect x={xpos} y={0} width={bw + gap} height={H} className="hit" />
              {bh > 0 && <rect x={xpos} y={H - bh} width={bw} height={bh} rx={Math.min(4, bw / 2)} className={"bar" + (hover === i ? " on" : "")} />}
              {(i % 7 === series.length % 7 || i === series.length - 1) && (
                <text x={i === series.length - 1 ? xpos + bw : xpos + bw / 2} y={H + 13} className="tick" textAnchor={i === series.length - 1 ? "end" : "middle"}>
                  {x.day.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="bars-tip">
        {h ? (
          <>
            <b>{h.day}</b> · {fmt(total(h.t))} tokens
            {h.t && ` (input ${fmt(h.t.input)} · output ${fmt(h.t.output)} · cache read ${fmt(h.t.cache_read)} · cache write ${fmt(h.t.cache_write)})`}
          </>
        ) : (
          <>{series.some((x) => total(x.t)) ? `peak ${fmt(max)} tokens/day · hover a bar for details` : "no use in this period"}</>
        )}
      </div>
    </div>
  );
}
