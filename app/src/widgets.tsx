import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, X } from "lucide-react";
import { GROUPS, K } from "./commands";
import { useLatest } from "./util";
import { useReorder } from "./drag";
import { move } from "./layout";

/** `group`: its section in a list that has them (the palette's: commands.ts GROUPS). */
export type Item = { label: string; hint?: string; keys?: string; group?: string; run: () => void };

/** `items` in their sections, in GROUPS' order (those without one first), each item with its
 *  place in the whole list (what the keys move through). */
export function grouped<I extends { group?: string }>(items: I[]) {
  const at = (i: I) => GROUPS.indexOf(i.group as (typeof GROUPS)[number]);
  const sorted = items.map((i, n) => [i, n] as const).sort(([a, x], [b, y]) => at(a) - at(b) || x - y);
  const out: [string, [I, number][]][] = [];
  sorted.forEach(([i], n) => {
    const name = i.group ?? "";
    if (out[out.length - 1]?.[0] !== name) out.push([name, []]);
    out[out.length - 1][1].push([i, n]);
  });
  return out;
}

/** The one hint that leads to everything else: the palette. */
export function PaletteHint() {
  return (
    <span className="hints">
      Commands <Keys k={K.palette} />
    </span>
  );
}

/** A main view's head (Home's, Conversations', Flows'…): its title (a string: the view's heading),
 *  what's beside it, and the palette's hint at the end. */
export function PageHead({ title, children }: { title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <header className="page-head">
      {typeof title === "string" ? <h1 className="page-title">{title}</h1> : <div className="page-title">{title}</div>}
      {children}
      <span className="grow" />
      <PaletteHint />
    </header>
  );
}

/** A square box: a strip with its title (and count, and an action), then what's in it. The look of
 *  every view's groups. `tone` "needs": it waits on the user (an amber edge); `h`: its heading's
 *  level (h3 under a pop-up's own h2). */
export function Box({ title, count, tone, action, className, h: H = "h2", children }: { title: string; count?: number; tone?: "needs"; action?: React.ReactNode; className?: string; h?: "h2" | "h3"; children: React.ReactNode }) {
  return (
    <section className={["box", tone, className].filter(Boolean).join(" ")} aria-label={title}>
      <header className="box-head">
        <H className="box-title">{title}</H>
        {count ? <span className="box-count">{count}</span> : null}
        {action}
      </header>
      {children}
    </section>
  );
}

/** A main view: it fills the window beside the sidebar (a place, not a pop-up: Escape leaves it be;
 *  the sidebar and the palette go elsewhere). `actions`: in its head, after the title. */
export function Page({ title, className, actions, children }: { title: string; className?: string; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className={"page" + (className ? " " + className : "")} aria-label={title}>
      <PageHead title={title}>{actions}</PageHead>
      <div className="page-body">{children}</div>
    </section>
  );
}

/** A modal pop-up on the native <dialog>: it takes the keyboard (focus moves in, everything behind
 *  is inert, so keys never reach a terminal underneath) and gives focus back when it closes.
 *  Escape stays with the content (lists and sign-in panes decide what it means). */
export function Modal(props: { onClose: () => void; label?: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    // The dialog would put the keyboard on its first control (a sheet's close button). The content
    // names a better one (React's autoFocus runs before the dialog opens, too early); until that's
    // there (a list read from the daemon) the dialog itself holds it, and it moves there once it
    // comes, unless the keyboard has moved on.
    const first = () => d.querySelector<HTMLElement>("[data-autofocus]");
    d.focus();
    first()?.focus();
    if (first()) return () => d.close();
    const watch = new MutationObserver(() => {
      if (document.activeElement === d) first()?.focus();
      if (document.activeElement !== d) watch.disconnect();
    });
    watch.observe(d, { childList: true, subtree: true });
    return () => (watch.disconnect(), d.close());
  }, []);
  return (
    <dialog ref={ref} className="overlay" tabIndex={-1} aria-label={props.label} onCancel={(e) => e.preventDefault()} onMouseDown={props.onClose}>
      {props.children}
    </dialog>
  );
}

