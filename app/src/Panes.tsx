// The split tree on screen: terminals, the dividers between them, and dragging panes around.
import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { client } from "./client";
import { terminals } from "./terminals";
import { startDrag } from "./drag";
import { shellQuote, type Node, type Side } from "./layout";
import { ArrowRightLeft, Check, CircleDashed, CircleDot, GitBranch, Hourglass, PanelRightClose, RotateCw, X } from "lucide-react";
import type { IssueRef, Ship } from "./protocol";
import { Dot, Rename } from "./widgets";
import { time } from "./format";

/** Where a dragged pane would land: beside the target on a side, or swapped with it ("center"). */
export type Zone = Side | "center";
/** A drag over the panes: a pane's (`src`), or a tab's; `label` names it by the pointer. `fill`: a
 *  tab over an empty tab, which it would fill. */
export type PaneDrag = { src?: number; label: string; fill?: boolean; x: number; y: number; target?: number; zone?: Zone } | null;
/** What dropping in a zone does, said on it (before the target's name). */
const ZONE_SAYS: Record<Zone, string> = { left: "Split left of", right: "Split right of", top: "Split above", bottom: "Split below", center: "Swap with" };

const paneEls = () => [...document.querySelectorAll<HTMLElement>(".stage [data-pane]")];
const paneOf = (el: HTMLElement) => +el.dataset.pane!;

/** Which zone of the pane under (x, y) the pointer is in: the middle swaps (if `center`), the edges place beside. */
function zoneAt(el: HTMLElement, x: number, y: number, center: boolean): Zone {
  const r = el.getBoundingClientRect();
  const fx = (x - r.left) / r.width;
  const fy = (y - r.top) / r.height;
  if (center && fx > 0.3 && fx < 0.7 && fy > 0.3 && fy < 0.7) return "center";
  const edges: [Zone, number][] = [["left", fx], ["right", 1 - fx], ["top", fy], ["bottom", 1 - fy]];
  return edges.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
}

/** How far `r` lies beyond `from` in direction (dx, dy); negative = not in that direction. */
function gapTo(from: DOMRect, r: DOMRect, dx: number, dy: number) {
  if (dx) return dx > 0 ? r.left - from.right : from.left - r.right;
  return dy > 0 ? r.top - from.bottom : from.top - r.bottom;
}

/** The pane on screen nearest to `cur` in direction (dx, dy): close, and lined up with it. */
export function nearestPane(cur: number | undefined, dx: number, dy: number): number | undefined {
  const els = paneEls();
  const from = els.find((e) => paneOf(e) === cur)?.getBoundingClientRect();
  if (!from) return;
  const center = (r: DOMRect) => (dx ? r.top + r.height / 2 : r.left + r.width / 2);
  const scored = els
    .filter((e) => paneOf(e) !== cur)
    .map((e) => {
      const r = e.getBoundingClientRect();
      const gap = gapTo(from, r, dx, dy);
      return { id: paneOf(e), gap, score: gap + Math.abs(center(r) - center(from)) / 4 };
    })
    .filter((c) => c.gap >= -2);
  return scored.sort((a, b) => a.score - b.score)[0]?.id;
}

const WINDOWS = navigator.userAgent.includes("Windows");

/** Files dragged from the desktop onto a pane: the pane lights up, and the drop types the files'
 *  paths into it as a paste, as a terminal does (agents attach a pasted image path). The window
 *  gets drops from the OS with real paths (a web page wouldn't); positions are physical pixels. */
export function useFileDrop(onDrop: (pane: number) => void) {
  useEffect(() => {
    let lit: HTMLElement | null = null;
    const light = (el: HTMLElement | null) => {
      lit?.classList.remove("file-over");
      lit = el;
      lit?.classList.add("file-over");
    };
    const paneAt = (p: { x: number; y: number }) =>
      document.elementFromPoint(p.x / devicePixelRatio, p.y / devicePixelRatio)?.closest<HTMLElement>(".stage [data-pane]") ?? null;
    const off = getCurrentWebview().onDragDropEvent(({ payload: e }) => {
      if (e.type === "leave") return light(null);
      const el = paneAt(e.position);
      if (e.type !== "drop") return light(el);
      light(null);
      if (!el || !e.paths.length) return;
      terminals.paste(paneOf(el), e.paths.map((p) => shellQuote(p, WINDOWS)).join(" "));
      onDrop(paneOf(el));
    });
    return () => void off.then((f) => f());
  }, [onDrop]);
}

