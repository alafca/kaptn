// Every command kaptn has, in one table: the palette and the menus list it, the keyboard runs it,
// and the UI shows its keycap from the same entry. A new command is one row here.

/** Shortcuts, written as they're shown: "Ctrl+Shift+D". Matched on the physical key (e.code), so
 *  they work on every keyboard layout. */
export const K = {
  palette: "Ctrl+Shift+P",
  right: "Ctrl+Shift+D",
  down: "Ctrl+Shift+E",
  tab: "Ctrl+Shift+T",
  close: "Ctrl+Shift+W",
  workspace: "Ctrl+Shift+N",
  prevTab: "Ctrl+PageUp",
  nextTab: "Ctrl+PageDown",
  theme: "Ctrl+Shift+L",
  settings: "Ctrl+Shift+,",
  usage: "Ctrl+Shift+U",
  nextArea: "F6",
  prevArea: "Shift+F6",
  nextWs: "Ctrl+Alt+PageDown",
  prevWs: "Ctrl+Alt+PageUp",
} as const;

/** `hidden`: runs from the keyboard but isn't listed (e.g. the palette itself, workspace 1–9). */
export type Command = { label: string; keys?: string; run: () => void; hidden?: boolean };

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
  const mods = e.ctrlKey === parts.includes("Ctrl") && e.shiftKey === parts.includes("Shift") && e.altKey === parts.includes("Alt");
  return mods && e.code === codeOf(key);
}

/** What the keyboard can do, given the actions; the order is the palette's. */
type CommandActions = {
  palette: () => void;
  split: (where: "right" | "down" | "tab") => void;
  closePane: () => void;
  closeTab: () => void;
  newWorkspace: () => void;
  renameWorkspace: () => void;
  renameTab: () => void;
  renamePane: () => void;
  changeFolder: () => void;
  closeWorkspace: () => void;
  gotoWorkspace: (i: number) => void;
  /** Next (1) or previous (-1) workspace in the list. */
  cycleWorkspace: (d: number) => void;
  pickWorkspace: () => void;
  settings: (section?: "accounts") => void;
  usage: () => void;
  runs: () => void;
  factory: () => void;
  sessions: () => void;
  memory: () => void;
  /** The focused pane's changes, to review and comment on. */
  review: () => void;
  cycleTab: (d: number) => void;
  nextTheme: () => void;
  moveFocus: (dx: number, dy: number) => void;
  /** Swaps the focused pane with its neighbour that way. */
  movePane: (dx: number, dy: number) => void;
  /** Sidebar → tabs → panes, and round (F6, as in a browser). */
  cycleArea: (d: number) => void;
};

/** The commands by name, in the palette's order. Menus show the same entry (its label and keys),
 *  with a `run` of their own where they act on what was right-clicked. */
export function commands(a: CommandActions) {
  return {
    splitRight: { label: "Split right", keys: K.right, run: () => a.split("right") },
    splitDown: { label: "Split down", keys: K.down, run: () => a.split("down") },
    newTab: { label: "New tab", keys: K.tab, run: () => a.split("tab") },
    closePane: { label: "Close pane", keys: K.close, run: a.closePane },
    closeTab: { label: "Close tab", run: a.closeTab },
    newWorkspace: { label: "New workspace…", keys: K.workspace, run: a.newWorkspace },
    renameWorkspace: { label: "Rename workspace", run: a.renameWorkspace },
    changeFolder: { label: "Change workspace folder…", run: a.changeFolder },
    renameTab: { label: "Rename tab", run: a.renameTab },
    renamePane: { label: "Rename pane", run: a.renamePane },
    closeWorkspace: { label: "Close workspace", run: a.closeWorkspace },
    settings: { label: "Settings…", keys: K.settings, run: () => a.settings() },
    usage: { label: "Usage…", keys: K.usage, run: a.usage },
    runs: { label: "Flow runs…", run: a.runs },
    factory: { label: "Flow factory", run: a.factory },
    sessions: { label: "Resume a conversation…", run: a.sessions },
    memory: { label: "Memory…", run: a.memory },
    review: { label: "Review changes…", run: a.review },
    accounts: { label: "Agent accounts…", run: () => a.settings("accounts") },
    nextTab: { label: "Next tab", keys: K.nextTab, run: () => a.cycleTab(1) },
    prevTab: { label: "Previous tab", keys: K.prevTab, run: () => a.cycleTab(-1) },
    nextWs: { label: "Next workspace", keys: K.nextWs, run: () => a.cycleWorkspace(1) },
    prevWs: { label: "Previous workspace", keys: K.prevWs, run: () => a.cycleWorkspace(-1) },
    pickWorkspace: { label: "Go to workspace…", run: a.pickWorkspace },
    nextTheme: { label: "Next theme", keys: K.theme, run: a.nextTheme },
    focusLeft: { label: "Focus pane left", keys: "Ctrl+Shift+ArrowLeft", run: () => a.moveFocus(-1, 0) },
    focusRight: { label: "Focus pane right", keys: "Ctrl+Shift+ArrowRight", run: () => a.moveFocus(1, 0) },
    focusUp: { label: "Focus pane up", keys: "Ctrl+Shift+ArrowUp", run: () => a.moveFocus(0, -1) },
    focusDown: { label: "Focus pane down", keys: "Ctrl+Shift+ArrowDown", run: () => a.moveFocus(0, 1) },
    moveLeft: { label: "Move pane left", keys: "Ctrl+Shift+Alt+ArrowLeft", run: () => a.movePane(-1, 0) },
    moveRight: { label: "Move pane right", keys: "Ctrl+Shift+Alt+ArrowRight", run: () => a.movePane(1, 0) },
    moveUp: { label: "Move pane up", keys: "Ctrl+Shift+Alt+ArrowUp", run: () => a.movePane(0, -1) },
    moveDown: { label: "Move pane down", keys: "Ctrl+Shift+Alt+ArrowDown", run: () => a.movePane(0, 1) },
    nextArea: { label: "Focus the next area (sidebar, tabs, panes)", keys: K.nextArea, run: () => a.cycleArea(1) },
    prevArea: { label: "Focus the previous area", keys: K.prevArea, run: () => a.cycleArea(-1) },
    palette: { label: "Command palette", keys: K.palette, run: a.palette, hidden: true },
    ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`ws${i + 1}`, { label: `Workspace ${i + 1}`, keys: `Ctrl+Shift+${i + 1}`, run: () => a.gotoWorkspace(i), hidden: true }])),
  } satisfies Record<string, Command>;
}
