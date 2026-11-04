// The 12 palettes a Game Boy Color lets you pick at boot (hold a direction, optionally A or B).
// Computed from the CGB boot ROM's own tables (ISSOtm/gb-bootroms disassembly: Palettes,
// PaletteOffsets, JoypadCombosTripletIDsAndFlags), 5-bit color expanded to 8-bit as (v << 3) | (v >> 2).
// Each palette: 4 shades, lightest to darkest (reverse: darkest first); bg = background, obj0 = sprites.
export type GbcPalette = { name: string; bg: string[]; obj0: string[] };

export const GBC: GbcPalette[] = [
  { name: "brown", bg: ["#ffffff", "#ffad63", "#843100", "#000000"], obj0: ["#ffffff", "#ffad63", "#843100", "#000000"] },
  { name: "red", bg: ["#ffffff", "#ff8484", "#943939", "#000000"], obj0: ["#ffffff", "#7bff31", "#008400", "#000000"] },
  { name: "dark brown", bg: ["#ffe7c6", "#ce9c84", "#846b29", "#5a3108"], obj0: ["#ffffff", "#ffad63", "#843100", "#000000"] },
  { name: "blue", bg: ["#ffffff", "#63a5ff", "#0000ff", "#000000"], obj0: ["#ffffff", "#ff8484", "#943939", "#000000"] },
  { name: "dark blue", bg: ["#ffffff", "#8c8cde", "#52528c", "#000000"], obj0: ["#ffffff", "#ff8484", "#943939", "#000000"] },
  { name: "gray", bg: ["#ffffff", "#a5a5a5", "#525252", "#000000"], obj0: ["#ffffff", "#a5a5a5", "#525252", "#000000"] },
  { name: "pastel mix", bg: ["#ffffa5", "#ff9494", "#9494ff", "#000000"], obj0: ["#ffffa5", "#ff9494", "#9494ff", "#000000"] },
  { name: "orange", bg: ["#ffffff", "#ffff00", "#ff0000", "#000000"], obj0: ["#ffffff", "#ffff00", "#ff0000", "#000000"] },
  { name: "yellow", bg: ["#ffffff", "#ffff00", "#7b4a00", "#000000"], obj0: ["#ffffff", "#63a5ff", "#0000ff", "#000000"] },
  { name: "green", bg: ["#ffffff", "#52ff00", "#ff4200", "#000000"], obj0: ["#ffffff", "#52ff00", "#ff4200", "#000000"] },
  { name: "dark green", bg: ["#ffffff", "#7bff31", "#0063c6", "#000000"], obj0: ["#ffffff", "#ff8484", "#943939", "#000000"] },
  { name: "reverse", bg: ["#000000", "#008484", "#ffde00", "#ffffff"], obj0: ["#000000", "#008484", "#ffde00", "#ffffff"] },
];