/** Where a drop at (x, y) would land: a pane on screen (not one `mine`) and the zone of it. */
export function landing(x: number, y: number, mine: (id: number) => boolean, center = true): { target?: number; zone?: Zone } {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>(".stage [data-pane]");
  return el && !mine(paneOf(el)) ? { target: paneOf(el), zone: zoneAt(el, x, y, center) } : {};
}

/** Dragging a pane by its header onto another pane: `onDrop` swaps them or places it beside.
 *  `show` draws another drag's preview (a tab dragged onto the panes). */
export function usePaneDrag(onDrop: (src: number, target: number, zone: Zone) => void, name: (id: number) => string) {
  const [drag, setDrag] = useState<PaneDrag>(null);
  const start = (e: React.PointerEvent, src: number) => {
    let cur: PaneDrag = null;
    const label = name(src);
    const move = (ev: PointerEvent) => {
      cur = { src, label, x: ev.clientX, y: ev.clientY, ...landing(ev.clientX, ev.clientY, (id) => id === src) };
      setDrag(cur);
    };
    const end = () => {
      setDrag(null);
      if (cur?.target !== undefined && cur.zone) onDrop(src, cur.target, cur.zone);
    };
    startDrag(e, { cursor: "grabbing", move, end, cancel: () => setDrag(null) });
  };
  return { drag, start, show: setDrag };
}

type SplitProps = {
  node: Node;
  path: string;
  focus?: number;
  name: (id: number) => string;
  state: (id: number) => string | undefined;
  resumeAt: (id: number) => number | undefined;
  /** Stopped on a usage limit: the account it offers to go on in, by name. */
  switchTo: (id: number) => string | undefined;
  onSwitch: (id: number) => void;
  /** The branch of a pane's own worktree, if it has one. */
  branch: (id: number) => string | undefined;
  /** The issue its worktree was started for, if one. */
  issue: (id: number) => IssueRef | undefined;
  /** Opens the pane's Changes pane (its branch, clicked). */
  onChanges: (id: number) => void;
  /** The latest CI run on its worktree's branch, once pushed; `onOpen` opens its page. */
  ci: (id: number) => Ship["ci"] | undefined;
  onOpen: (url: string) => void;
  renaming?: number;
  onRename: (v: string | null) => void;
  /** Double-click on a pane's title: edit it in place. */
  onStartRename: (id: number) => void;
  onFocus: (id: number) => void;
  /** Starts the pane again in its place, on the same conversation (so an update takes effect). */
  onReload: (id: number) => void;
  onClose: (id: number) => void;
  onMenu: (e: React.MouseEvent | React.KeyboardEvent, id: number) => void;
  drag: PaneDrag;
  onDragStart: (e: React.PointerEvent, id: number) => void;
  onRatio: (path: string, ratio: number, done: boolean) => void;
  /** What a leaf that's a view (not a pane) shows; null for a pane. */
  renderView: (id: number) => React.ReactNode | null;
};

