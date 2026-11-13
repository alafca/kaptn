// Every command kaptn has, in one table: the palette and the menus list it, the keyboard runs it,
// and the UI shows its keycap from the same entry. A new command is one row here.

/** Shortcuts, written as they're shown: "Ctrl+Shift+D". Matched on the physical key (e.code), so
 *  they work on every keyboard layout. */
export const K = {
  palette: "Ctrl+Shift+P",
  home: "Ctrl+Shift+H",
  captain: "Ctrl+Shift+K",
  conversations: "Ctrl+Shift+O",
  memory: "Ctrl+Shift+M",
  right: "Ctrl+Shift+D",
  down: "Ctrl+Shift+E",
  changes: "Ctrl+Shift+G",
  files: "Ctrl+Shift+F",
  tab: "Ctrl+Shift+T",
  close: "Ctrl+Shift+W",
  workspace: "Ctrl+Shift+N",
  prevTab: "Ctrl+PageUp",
  nextTab: "Ctrl+PageDown",
  theme: "Ctrl+Shift+L",
  settings: "Ctrl+Shift+,",
  usage: "Ctrl+Shift+U",
  sidebar: "Ctrl+Shift+B",
  captainList: "Ctrl+Shift+J",
  nextArea: "F6",
  prevArea: "Shift+F6",
  nextWs: "Ctrl+Alt+PageDown",
  prevWs: "Ctrl+Alt+PageUp",
} as const;

/** What fills the window beside the sidebar instead of a workspace's tabs (null: the tabs). */
export type Main = "home" | "captain" | "conversations" | "issues" | "memory" | "usage" | "flows" | null;

/** The palette's sections, in its order (the shortcuts list in settings follows it). */
export const GROUPS = ["Go to", "Pane", "Tab", "Workspace", "App"] as const;
export type Group = (typeof GROUPS)[number];

/** `hidden`: runs from the keyboard but isn't listed (e.g. the palette itself, workspace 1–9).
 *  A label ends in "…" only when the command asks for something before it acts. */
export type Command = { label: string; group?: Group; keys?: string; run: () => void; hidden?: boolean };

const CODE: Record<string, string> = { ",": "Comma" };

/** The `KeyboardEvent.code` of a shortcut's last part: "D" → KeyD, "1" → Digit1, "ArrowLeft" as is. */
function codeOf(key: string) {
  if (CODE[key]) return CODE[key];
  if (/^\d$/.test(key)) return "Digit" + key;
  return key.length === 1 ? "Key" + key.toUpperCase() : key;
}

export function chordMatches(keys: string, e: KeyboardEvent) {
  const parts = keys.split("+");
  const key = parts.pop()!;
  // No chord uses Meta: Cmd+Shift+arrows stay macOS's own (select to a line's or the text's end).
  const mods = e.ctrlKey === parts.includes("Ctrl") && e.shiftKey === parts.includes("Shift") && e.altKey === parts.includes("Alt") && !e.metaKey;
  return mods && e.code === codeOf(key);
}

/** A command of the dev edition only: in the public one, neither listed nor on a key. */
const dev = (c: Command): Command => (__KAPTN_DEV__ ? c : { ...c, keys: undefined, hidden: true });

/** What the keyboard can do, given the actions. */
type CommandActions = {
  palette: () => void;
  split: (where: "right" | "down" | "tab") => void;
  closePane: () => void;
  closeTab: () => void;
  newWorkspace: () => void;
  /** A terminal or an agent in a new worktree of the active workspace's repo. */
  worktreePane: () => void;
  renameWorkspace: () => void;
  renameTab: () => void;
  renamePane: () => void;
  changeFolder: () => void;
  /** The active workspace's notepad: in a pop-up, in a pane. */
  notes: () => void;
  notesPane: () => void;
  closeWorkspace: () => void;
  gotoWorkspace: (i: number) => void;
  /** Next (1) or previous (-1) workspace in the list. */
  cycleWorkspace: (d: number) => void;
  pickWorkspace: () => void;
  settings: (section?: "accounts") => void;
  /** A main view; "runs": Flows, on its Runs tab. */
  go: (to: Exclude<Main, null> | "runs") => void;
  /** Beside the focused pane (an agent's, a shell's, a flow pane): what it changed, its files. */
  changes: () => void;
  files: () => void;
  cycleTab: (d: number) => void;
  nextTheme: () => void;
  /** The sidebar: its names, or only icons and dots. */
  toggleSidebar: () => void;
  /** The Captain view's list of chats: shown, or the chat the full width. */
  toggleCaptainList: () => void;
  moveFocus: (dx: number, dy: number) => void;
  /** The keyboard pointer (nav.ts): through the sidebar ("y") or the tabs ("x"); Enter goes there. */
  point: (axis: "x" | "y", d: number) => void;
  /** The next (1) or previous (-1) pane of the tab, in reading order. */
  cyclePane: (d: number) => void;
  /** Swaps the focused pane with its neighbour that way. */
  movePane: (dx: number, dy: number) => void;
  /** Sidebar → tabs → panes, and round (F6, as in a browser). */
  cycleArea: (d: number) => void;
};

/** The commands by name, in the palette's order. Menus show the same entry (its label and keys),
 *  with a `run` of their own where they act on what was right-clicked. */
