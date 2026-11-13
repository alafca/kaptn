// Every theme: window colors (CSS variables) and the terminal's colors.
import type { ITheme } from "@xterm/xterm";
import { GBC } from "./gbc.ts";

export type Theme = {
  id: string;
  label: string;
  swatch: string[];
  /** Window colors by role, set as CSS variables (camelCase → --kebab-case). The base roles come
   *  from the theme; the rest `finish` derives, so components never mix colors of their own.
   *  Text-like ones (muted, accent, danger, warning, success) are kept readable on every surface:
   *  see `readable` and themes.check.ts. */
  ui: {
    bg: string;
    panel: string;
    /** a raised surface: pane headers, cards on a panel */
    raised: string;
    text: string;
    line: string;
    muted: string;
    /** focus rings only */
    focus: string;
    /** the theme's colour: primary buttons, the selected row's bar, links */
    accent: string;
    /** text on an accent or danger fill */
    onAccent: string;
    onDanger: string;
    danger: string;
    warning: string;
    success: string;
    /** fields and the message box */
    surfaceSunken: string;
    /** menus, pop-ups, modals and toasts */
    surfaceOverlay: string;
    /** a hovered row or button */
    hover: string;
    border: string;
    /** a field's or an outlined button's edge: 3:1 against the background */
    borderStrong: string;
    textDisabled: string;
    accentSubtle: string;
    dangerSubtle: string;
    warningSubtle: string;
    successSubtle: string;
    /** An agent's state, one language everywhere (dots, pane edges, Home): working, needs you, done. */
    stateWorking: string;
    stateNeeds: string;
    stateDone: string;
    shadowPop: string;
    shadowModal: string;
    /** Code in the Captain's answers, from the terminal's own colours (`term`): keywords, strings,
     *  numbers, comments. */
    codeKeyword: string;
    codeString: string;
    codeNumber: string;
    codeComment: string;
  };
  term: ITheme;
};

// ANSI colors that stay readable on a light background.
const LIGHT_ANSI: ITheme = {
  black: "#1a1a1a", red: "#c4222b", green: "#2e7d32", yellow: "#9a6b00", blue: "#0847c4",
  magenta: "#8e3fa8", cyan: "#00838f", white: "#8a8a8a", brightBlack: "#5a5a5a", brightRed: "#d32f2f",
  brightGreen: "#388e3c", brightYellow: "#8a5d00", brightBlue: "#1565c0", brightMagenta: "#9c27b0",
  brightCyan: "#00796b", brightWhite: "#5a5a5a",
};

// xterm's own ANSI colours, for a theme that sets none.
const XTERM_ANSI = { green: "#0dbc79", yellow: "#e5e510", magenta: "#bc3fbc", brightBlack: "#666666" };

/** "dark brown" → "Dark brown". */
const title = (s: string) => s[0].toUpperCase() + s.slice(1);

/** Mixes two #rrggbb colors; t = share of `b`. */
function mix(a: string, b: string, t: number) {
  const p = (c: string, i: number) => parseInt(c.slice(1 + i * 2, 3 + i * 2), 16);
  return "#" + [0, 1, 2].map((i) => Math.round(p(a, i) * (1 - t) + p(b, i) * t).toString(16).padStart(2, "0")).join("");
}

