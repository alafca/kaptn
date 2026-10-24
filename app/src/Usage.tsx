// Usage: tokens and limits per account, from each agent's own local records (read by the daemon).
import { useEffect, useRef, useState } from "react";
import { client } from "./client";
import type { AccountUsage, Agent, Tokens } from "./protocol";
import { AccountNav, Box, EmptyAccounts, Page } from "./widgets";
import { tokens } from "./util";
import { dateTime, longDay, weekday } from "./format";

/** The kinds of tokens a day's bar is made of, bottom up: what was written, what was read, then the
 *  cache's (shown with "Show cache"; reads are most of the total and drown the rest). */
const KINDS = [
  ["output", "Output", "k-out"],
  ["input", "Input", "k-in"],
  ["cache_write", "Cache write", "k-cw"],
  ["cache_read", "Cache read", "k-cr"],
] as const;
/** The kinds counted, with the cache's or without: the chart and the figures above it agree. */
const kindsOf = (cache: boolean) => KINDS.filter(([k]) => cache || !k.startsWith("cache"));
const counted = (cache: boolean) => (t?: Tokens) => (t ? kindsOf(cache).reduce((s, [k]) => s + t[k], 0) : 0);
/** "YYYY-MM-DD" of the local day (the daemon's days are this window's, by its UTC offset). */
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** "resets in 3h 31m" / "resets in 5d 17h" / "resets in 12m". */
const resetsIn = (unix: number) => {
  if (unix * 1000 <= Date.now()) return "reset since (waiting for the agent's next report)";
  const mins = Math.round((unix * 1000 - Date.now()) / 60000);
  const [d, h, m] = [Math.floor(mins / 1440), Math.floor((mins % 1440) / 60), mins % 60];
  return "resets in " + (d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`);
};
/** The account's rate-limit windows, as the agent last reported them (labels come from the daemon). */
function Limits({ a, agentName, limitsHelp }: { a: AccountUsage; agentName: string; limitsHelp: string }) {
  const u = a.usage!;
  return (
    <Box title={`${agentName} usage · ${a.name}`} className="limits">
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
        <p className="settings-help">{limitsHelp}</p>
      )}
      {u.limits_at && <div className="limit-reset">As of {dateTime(u.limits_at * 1000)}</div>}
    </Box>
  );
}

/** `onSetUp`: open agent accounts in settings (shown when there are none yet). */
/** `accounts`: in the user's order (the daemon keeps it); `onReorder`: a new one, dragged here. */
export function Usage({ agents, accounts, onSetUp, onReorder }: { agents: Agent[]; accounts: { id: string }[]; onSetUp: () => void; onReorder: (agents: string[], accounts: string[]) => void }) {
  const [data, setData] = useState<{ days: number; accounts: AccountUsage[] } | null>(null);
  const [sel, setSel] = useState<string>();
  const [error, setError] = useState<string>();
  const [cache, setCache] = useState(false);

  useEffect(() => {
    client.request({ t: "usage", offset: -new Date().getTimezoneOffset() }).then(
      (m) => {
        setData({ days: m.days, accounts: m.accounts });
        setSel((s) => s ?? m.accounts[0]?.id);
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  const acct = data?.accounts.find((a) => a.id === sel);
  // As the user ordered them (the daemon's usage reply is from before a drag).
  const ordered = data ? accounts.flatMap((x) => data.accounts.filter((a) => a.id === x.id)) : [];
  return (
    <Page title="Usage" className="usage" actions={<span className="page-note">From the agents' own local records. Limits as each agent last reported them.</span>}>
      {data && !data.accounts.length ? (
        <EmptyAccounts what="Token use and limits show here for each agent account." onSetUp={onSetUp} />
      ) : (
        <div className="vs">
          <nav className="vs-nav">
            {!data && <p className="settings-help">{error ?? "Reading…"}</p>}
            {data && (
              <AccountNav
                agents={agents}
                accounts={ordered}
                sel={sel}
                onSel={setSel}
                onReorder={onReorder}
                hint={(x) => tokens(Object.values(x.usage?.days ?? {}).reduce((s, t) => s + counted(cache)(t), 0))}
              />
            )}
          </nav>
          <section className="vs-body">{acct && <AccountView a={acct} days={data!.days} agent={agents.find((x) => x.id === acct.agent)} cache={cache} setCache={setCache} />}</section>
        </div>
      )}
    </Page>
  );
}

function AccountView({ a, days, agent, cache, setCache }: { a: AccountUsage; days: number; agent?: Agent; cache: boolean; setCache: (on: boolean) => void }) {
  const agentName = agent?.name ?? a.agent;
  const u = a.usage;
  if (!u) return <p className="settings-help">No usage recorded for this account yet.</p>;
  // The last `days` local days, oldest first, including days with no use (each at noon: a day
  // away is then always the day before, summer time or not).
  const series = Array.from({ length: days }, (_, i) => {
    const date = new Date();
    date.setHours(12, 0, 0, 0);
    date.setDate(date.getDate() - (days - 1 - i));
    return { day: dayKey(date), date, t: u.days[dayKey(date)] };
  });
  const sum = (n: number) => series.slice(-n).reduce((s, x) => s + counted(cache)(x.t), 0);
  const models = Object.entries(u.models).sort((x, y) => y[1] - x[1]).slice(0, 5);

  return (
    <div className="usage-body">
      <Limits a={a} agentName={agentName} limitsHelp={agent?.limits_help ?? ""} />
      <div className="tiles">
        <Tile label="Today" value={tokens(sum(1), true)} />
        <Tile label="Last 7 days" value={tokens(sum(7), true)} />
        <Tile label={`Last ${days} days`} value={tokens(sum(days), true)} />
        <Tile label={u.sessions === 1 ? "Conversation" : "Conversations"} value={String(u.sessions)} />
      </div>

      <Box title="Tokens per day" className="usage-chart">
        <DailyBars series={series} cache={cache} setCache={setCache} />
      </Box>

      {models.length > 0 && (
        <Box title={`Models · last ${days} days`}>
          <table className="models">
            <tbody>
              {models.map(([m, n]) => (
                <tr key={m}>
                  <td>{m}</td>
                  <td>{tokens(n)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Box>
      )}
    </div>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <Box title={label}>
      <div className="tile-value">{value}</div>
    </Box>
  );
}

/** A round step for about three gridlines up to `max` (1, 2 or 5 times a power of ten). */
function step(max: number) {
  const raw = max / 3;
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  return Math.max(1, [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? p * 10);
}

/** The box's width as it changes (the chart is drawn at its real size, so its text stays the UI's). */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setW(Math.round(e.contentRect.width)));
    if (ref.current) ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** Tokens per day, stacked by kind on one axis, with gridlines; point at a day for its breakdown, or
 *  Tab to the chart (one stop) and move between days with the arrows, Home and End. */
function DailyBars({ series, cache, setCache }: { series: { day: string; date: Date; t?: Tokens }[]; cache: boolean; setCache: (on: boolean) => void }) {
  const [hover, setHover] = useState<number | null>(null);
  // The day the keyboard is on (the one tab stop): today, until it moves.
  const [cur, setCur] = useState(series.length - 1);
  const days = useRef<SVGSVGElement>(null);
  const [box, W] = useWidth();
  const kinds = kindsOf(cache);
  // The legend and the tip list the kinds top down, as the bars stack them.
  const topDown = [...kinds].reverse();
  const value = counted(cache);
  const peak = Math.max(1, ...series.map((x) => value(x.t)));
  const s = step(peak);
  const top = Math.ceil(peak / s) * s;
  const [H, left, bottom] = [160, 44, 20];
  const plot = W - left;
  const slot = plot / series.length;
  const bw = Math.max(2, slot * 0.65);
  const y = (v: number) => H - (v / top) * H;
  const today = dayKey(new Date());
  const h = series[hover ?? -1];
  const onKeyDown = (e: React.KeyboardEvent) => {
    const to = { ArrowLeft: cur - 1, ArrowRight: cur + 1, Home: 0, End: series.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    days.current?.querySelectorAll<SVGGElement>("g[tabindex]")[Math.max(0, Math.min(series.length - 1, to))]?.focus();
  };
  return (
    <div className="bars" ref={box} onMouseLeave={() => setHover(null)}>
      <div className="bars-legend">
        {topDown.map(([k, label, cls]) => (
          <span key={k}>
            <i className={cls} aria-hidden /> {label}
          </span>
        ))}
        <label className="bars-cache">
          <input type="checkbox" checked={cache} onChange={(e) => setCache(e.target.checked)} /> Show cache
        </label>
      </div>
      <svg ref={days} width={W} height={H + bottom} role="group" aria-label="Tokens per day. Left and right arrows move between days." onKeyDown={onKeyDown}>
        {Array.from({ length: top / s + 1 }, (_, i) => i * s).map((v) => (
          <g key={v}>
            <line x1={left} x2={W} y1={y(v)} y2={y(v)} className={v ? "grid" : "axis"} />
            <text x={left - 6} y={y(v) + 4} className="tick" textAnchor="end">
              {tokens(v)}
            </text>
          </g>
        ))}
        {series.map((x, i) => {
          const x0 = left + i * slot + (slot - bw) / 2;
          let base = 0;
          const segs = kinds.map(([k, , cls]) => {
            const v = x.t ? x.t[k] : 0;
            const seg = { cls, y0: base, y1: base + v };
            base += v;
            return seg;
          }).filter((g) => g.y1 > g.y0);
          const label = `${longDay(x.date)}: ${tokens(value(x.t))} tokens`;
          return (
            <g key={x.day} className={hover !== null && hover !== i ? "dim" : undefined} onMouseEnter={() => setHover(i)} onFocus={() => (setCur(i), setHover(i))} onBlur={() => setHover(null)} tabIndex={i === cur ? 0 : -1} role="img" aria-label={label}>
              <rect x={left + i * slot} y={0} width={slot} height={H} className="hit" />
              {!segs.length && <rect x={x0} y={H - 2} width={bw} height={2} className="none" />}
              {segs.map((g, j) => {
                const [yt, yb] = [y(g.y1), y(g.y0)];
                // 2px between stacked parts; only the top one has rounded corners.
                const ht = Math.max(1, yb - yt - (j ? 2 : 0));
                const r = j === segs.length - 1 ? Math.min(4, bw / 2, ht) : 0;
                return <path key={g.cls} className={g.cls} d={`M${x0},${yt + ht} V${yt + r} Q${x0},${yt} ${x0 + r},${yt} H${x0 + bw - r} Q${x0 + bw},${yt} ${x0 + bw},${yt + r} V${yt + ht} Z`} />;
              })}
              {x.day === today && <circle cx={x0 + bw / 2} cy={H + 6} r={2} className="today" />}
              {(i % 7 === (series.length - 1) % 7 || i === series.length - 1) && (
                <text x={x0 + bw / 2} y={H + 16} className="tick" textAnchor={i === series.length - 1 ? "end" : "middle"}>
                  {weekday(x.date)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {!series.some((x) => value(x.t)) && <p className="bars-empty">No use in these days.</p>}
      {h && (
        <div className="bars-tip" role="status" style={{ left: Math.min(W - 220, Math.max(0, left + hover! * slot + slot / 2 - 110)) }}>
          <b>{longDay(h.date)}</b>
          {h.t ? (
            [...KINDS].reverse().map(([k, label, cls]) => (
              <span key={k}>
                <i className={cls} aria-hidden /> {label} <b>{tokens(h.t![k])}</b>
              </span>
            ))
          ) : (
            <span>No use</span>
          )}
        </div>
      )}
    </div>
  );
}