export function commands(a: CommandActions) {
  const [go, pane, tab, ws, app] = GROUPS;
  return {
    home: { label: "Home", group: go, keys: K.home, run: () => a.go("home") },
    captain: { label: "Captain", group: go, keys: K.captain, run: () => a.go("captain") },
    conversations: { label: "Conversations", group: go, keys: K.conversations, run: () => a.go("conversations") },
    issues: dev({ label: "Issues", group: go, run: () => a.go("issues") }),
    memory: dev({ label: "Memory", group: go, keys: K.memory, run: () => a.go("memory") }),
    usage: { label: "Usage", group: go, keys: K.usage, run: () => a.go("usage") },
    flows: dev({ label: "Flows", group: go, run: () => a.go("flows") }),
    runs: dev({ label: "Flow runs", group: go, run: () => a.go("runs") }),
    pickWorkspace: { label: "Go to workspace…", group: go, run: a.pickWorkspace },
    pointUp: { label: "Point up the sidebar (Enter goes there)", group: go, keys: "Shift+ArrowUp", run: () => a.point("y", -1) },
    pointDown: { label: "Point down the sidebar (Enter goes there)", group: go, keys: "Shift+ArrowDown", run: () => a.point("y", 1) },
    splitRight: { label: "Split right", group: pane, keys: K.right, run: () => a.split("right") },
    splitDown: { label: "Split down", group: pane, keys: K.down, run: () => a.split("down") },
    worktreePane: dev({ label: "New pane in a worktree…", group: pane, run: a.worktreePane }),
    renamePane: { label: "Rename pane", group: pane, run: a.renamePane },
    changes: dev({ label: "Changes", group: pane, keys: K.changes, run: a.changes }),
    files: dev({ label: "Files", group: pane, keys: K.files, run: a.files }),
    closePane: { label: "Close pane", group: pane, keys: K.close, run: a.closePane },
    prevPane: { label: "Focus the previous pane", group: pane, keys: "Shift+Alt+ArrowLeft", run: () => a.cyclePane(-1) },
    nextPane: { label: "Focus the next pane", group: pane, keys: "Shift+Alt+ArrowRight", run: () => a.cyclePane(1) },
    focusLeft: { label: "Focus pane left", group: pane, keys: "Ctrl+Shift+ArrowLeft", run: () => a.moveFocus(-1, 0) },
    focusRight: { label: "Focus pane right", group: pane, keys: "Ctrl+Shift+ArrowRight", run: () => a.moveFocus(1, 0) },
    focusUp: { label: "Focus pane up", group: pane, keys: "Ctrl+Shift+ArrowUp", run: () => a.moveFocus(0, -1) },
    focusDown: { label: "Focus pane down", group: pane, keys: "Ctrl+Shift+ArrowDown", run: () => a.moveFocus(0, 1) },
    moveLeft: { label: "Move pane left", group: pane, keys: "Ctrl+Shift+Alt+ArrowLeft", run: () => a.movePane(-1, 0) },
    moveRight: { label: "Move pane right", group: pane, keys: "Ctrl+Shift+Alt+ArrowRight", run: () => a.movePane(1, 0) },
    moveUp: { label: "Move pane up", group: pane, keys: "Ctrl+Shift+Alt+ArrowUp", run: () => a.movePane(0, -1) },
    moveDown: { label: "Move pane down", group: pane, keys: "Ctrl+Shift+Alt+ArrowDown", run: () => a.movePane(0, 1) },
    newTab: { label: "New tab", group: tab, keys: K.tab, run: () => a.split("tab") },
    renameTab: { label: "Rename tab", group: tab, run: a.renameTab },
    nextTab: { label: "Next tab", group: tab, keys: K.nextTab, run: () => a.cycleTab(1) },
    prevTab: { label: "Previous tab", group: tab, keys: K.prevTab, run: () => a.cycleTab(-1) },
    closeTab: { label: "Close tab", group: tab, run: a.closeTab },
    pointLeft: { label: "Point to the tab on the left (Enter goes there)", group: tab, keys: "Shift+ArrowLeft", run: () => a.point("x", -1) },
    pointRight: { label: "Point to the tab on the right (Enter goes there)", group: tab, keys: "Shift+ArrowRight", run: () => a.point("x", 1) },
    newWorkspace: { label: "New workspace…", group: ws, keys: K.workspace, run: a.newWorkspace },
    renameWorkspace: { label: "Rename workspace", group: ws, run: a.renameWorkspace },
    changeFolder: { label: "Change workspace folder", group: ws, run: a.changeFolder },
    notes: { label: "Workspace notepad", group: ws, run: a.notes },
    notesPane: { label: "Workspace notepad in a pane", group: ws, run: a.notesPane },
    nextWs: { label: "Next workspace", group: ws, keys: K.nextWs, run: () => a.cycleWorkspace(1) },
    prevWs: { label: "Previous workspace", group: ws, keys: K.prevWs, run: () => a.cycleWorkspace(-1) },
    closeWorkspace: { label: "Close workspace", group: ws, run: a.closeWorkspace },
    settings: { label: "Settings", group: app, keys: K.settings, run: () => a.settings() },
    accounts: { label: "Agent accounts", group: app, run: () => a.settings("accounts") },
    nextTheme: { label: "Next theme", group: app, keys: K.theme, run: a.nextTheme },
    sidebar: { label: "Collapse or expand the sidebar", group: app, keys: K.sidebar, run: a.toggleSidebar },
    captainList: { label: "Show or hide the Captain's chat list", group: app, keys: K.captainList, run: a.toggleCaptainList },
    nextArea: { label: "Focus the next area (sidebar, tabs, panes)", group: app, keys: K.nextArea, run: () => a.cycleArea(1) },
    prevArea: { label: "Focus the previous area", group: app, keys: K.prevArea, run: () => a.cycleArea(-1) },
    palette: { label: "Command palette", group: app, keys: K.palette, run: a.palette, hidden: true },
    ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`ws${i + 1}`, { label: `Workspace ${i + 1}`, keys: `Ctrl+Shift+${i + 1}`, run: () => a.gotoWorkspace(i), hidden: true }])),
  } satisfies Record<string, Command>;
}
