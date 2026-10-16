// Every theme: window colors (CSS variables) and the terminal's colors.
import type { ITheme } from "@xterm/xterm";
import { GBC } from "./gbc.ts";

export type Theme = {
  id: string;
  label: string;
  /** Button combo for Game Boy Color palettes, shown as a keycap. */
  combo?: string;
  swatch: string[];
  /** Window colors by role. Surfaces: bg, panel, raised (hovered and current rows), selected (the
   *  chosen item in a list). Text-like ones (muted, focus, danger, warning, success) are kept readable
   *  on every surface: see `readable` and themes.check.ts. */
  ui: {
    bg: string;
    panel: string;
    raised: string;
    selected: string;
    text: string;
    line: string;
    muted: string;
    focus: string;
    danger: string;
    warning: string;
    success: string;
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

/** `fg`, moved toward the theme's text color just enough to read on every one of `on`. */
function readable(fg: string, on: string[], text: string) {
  for (let t = 0; t <= 1; t += 0.05) {
    const c = mix(fg, text, t);
    if (on.every((b) => contrast(c, b) >= MIN_CONTRAST)) return c;
  }
  return text;
}

/** Status colors every theme starts from, before `readable` fits them to its background. */
const STATUS = { danger: "#fb2c36", warning: "#ffcd42", success: "#2e7d5b" };

type Base = Omit<Theme, "ui"> & { ui: Pick<Theme["ui"], "bg" | "panel" | "text" | "line" | "muted" | "focus"> };

export const SURFACES = ["bg", "panel", "raised", "selected"] as const;

function finish(t: Base): Theme {
  const { bg, panel, text, line, focus } = t.ui;
  const raised = mix(panel, line, 0.4);
  const selected = mix(panel, focus, 0.22);
  const fit = (c: string) => readable(c, [bg, panel, raised, selected], text);
  const ui = { ...t.ui, raised, selected, muted: fit(t.ui.muted), focus: fit(focus), danger: fit(STATUS.danger), warning: fit(STATUS.warning), success: fit(STATUS.success) };
  return { ...t, ui };
}

const BASE: Base[] = [
  {
    id: "dark",
    label: "dark · navy",
    swatch: ["#071324", "#0a1a30", "#736860", "#c7bbb2"],
    ui: { bg: "#071324", panel: "#0a1a30", text: "#c7bbb2", line: "#363331", muted: "#736860", focus: "#3d7bff" },
    term: { background: "#071324", foreground: "#c7bbb2", cursor: "#c7bbb2", selectionBackground: "#363331" },
  },
  {
    id: "light",
    label: "light · paper",
    swatch: ["#fdfdfd", "#f3f3f1", "#7a7570", "#1a1a1a"],
    ui: { bg: "#fdfdfd", panel: "#f3f3f1", text: "#1a1a1a", line: "#d6d4d1", muted: "#7a7570", focus: "#0847c4" },
    term: { ...LIGHT_ANSI, background: "#fdfdfd", foreground: "#1a1a1a", cursor: "#1a1a1a", selectionBackground: "#cfd8ea" },
  },
  ...GBC.map((p): Base => {
    const [c0, c1, c2, c3] = p.bg;
    // Accent: the first sprite palette's strong color when it differs from the background's, so
    // palettes like "red" (green/blue sprites) keep their character.
    const focus = p.obj0[2] !== c2 ? p.obj0[2] : c2;
    return {
      id: "gbc-" + p.name.replace(/ /g, "-"),
      label: "gbc · " + p.name,
      combo: p.combo,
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
      label: "gbc · " + p.name + " · dark",
      combo: p.combo,
      swatch: [bg, deep, mid, light],
      ui: { bg, panel: mix(dark, deep, 0.24), text: light, line: mix(bg, mid, 0.45), muted: mix(light, bg, 0.45), focus: accent },
      term: { background: bg, foreground: light, cursor: accent, selectionBackground: mix(bg, mid, 0.5) },
    };
  }),
];

export const THEMES: Theme[] = BASE.map(finish);

export const themeById = (id: string) => THEMES.find((t) => t.id === id) ?? THEMES[0];

/** Applies a theme's window colors (the terminals take `theme.term` separately). */
export function applyUi(t: Theme) {
  const s = document.documentElement.style;
  for (const [k, v] of Object.entries(t.ui)) s.setProperty("--" + k, v);
  document.documentElement.style.colorScheme = isLight(t.ui.bg) ? "light" : "dark";
}