export function SplitView(props: SplitProps) {
  const { node, path } = props;
  if ("pane" in node) return <Leaf id={node.pane} view={props.renderView(node.pane)} {...props} />;
  const drag = (e: React.PointerEvent) => {
    const box = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
    let r = node.ratio;
    startDrag(e, {
      cursor: node.dir === "row" ? "col-resize" : "row-resize",
      threshold: 0,
      move: (ev) => {
        r = node.dir === "row" ? (ev.clientX - box.left) / box.width : (ev.clientY - box.top) / box.height;
        props.onRatio(path, r, false); // live, local only
      },
      end: (dragged) => dragged && props.onRatio(path, r, true), // persist once
      cancel: () => props.onRatio(path, node.ratio, false), // as it was
    });
  };
  return (
    <div className={"split " + node.dir}>
      <div className="cell" style={{ flex: `${node.ratio} 1 0` }}>
        <SplitView {...props} node={node.a} path={path + "a"} />
      </div>
      <div
        className="divider"
        role="separator"
        aria-orientation={node.dir === "row" ? "vertical" : "horizontal"}
        aria-valuenow={Math.round(node.ratio * 100)}
        aria-label="Resize panes"
        tabIndex={0}
        onPointerDown={drag}
        onKeyDown={(e) => {
          const d = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
          if (!d) return;
          e.preventDefault();
          props.onRatio(path, node.ratio + d * 0.05, true); // kept within bounds by setRatio
        }}
      />
      <div className="cell" style={{ flex: `${1 - node.ratio} 1 0` }}>
        <SplitView {...props} node={node.b} path={path + "b"} />
      </div>
    </div>
  );
}

/** A pane's terminal, attached while it's shown. It refits as its box changes size, once a frame at
 *  most: a divider being dragged moves it on every pointer move, and each fit reflows the scrollback. */
export function Terminal({ id, className = "leaf-body" }: { id: number; className?: string }) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const e = terminals.entry(id);
    body.current!.appendChild(e.el);
    terminals.show(id);
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => terminals.show(id));
    });
    ro.observe(body.current!);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      e.el.remove();
      terminals.hide(id);
    };
  }, [id]);
  return <div className={className} ref={body} />;
}

/** An agent a Captain chat started, beside the chat (it's in no workspace): its name and state,
 *  Hide (it keeps working), Close, and its terminal. */
export function HelperPane({ id, name, state, onHide, onClose }: { id: number; name: string; state?: string; onHide: () => void; onClose: () => void }) {
  return (
    <section className="cap-helper" aria-label={name}>
      <header className="leaf-head">
        <Dot state={state} />
        <span className="leaf-title" title={name}>
          {name}
        </span>
        <button className="x" aria-label="Hide" title="Hide it (it keeps working)" onClick={onHide}>
          <PanelRightClose size={14} aria-hidden />
        </button>
        <button className="x" aria-label="Close" title="Close it (stops it)" onClick={onClose}>
          <X size={14} aria-hidden />
        </button>
      </header>
      <Terminal id={id} />
    </section>
  );
}

/** A leaf's header: its name (renamed in place), close; a pane's state, resume time and reload too. */
function LeafHead({ id, pane, name, state, resumeAt, switchTo, onSwitch, branch, issue, onChanges, ci, onOpen, renaming, onRename, onStartRename, onReload, onClose, onDragStart, onHeadMenu }: SplitProps & { id: number; pane: boolean; onHeadMenu?: (e: React.MouseEvent) => void }) {
  return (
    <div
      className="leaf-head"
      onPointerDown={(e) => onDragStart(e, id)}
      onContextMenu={onHeadMenu}
      // On the header, not the title: the drag gesture captures the pointer on the header.
      onDoubleClick={(e) => !(e.target as HTMLElement).closest(".rename, button") && onStartRename(id)}
      title="Double-click to rename · Drag to move"
    >
      {pane && <Dot state={state(id)} />}
      {renaming === id ? <Rename value={name(id)} onDone={onRename} /> : <span className="leaf-title">{name(id)}</span>}
      {pane && <IssueBadge issue={issue(id)} onOpen={onOpen} />}
      {pane && branch(id) && (
        <button className="leaf-branch" tabIndex={-1} title="The branch of this pane's worktree. Click to see its changes." onMouseDown={(e) => e.stopPropagation()} onClick={() => onChanges(id)}>
          <GitBranch size={11} aria-hidden /> {branch(id)}
        </button>
      )}
      {pane && <CiBadge ci={ci(id)} onOpen={onOpen} />}
      {pane && <ResumeBadge at={resumeAt(id)} />}
      {pane && switchTo(id) && (
        <button className="leaf-switch" tabIndex={-1} title="This account is out of usage. Click to continue the conversation in another account, in this pane." onMouseDown={(e) => e.stopPropagation()} onClick={() => onSwitch(id)}>
          <ArrowRightLeft size={11} aria-hidden /> Continue in {switchTo(id)}
        </button>
      )}
      {pane && (
        <button className="x" tabIndex={-1} aria-label="Reload" title="Reload: start it again, on the same conversation" onMouseDown={(e) => e.stopPropagation()} onClick={() => onReload(id)}>
          <RotateCw size={13} aria-hidden />
        </button>
      )}
      <button className="x" tabIndex={-1} aria-label="Close" title="Close" onMouseDown={(e) => e.stopPropagation()} onClick={() => onClose(id)}>
        <X size={13} aria-hidden />
      </button>
    </div>
  );
}

