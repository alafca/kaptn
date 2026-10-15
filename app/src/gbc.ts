// The 12 palettes a Game Boy Color lets you pick at boot (hold a direction, optionally A or B).
// Computed from the CGB boot ROM's own tables (ISSOtm/gb-bootroms disassembly: Palettes,
// PaletteOffsets, JoypadCombosTripletIDsAndFlags), 5-bit color expanded to 8-bit as (v << 3) | (v >> 2).
// Each palette: 4 shades, lightest to darkest (reverse: darkest first); bg = background, obj0/obj1 = sprites.
export type GbcPalette = { name: string; combo: string; bg: string[]; obj0: string[]; obj1: string[] };

export const GBC: GbcPalette[] = [
  { name: "brown", combo: "↑", bg: ["#ffffff", "#ffad63", "#843100", "#000000"], obj0: ["#ffffff", "#ffad63", "#843100", "#000000"], obj1: ["#ffffff", "#ffad63", "#843100", "#000000"] },
  { name: "red", combo: "↑+A", bg: ["#ffffff", "#ff8484", "#943939", "#000000"], obj0: ["#ffffff", "#7bff31", "#008400", "#000000"], obj1: ["#ffffff", "#63a5ff", "#0000ff", "#000000"] },
  { name: "dark brown", combo: "↑+B", bg: ["#ffe7c6", "#ce9c84", "#846b29", "#5a3108"], obj0: ["#ffffff", "#ffad63", "#843100", "#000000"], obj1: ["#ffffff", "#ffad63", "#843100", "#000000"] },
  { name: "blue", combo: "←", bg: ["#ffffff", "#63a5ff", "#0000ff", "#000000"], obj0: ["#ffffff", "#ff8484", "#943939", "#000000"], obj1: ["#ffffff", "#7bff31", "#008400", "#000000"] },
  { name: "dark blue", combo: "←+A", bg: ["#ffffff", "#8c8cde", "#52528c", "#000000"], obj0: ["#ffffff", "#ff8484", "#943939", "#000000"], obj1: ["#ffffff", "#ffad63", "#843100", "#000000"] },
  { name: "gray", combo: "←+B", bg: ["#ffffff", "#a5a5a5", "#525252", "#000000"], obj0: ["#ffffff", "#a5a5a5", "#525252", "#000000"], obj1: ["#ffffff", "#a5a5a5", "#525252", "#000000"] },
  { name: "pastel mix", combo: "↓", bg: ["#ffffa5", "#ff9494", "#9494ff", "#000000"], obj0: ["#ffffa5", "#ff9494", "#9494ff", "#000000"], obj1: ["#ffffa5", "#ff9494", "#9494ff", "#000000"] },
  { name: "orange", combo: "↓+A", bg: ["#ffffff", "#ffff00", "#ff0000", "#000000"], obj0: ["#ffffff", "#ffff00", "#ff0000", "#000000"], obj1: ["#ffffff", "#ffff00", "#ff0000", "#000000"] },
  { name: "yellow", combo: "↓+B", bg: ["#ffffff", "#ffff00", "#7b4a00", "#000000"], obj0: ["#ffffff", "#63a5ff", "#0000ff", "#000000"], obj1: ["#ffffff", "#7bff31", "#008400", "#000000"] },
  { name: "green", combo: "→", bg: ["#ffffff", "#52ff00", "#ff4200", "#000000"], obj0: ["#ffffff", "#52ff00", "#ff4200", "#000000"], obj1: ["#ffffff", "#52ff00", "#ff4200", "#000000"] },
  { name: "dark green", combo: "→+A", bg: ["#ffffff", "#7bff31", "#0063c6", "#000000"], obj0: ["#ffffff", "#ff8484", "#943939", "#000000"], obj1: ["#ffffff", "#ff8484", "#943939", "#000000"] },
  { name: "reverse", combo: "→+B", bg: ["#000000", "#008484", "#ffde00", "#ffffff"], obj0: ["#000000", "#008484", "#ffde00", "#ffffff"], obj1: ["#000000", "#008484", "#ffde00", "#ffffff"] },
];