/** A large pop-up (settings, usage, runs): its title with a close button, the body, and a foot (by
 *  default `note`, then "ESC Close"). Escape is the caller's (`useEscape`, or its own keys). */
export function Sheet(props: { title: string; className?: string; onClose: () => void; note?: React.ReactNode; closeText?: string; foot?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Modal onClose={props.onClose} label={props.title}>
      <div className={"settings" + (props.className ? " " + props.className : "")} onMouseDown={(e) => e.stopPropagation()}>
        <h2 className="settings-title">
          {props.title}
          <button className="close-x" title="Close (Esc)" aria-label={`Close ${props.title.toLowerCase()}`} onClick={props.onClose}>
            <X size={18} aria-hidden />
          </button>
        </h2>
        {props.children}
        <div className="settings-foot">
          {props.foot ?? (
            <>
              <span>{props.note}</span>
              <button onClick={props.onClose}>
                <Keys k="Esc" /> {props.closeText ?? "Close"}
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** Keyboard list used by both the command palette and the new-pane picker. */
export function Palette(props: { title: string; items: Item[]; start?: number; filter?: boolean; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(props.start ?? 0);
  // In their sections; a section none of whose items match goes, its head too.
  const groups = grouped(props.items.filter((i) => `${i.label} ${i.hint ?? ""}`.toLowerCase().includes(q.toLowerCase())));
  const items = groups.flatMap(([, rows]) => rows.map(([i]) => i));
  useEffect(() => setSel(q ? 0 : (props.start ?? 0)), [q]);
  const list = useRef<HTMLUListElement>(null);
  // A combobox over a listbox: the field keeps focus, screen readers follow the selected option.
  const id = useId();
  useEffect(() => {
    // Braces: scrollIntoView returns a promise in newer Chromium, and an effect may only return a cleanup.
    void list.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const pick = (i: Item | undefined) => {
    if (!i) return;
    props.onClose();
    i.run();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") setSel((s) => Math.min(items.length - 1, s + 1));
    else if (e.key === "ArrowUp") setSel((s) => Math.max(0, s - 1));
    else if (e.key === "Enter") pick(items[sel]);
    else if (e.key === "Escape") props.onClose();
    else if (!props.filter && /^[1-9]$/.test(e.key)) pick(items[+e.key - 1]);
    else return;
    e.preventDefault();
  };

  return (
    <Modal onClose={props.onClose}>
      {/* preventDefault: clicks must not steal focus from the input that handles the keys */}
      <div className="palette" onMouseDown={(e) => (e.stopPropagation(), e.target !== e.currentTarget.querySelector("input") && e.preventDefault())}>
        <div className="palette-title">{props.title}</div>
        <input
          data-autofocus
          role="combobox"
          aria-label={props.title}
          aria-expanded
          aria-controls={id}
          aria-activedescendant={items[sel] ? `${id}-${sel}` : undefined}
          className={props.filter ? "" : "hidden-input"}
          value={q}
          placeholder="Type to filter…"
          onChange={(e) => props.filter && setQ(e.target.value)}
          onKeyDown={onKey}
        />
        {!items.length && <p className="palette-none">{q ? `Nothing matches “${q}”` : "Nothing here yet."}</p>}
        <ul ref={list} id={id} role="listbox" aria-label={props.title}>
          {groups.map(([group, rows]) => {
            const options = rows.map(([i, n]) => (
              <li key={n} id={`${id}-${n}`} role="option" aria-selected={n === sel} className={n === sel ? "sel" : ""} onMouseEnter={() => setSel(n)} onClick={() => pick(i)}>
                {!props.filter && <span className="num">{n + 1}</span>}
                <span className="label">{i.label}</span>
                {i.hint && <span className="hint">{i.hint}</span>}
                {i.keys && <Keys k={i.keys} />}
              </li>
            ));
            if (!group) return options;
            return (
              <li key={group} role="group" aria-label={group}>
                <div className="palette-group" aria-hidden>
                  {group}
                </div>
                <ul role="none">{options}</ul>
              </li>
            );
          })}
        </ul>
      </div>
    </Modal>
  );
}

/** Asks before something that can't be undone. `confirm` names the action ("Close pane"). */
/** What a confirmation asks: its title and words, its button (`action`), and what that does. */
export type Confirmation = { title: string; body: string; action: string; run: () => void };

export function Confirm(props: { title: string; body: string; confirm: string; onConfirm: () => void; onClose: () => void }) {
  useEscape(props.onClose);
  return (
    <Modal onClose={props.onClose}>
      <div className="palette confirm" role="alertdialog" aria-label={props.title} onMouseDown={(e) => e.stopPropagation()}>
        <div className="confirm-title">{props.title}</div>
        <p className="confirm-body">{props.body}</p>
        <div className="confirm-actions">
          <button className="btn" data-autofocus onClick={props.onClose}>
            Cancel
          </button>
          <button className="btn danger" onClick={() => (props.onClose(), props.onConfirm())}>
            {props.confirm}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Keyboard for a row that acts as a button but holds other controls (so it can't be a <button>):
 *  Tab reaches it, Enter or Space activates it, the menu key or Shift+F10 opens its context menu. */
export function rowKeys(activate: () => void, menu: (e: React.KeyboardEvent) => void) {
  return {
    role: "button",
    tabIndex: 0,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      } else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) menu(e);
    },
  };
}

/** A key handler for a list of rows (those `selector` matches, inside the element it's on): from one
 *  of them, the arrows move to the next or the one before. Whether it took the key. */
export const arrowRows = (selector: string) => (e: React.KeyboardEvent<HTMLElement>) => {
  const row = e.target as HTMLElement;
  if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || !row.matches(selector)) return false;
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)];
  all[all.indexOf(row) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
  e.preventDefault();
  return true;
};

/** A keycap, written as the shortcut is (words, one style everywhere): <Keys k="Ctrl+Shift+D" />;
 *  arrows and page keys shortened. */
export function Keys({ k }: { k: string }) {
  const named: Record<string, string> = { PageUp: "PgUp", PageDown: "PgDn", ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓" };
  return <kbd>{k.replace(/PageUp|PageDown|Arrow(Left|Right|Up|Down)/, (m) => named[m])}</kbd>;
}

/** Calls `onClose` on Escape while the component is mounted and `active` (a popover: while it's
 *  open). Capture phase: a focused terminal (xterm) stops Escape from bubbling, and while something
 *  is open on top, Escape is its. */
export function useEscape(onClose: () => void, active = true) {
  const close = useLatest(onClose);
  useEffect(() => {
    if (!active) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), close());
    window.addEventListener("keydown", esc, true);
    return () => window.removeEventListener("keydown", esc, true);
  }, [active, close]);
}

type NavAccount = { id: string; agent: string; name: string };

/** Accounts grouped under their agent (the left column of usage and agent settings). */
export function AccountNav<A extends NavAccount>(props: {
  agents: { id: string; name: string }[];
  accounts: A[];
  sel?: string;
  onSel: (id: string) => void;
  hint?: (a: A) => string;
  /** The user's order changed (an agent dragged, its accounts along; or an account, within its
   *  agent): every agent's id and every account's, in it. None: no dragging. */
  onReorder?: (agents: string[], accounts: string[]) => void;
}) {
  const shown = props.agents.filter((a) => props.accounts.some((x) => x.agent === a.id));
  const accountsOf = (agent: string) => props.accounts.filter((x) => x.agent === agent);
  /** Every account, agent by agent in `agents`' order, an agent's own as `own` has them. */
  const reorder = (agents: string[], own?: [string, string[]]) =>
    props.onReorder?.(agents, agents.flatMap((g) => (own?.[0] === g ? own[1] : accountsOf(g).map((x) => x.id))));
  const groups = useReorder("y", (from, to) => reorder(move(shown.map((a) => a.id), from, to)));
  return (
    <>
      {shown.map((a, i) => (
        <div key={a.id} data-reorder={props.onReorder ? true : undefined} style={groups.style(i)}>
          <div className="vs-agent" title={props.onReorder ? "Drag to reorder (its accounts go along)" : undefined} onPointerDown={props.onReorder && ((e) => groups.start(e, i))}>
            {a.name}
          </div>
          <Accounts accounts={accountsOf(a.id)} sel={props.sel} onSel={props.onSel} hint={props.hint} onMove={props.onReorder && ((ids) => reorder(shown.map((g) => g.id), [a.id, ids]))} />
        </div>
      ))}
    </>
  );
}

/** An agent's accounts in AccountNav; `onMove`: their new order, dragged or moved with Alt+↑/↓. */
function Accounts<A extends NavAccount>({ accounts, sel, onSel, hint, onMove }: { accounts: A[]; sel?: string; onSel: (id: string) => void; hint?: (a: A) => string; onMove?: (ids: string[]) => void }) {
  const ids = accounts.map((x) => x.id);
  const rows = useReorder("y", (from, to) => onMove?.(move(ids, from, to)));
  const keys = (e: React.KeyboardEvent, i: number) => {
    const to = { ArrowUp: i - 1, ArrowDown: i + 1 }[e.altKey ? e.key : ""];
    if (to === undefined || !onMove || to < 0 || to >= ids.length) return;
    e.preventDefault();
    onMove(move(ids, i, to));
  };
  return accounts.map((x, i) => (
    <button
      key={x.id}
      data-reorder={onMove ? true : undefined}
      style={rows.style(i)}
      className={"vs-account" + (x.id === sel ? " on" : "")}
      aria-current={x.id === sel}
      data-autofocus={x.id === sel || undefined}
      title={onMove ? "Drag, or Alt+↑/↓, to reorder" : undefined}
      onPointerDown={onMove && ((e) => rows.start(e, i))}
      onKeyDown={(e) => keys(e, i)}
      onClick={() => onSel(x.id)}
    >
      {x.name}
      {hint && <span className="vs-hint">{hint(x)}</span>}
    </button>
  ));
}

/** A menu item: an action (`run`), or more items (`items`), opened beside it. `keys`: its shortcut,
 *  shown (a command's, from commands.ts). */
export type MenuItem = { label: string; keys?: string; run?: () => void; items?: MenuItem[]; danger?: boolean };
type Sub = { x: number; y: number; items: MenuItem[]; focus: boolean };

/** Right-click menu at (x, y). Any click outside, Escape, or picking an item closes it. An item with
 *  more items opens them beside it (pointing at it, clicking it, or →); ← goes back. */
export function ContextMenu(props: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  useEscape(props.onClose);
  // The keyboard goes back where it was (a row opened from the keyboard, a terminal), unless what was
  // picked put it somewhere (a rename field, a dialog: that one gives it back when it closes).
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    return () => {
      if (!document.activeElement || document.activeElement === document.body) opener?.focus();
    };
  }, []);
  const [sub, setSub] = useState<Sub | null>(null);
  const pick = (i: MenuItem) => (props.onClose(), i.run?.());
  const open = (i: MenuItem, el: HTMLElement, focus: boolean) => {
    if (!i.items) return setSub(null);
    const r = el.getBoundingClientRect();
    setSub({ x: r.right - 4, y: r.top - 4, items: i.items, focus });
  };
  return (
    <div className="menu-backdrop" onMouseDown={props.onClose} onContextMenu={(e) => (e.preventDefault(), props.onClose())}>
      <MenuList x={props.x} y={props.y} items={props.items} pick={pick} open={open} close={props.onClose} focus />
      {sub && <MenuList key={`${sub.x},${sub.y}`} x={sub.x} y={sub.y} items={sub.items} pick={pick} close={props.onClose} focus={sub.focus} back={() => setSub(null)} />}
    </div>
  );
}

type ListProps = { x: number; y: number; items: MenuItem[]; pick: (i: MenuItem) => void; open?: (i: MenuItem, el: HTMLElement, focus: boolean) => void; back?: () => void; close: () => void; focus: boolean };

/** One list of a menu, kept on screen. Arrow keys move between the items; Enter picks (they're buttons). */
function MenuList({ x, y, items, pick, open, back, close, focus }: ListProps) {
  const ul = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (focus) ul.current?.querySelector("button")?.focus();
  }, [focus]);
  const onKey = (e: React.KeyboardEvent) => {
    const all = [...ul.current!.querySelectorAll("button")];
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowRight" && items[i]?.items) return (e.preventDefault(), open?.(items[i], all[i], true));
    if (e.key === "ArrowLeft" && back) return (e.preventDefault(), back());
    if (e.key === "Tab") return (e.preventDefault(), close()); // a menu isn't a stop on the way
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: all.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    all[(to + all.length) % all.length]?.focus();
  };
  const left = Math.min(x, window.innerWidth - 200);
  const top = Math.max(8, Math.min(y, window.innerHeight - 36 * items.length - 16));
  return (
    <ul ref={ul} className="menu" role="menu" style={{ left, top }} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKey}>
      {items.map((i, n) => (
        <li key={n} role="none">
          <button
            role="menuitem"
            aria-haspopup={i.items ? "menu" : undefined}
            className={i.danger ? "danger" : ""}
            onMouseEnter={(e) => open?.(i, e.currentTarget, false)}
            onClick={(e) => (i.items ? open?.(i, e.currentTarget, true) : pick(i))}
          >
            <span className="menu-label">{i.label}</span>
            {i.keys && <Keys k={i.keys} />}
            {i.items && <span className="menu-more">›</span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** A text input that commits on blur or Enter (renames, numbers, settings), not on every key. It
 *  shows `value` again whenever that changes. */
export function Commit({ value, onCommit, ...rest }: { value: string; onCommit: (v: string) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return <input {...rest} value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && onCommit(v)} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />;
}

/** In-place text field: Enter or blur saves, Escape cancels (onDone(null)). Saving the name as it
 *  was shown is a cancel too, so an automatic name doesn't turn into a fixed one. */
export function Rename(props: { value: string; onDone: (v: string | null) => void }) {
  const done = useRef(false);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    props.onDone(v === props.value ? null : v);
  };
  return (
    <input
      className="rename"
      autoFocus
      defaultValue={props.value}
      onFocus={(e) => e.target.select()}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(e.currentTarget.value);
        if (e.key === "Escape") finish(null);
      }}
      onBlur={(e) => finish(e.target.value)}
    />
  );
}

/** What each state is called (its mark, a chat's header). */
export const STATE_LABEL: Record<string, string> = { working: "working", needs: "needs you", done: "done" };

/** Status mark; nothing for idle. Each state has its own shape (ring, diamond, dot), not only its
 *  own color, and says its name to screen readers. */
export function Dot({ state }: { state?: string }) {
  if (!state || !STATE_LABEL[state]) return null;
  return <span className={"dot " + state} role="img" aria-label={STATE_LABEL[state]} title={STATE_LABEL[state]} />;
}

/** A line saying `who` needs an agent account first, and the way to set one up. */
export function NeedsAccount({ who, className, onSetUp }: { who: string; className: string; onSetUp: () => void }) {
  return (
    <p className={className}>
      {who} needs an agent account first.{" "}
      <button className="btn" onClick={onSetUp}>
        Set up an account
      </button>
    </p>
  );
}

/** Where an account-based view starts: what it is, and the way to set an account up. */
export function EmptyAccounts({ what, onSetUp }: { what: string; onSetUp: () => void }) {
  return (
    <div className="empty-state">
      <p className="empty-state-title">No agent accounts yet</p>
      <p className="settings-help">{what}</p>
      <button className="btn" onClick={onSetUp}>
        Set up an agent account
      </button>
    </div>
  );
}

// ---- a box of rows (Home's, Issues') ----

/** How many rows a box beside others shows (Home's: one height for all, main.css), the rest behind
 *  "Show all". */
export const SIDE_ROWS = 3;

/** A row: its mark, what it is, a detail after it; a click goes to it. `actions`: buttons beside it. */
export type Row = { key: string; state?: string; text: string; meta?: string; title?: string; mono?: boolean; go: () => void; actions?: { label: string; run: () => void }[] };

/** The row beside `from`'s (after it, else before): where the keyboard goes when its row may go. */
const nextRow = (from: HTMLElement) => {
  const line = from.closest(".box-line");
  return (line?.nextElementSibling ?? line?.previousElementSibling)?.querySelector<HTMLElement>("[data-row]");
};

/** A box of rows, their count in its strip; `empty`: what it says with none. `limit`: at most that
 *  many shown, the rest behind "Show all". */
export function Rows({ title, rows, empty, tone, limit, action }: { title: string; rows: Row[]; empty: string; tone?: "needs"; limit?: number; action?: React.ReactNode }) {
  const [all, setAll] = useState(false);
  const more = limit !== undefined && rows.length > limit;
  const toggle = more && (
    <button className="link home-all" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? "Show fewer" : `Show all ${rows.length}`} <ChevronDown size={13} aria-hidden />
    </button>
  );
  return (
    <Box title={title} count={rows.length} tone={rows.length ? tone : undefined} action={(toggle || action) && <>{toggle}{action}</>}>
      {rows.length ? (
        <div className="box-rows">
          {(more && !all ? rows.slice(0, limit) : rows).map((r, i) => (
            <div key={r.key} className="box-line">
              <button className="box-row" data-row tabIndex={i ? -1 : 0} onClick={r.go} title={r.title}>
                <span className="dot-slot">
                  <Dot state={r.state} />
                </span>
                <span className={"box-row-text" + (r.mono ? " mono" : "")} title={r.text}>
                  {r.text}
                </span>
                {r.meta && (
                  <span className="box-row-meta" title={r.meta}>
                    {r.meta}
                  </span>
                )}
              </button>
              {r.actions?.map((a) => (
                <button key={a.label} className="btn" onClick={(e) => (nextRow(e.currentTarget)?.focus(), a.run())}>
                  {a.label}
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <p className="box-empty">{empty}</p>
      )}
    </Box>
  );
}

// ---- settings' rows (Settings, Remote access) ----

/** A group of settings: a box of rows. */
export function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Box title={title} className="set-card" h="h3">
      {children}
    </Box>
  );
}

/** One setting: its name and a line of help, its control on the right. `label`: the whole row is
 *  the control's label, so a click anywhere on it works the control (a switch). */
export function SetRow({ title, help, label, children }: { title: string; help?: string; label?: boolean; children?: React.ReactNode }) {
  const Line = label ? "label" : "div";
  return (
    <Line className="set-row">
      <span>
        <b>{title}</b>
        {help && <span className="vs-help">{help}</span>}
      </span>
      {children}
    </Line>
  );
}

/** An on/off switch. */
export function Toggle({ on, label, set }: { on: boolean; label: string; set: (on: boolean) => void }) {
  return <button role="switch" aria-checked={on} aria-label={label} className="toggle" onClick={() => set(!on)} />;
}

/** A dropdown of `[value, label]` options. */
export function Choice({ label, value, options, set }: { label: string; value: string; options: [string, string][]; set: (v: string) => void }) {
  return (
    <select aria-label={label} value={value} onChange={(e) => set(e.target.value)}>
      {options.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );
}