/** Perceived brightness, 0–255. */
const lum = (c: string) => {
  const n = parseInt(c.slice(1), 16);
  return ((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114;
};
const isLight = (c: string) => lum(c) > 140;

/** WCAG contrast ratio of two #rrggbb colors. */
export function contrast(a: string, b: string) {
  const ch = (c: string, i: number) => {
    const v = parseInt(c.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const L = (c: string) => 0.2126 * ch(c, 0) + 0.7152 * ch(c, 1) + 0.0722 * ch(c, 2);
  const [hi, lo] = [L(a), L(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Text and small marks: WCAG AA for normal-size text. */
export const MIN_CONTRAST = 4.5;

/** Edges that must be seen (fields, outlined buttons): WCAG's 3:1 for non-text marks. */
export const MIN_EDGE_CONTRAST = 3;

/** `fg`, moved toward the theme's text color just enough to reach `min` on every one of `on`. */
function readable(fg: string, on: string[], text: string, min = MIN_CONTRAST) {
  for (let t = 0; t <= 1; t += 0.05) {
    const c = mix(fg, text, t);
    if (on.every((b) => contrast(c, b) >= min)) return c;
  }
  return text;
}

/** Whichever of `a` and `b` reads better on `fill`. */
const onFill = (fill: string, a: string, b: string) => (contrast(a, fill) >= contrast(b, fill) ? a : b);

/** Status colors every theme starts from, before `readable` fits them to its background. */
const STATUS = { danger: "#fb2c36", warning: "#ffcd42", success: "#2e7d5b" };

type Base = Omit<Theme, "ui"> & { ui: Pick<Theme["ui"], "bg" | "panel" | "text" | "line" | "muted" | "focus"> };

/** Every surface text sits on. */
export const SURFACES = ["bg", "panel", "raised", "hover", "surfaceOverlay", "accentSubtle"] as const;

const SHADOWS = {
  dark: { shadowPop: "0 8px 24px rgb(0 0 0 / 0.45)", shadowModal: "0 16px 48px rgb(0 0 0 / 0.55)" },
  light: { shadowPop: "0 4px 16px rgb(0 0 0 / 0.12)", shadowModal: "0 12px 40px rgb(0 0 0 / 0.2)" },
};

/** The code colours from the theme's terminal palette, readable on `on`. */
function code(t: Base, on: string, text: string) {
  const ansi = { ...XTERM_ANSI, ...t.term };
  const fit = (c: string) => readable(c, [on], text);
  return { codeKeyword: fit(ansi.magenta), codeString: fit(ansi.green), codeNumber: fit(ansi.yellow), codeComment: fit(ansi.brightBlack) };
}

function finish(t: Base): Theme {
  const { bg, panel, text, line } = t.ui;
  const surfaces = { bg, panel, raised: mix(panel, line, 0.4), hover: mix(panel, text, 0.06), surfaceOverlay: mix(panel, text, 0.04), accentSubtle: mix(bg, t.ui.focus, 0.14) };
  // Tints of the roles as given (before fitting): the stronger hue.
  const tint = (c: string) => mix(bg, c, 0.14);
  const dangerSubtle = tint(STATUS.danger);
  const fit = (c: string, more: string[] = []) => readable(c, [...Object.values(surfaces), ...more], text);
  const [muted, accent, warning, success] = [t.ui.muted, t.ui.focus, STATUS.warning, STATUS.success].map((c) => fit(c));
  // A danger menu item stays readable when hovered.
  const danger = fit(STATUS.danger, [dangerSubtle]);
  const ui = {
    ...t.ui,
    ...surfaces,
    ...SHADOWS[isLight(bg) ? "light" : "dark"],
    muted,
    focus: accent,
    accent,
    onAccent: onFill(accent, bg, text),
    danger,
    onDanger: onFill(danger, bg, text),
    warning,
    success,
    surfaceSunken: bg,
    border: line,
    borderStrong: readable(line, [bg, panel], text, MIN_EDGE_CONTRAST),
    textDisabled: mix(muted, bg, 0.4),
    dangerSubtle,
    warningSubtle: tint(STATUS.warning),
    successSubtle: tint(STATUS.success),
    // The status roles, already fitted to every surface: the calm accent while busy, amber when it
    // waits for you (it's asking, not failing), green when done.
    stateWorking: accent,
    stateNeeds: warning,
    stateDone: success,
    // Code sits on the sunken surface (the background): each colour fitted to it.
    ...code(t, bg, text),
  };
  return { ...t, ui };
}

const BASE: Base[] = [
  {
    id: "dark",
    label: "Navy (dark)",
    swatch: ["#071324", "#0a1a30", "#8a97b2", "#c7bbb2"],
    // line and muted on the navy's own hue, at the lightness the warm greys had
    ui: { bg: "#071324", panel: "#0a1a30", text: "#c7bbb2", line: "#2b3445", muted: "#8a97b2", focus: "#3d7bff" },
    term: { background: "#071324", foreground: "#c7bbb2", cursor: "#c7bbb2", selectionBackground: "#2b3445" },
  },
  {
    id: "light",
    label: "Paper (light)",
    swatch: ["#fdfdfd", "#f2f4f8", "#1d3461", "#141a24"],
    // Navy is the brand in light mode too: the accent, and lines and muted text on its hue.
    ui: { bg: "#fdfdfd", panel: "#f2f4f8", text: "#141a24", line: "#d2d9e5", muted: "#5b6880", focus: "#1d3461" },
    term: { ...LIGHT_ANSI, background: "#fdfdfd", foreground: "#1a1a1a", cursor: "#1a1a1a", selectionBackground: "#cfd8ea" },
  },
  {
    id: "dusk",
    label: "Dusk (dark)",
    swatch: ["#1c1e21", "#222529", "#7ea6d8", "#d6d0c4"],
    // Easy on the eyes: warm off-white on soft charcoal, not white on black (halation). Body text sits
    // at APCA Lc ~77, inside the 75–90 band for dark mode; every ANSI colour is muted and ≥ 5:1.
    ui: { bg: "#1c1e21", panel: "#222529", text: "#d6d0c4", line: "#363a40", muted: "#9c9d98", focus: "#7ea6d8" },
    term: {
      background: "#1c1e21", foreground: "#d6d0c4", cursor: "#d6d0c4", selectionBackground: "#34404f",
      black: "#2a2d31", red: "#e07a73", green: "#9cc28a", yellow: "#d9b86c", blue: "#7ea6d8",
      magenta: "#c49ad6", cyan: "#7fc0bc", white: "#c8c2b6", brightBlack: "#8f949b", brightRed: "#ec8f88",
      brightGreen: "#b0d29e", brightYellow: "#e6c887", brightBlue: "#96b8e2", brightMagenta: "#d3b0e2",
      brightCyan: "#98d0cc", brightWhite: "#e2ddd3",
    },
  },
  ...GBC.map((p): Base => {
    const [c0, c1, c2, c3] = p.bg;
    // Accent: the first sprite palette's strong color when it differs from the background's, so
    // palettes like "red" (green/blue sprites) keep their character.
    const focus = p.obj0[2] !== c2 ? p.obj0[2] : c2;
    return {
      id: "gbc-" + p.name.replace(/ /g, "-"),
      label: title(p.name) + " (light)",
      swatch: p.bg,
      ui: { bg: c0, panel: mix(c0, c1, 0.14), text: c3, line: mix(c0, c1, 0.6), muted: c2, focus },
      term: {
        ...(isLight(c0) ? LIGHT_ANSI : {}),
        background: c0,
        foreground: c3,
        cursor: c3,
        selectionBackground: mix(c0, c1, 0.5),
      },
    };
  }),
  // Dark twins: the same four shades, darkest (tinted by the next one) as background, lightest as text.
  ...GBC.map((p): Base => {
    const [dark, deep, mid, light] = [...p.bg].sort((a, b) => lum(a) - lum(b));
    const bg = mix(dark, deep, 0.14);
    const accent = lum(p.obj0[1]) > 60 && p.obj0[1] !== light ? p.obj0[1] : mid;
    return {
      id: "gbc-" + p.name.replace(/ /g, "-") + "-dark",
      label: title(p.name) + " (dark)",
      swatch: [bg, deep, mid, light],
      ui: { bg, panel: mix(dark, deep, 0.24), text: light, line: mix(bg, mid, 0.45), muted: mix(light, bg, 0.45), focus: accent },
      term: { background: bg, foreground: light, cursor: accent, selectionBackground: mix(bg, mid, 0.5) },
    };
  }),
];

/** The Game Boy Color's palettes are the dev edition's (outside Vite, as the checks run: all of them). */
const gbc = typeof __KAPTN_DEV__ === "undefined" || __KAPTN_DEV__;
export const THEMES: Theme[] = BASE.filter((t) => gbc || !t.id.startsWith("gbc-")).map(finish);

export const themeById = (id: string) => THEMES.find((t) => t.id === id) ?? THEMES[0];

/** Applies a theme's window colors (the terminals take `theme.term` separately). */
export function applyUi(t: Theme) {
  const s = document.documentElement.style;
  for (const [k, v] of Object.entries(t.ui)) s.setProperty("--" + k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), v);
  document.documentElement.style.colorScheme = isLight(t.ui.bg) ? "light" : "dark";
}