/** A leaf: a pane (its terminal), or a view of the window's own (`view`: a flow pane), which
 *  has its own right-click menus (only its header has the pane's). */
function Leaf(props: SplitProps & { id: number; view: React.ReactNode | null }) {
  const { id, view, focus, onFocus, onMenu, drag } = props;
  const menu = (e: React.MouseEvent) => onMenu(e, id);
  return (
    <div
      className={"leaf" + (view ? " view" : "") + (focus === id ? " focused" : "") + (drag?.src === id ? " drag-src" : "")}
      data-pane={id}
      aria-current={focus === id}
      onMouseDown={(e) => e.button === 0 && focus !== id && onFocus(id)}
      onContextMenu={view ? undefined : menu}
    >
      {drag?.target === id && drag.zone && (
        <div className={"drop-zone " + drag.zone}>
          <span>
            {ZONE_SAYS[drag.zone]} {props.name(id)}
          </span>
        </div>
      )}
      <LeafHead {...props} pane={!view} onHeadMenu={view ? menu : undefined} />
      {view ? <div className="leaf-body view-body">{view}</div> : <Terminal id={id} />}
    </div>
  );
}

const CI = { pending: CircleDashed, passing: Check, failing: X };

function CiBadge({ ci, onOpen }: { ci?: Ship["ci"]; onOpen: (url: string) => void }) {
  if (!ci) return null;
  const Icon = CI[ci.state];
  return (
    <button className={"leaf-ci " + ci.state} tabIndex={-1} title="The latest CI run on this branch. Click to open it." onMouseDown={(e) => e.stopPropagation()} onClick={() => onOpen(ci.url)}>
      <Icon size={11} aria-hidden /> CI {ci.state}
    </button>
  );
}

/** The issue a pane works on: its number; a click opens it on the web. */
function IssueBadge({ issue, onOpen }: { issue?: IssueRef; onOpen: (url: string) => void }) {
  if (!issue) return null;
  return (
    <button className="leaf-issue" tabIndex={-1} title={`Working on issue #${issue.number}: ${issue.title}. Click to open it.`} onMouseDown={(e) => e.stopPropagation()} onClick={() => onOpen(issue.url)}>
      <CircleDot size={11} aria-hidden /> #{issue.number}
    </button>
  );
}

/** How each of `ids` (panes in a worktree of their own) is on GitHub, asked every minute while the
 *  window is shown, and (`refresh`) once one was pushed or got a pull request. Cheap: the daemon asks
 *  gh only for a pushed branch, and at most once a minute (ten, once it's settled). */
export function useShips(ids: number[]) {
  const [ships, setShips] = useState<Record<number, Ship>>({});
  const refresh = (id: number) => void client.request({ t: "ship", pane: id }).then((s) => setShips((m) => ({ ...m, [id]: s })), () => {});
  const key = ids.join(",");
  useEffect(() => {
    if (!key) return;
    const ask = () => document.hidden || key.split(",").forEach((id) => refresh(+id));
    ask();
    const timer = setInterval(ask, 60_000);
    return () => clearInterval(timer);
  }, [key]);
  return [ships, refresh] as const;
}

function ResumeBadge({ at }: { at?: number }) {
  if (!at) return null;
  return (
    <span className="resume-badge" title="Out of usage. kaptn types “continue” when the limit resets. Type here to cancel.">
      <Hourglass size={11} aria-hidden /> Continues at {time(at * 1000)}
    </span>
  );
}
