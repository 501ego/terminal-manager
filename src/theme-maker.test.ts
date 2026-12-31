import { expect, test } from "vitest";
import { contrast, isDark, parseHex, readable, toHex, toLch } from "./color";
import { mainColors, withPicture } from "./picture-colors";
import { BACKGROUNDS, COLOR_GROUPS, PALETTES, TEXT_CONTRAST, backgroundOf, fieldContrast, hasColors, highlights, paletteColors, withBackground, withBackgroundOf, withContrast, withHighlight, withPalette, withPaletteOf } from "./theme-maker";
import { THEMES, type Theme } from "./themes";

const FIELDS = COLOR_GROUPS.flatMap(({ fields }) => fields);
const each = THEMES.map((theme) => [theme.label, theme] as const);
const hardToRead = (theme: Theme): string[] => FIELDS.filter((field) => (fieldContrast(theme, field) ?? 21) < TEXT_CONTRAST).map(({ label }) => label);

test("a color survives the trip to OKLCH, and one no screen shows keeps its lightness and hue", () => {
  for (const color of ["#000000", "#FFFFFF", "#FF0000", "#61AFEF", "#0B0B0C"]) expect(toHex(toLch(color))).toBe(color);
  const [lightness, chroma, hue] = toLch(toHex([0.7, 0.4, 145]));
  expect(lightness).toBeCloseTo(0.7, 1);
  expect(chroma).toBeLessThan(0.3);
  expect(Math.abs(hue - 145)).toBeLessThan(3);
});

test("a color code may be short, or come without its #", () => {
  expect(parseHex(" #abc ")).toBe("#AABBCC");
  expect(parseHex("61afef")).toBe("#61AFEF");
  for (const text of ["", "#12", "#12345", "red", "#GGGGGG"]) expect(parseHex(text)).toBeNull();
});

test("a color is only changed when it does not read, and then it does", () => {
  expect(readable("#FFFFFF", "#000000", 4.5)).toBe("#FFFFFF");
  for (const [color, back] of [["#222244", "#000000"], ["#FFFF88", "#FFFFFF"], ["#777777", "#808080"]]) expect(contrast(readable(color, back, 4.5), back)).toBeGreaterThanOrEqual(4.5);
});

test.each(each)("every palette and highlight reads on %s, and shows as the one chosen", (_, theme) => {
  for (const palette of PALETTES) {
    const made = withPalette(theme, palette);
    expect(hasColors(made, paletteColors(theme, palette))).toBe(true);
    for (const color of Object.values(paletteColors(theme, palette))) expect(contrast(color, theme.terminal.background)).toBeGreaterThanOrEqual(TEXT_CONTRAST);
    expect(withPaletteOf(made, theme)).toEqual(theme);
  }
  for (const color of highlights(theme)) expect(contrast(withHighlight(theme, color).ui.accent, theme.ui.deep)).toBeGreaterThanOrEqual(TEXT_CONTRAST);
});

test.each(each)("every background leaves %s readable, also from dark to light", (_, theme) => {
  for (const background of BACKGROUNDS) {
    const made = withBackground(theme, background);
    expect(hardToRead(made)).toEqual([]);
    expect(isDark(made.ui.bg)).toBe(background.lightness < 0.5);
    expect(made.terminal.background).toBe(made.ui.bg);
    expect(new Set([made.ui.bg, made.ui.surface, made.ui.border]).size).toBeGreaterThan(1);
    const back = withBackgroundOf(made, theme);
    expect([back.ui.bg, back.ui.border, back.terminal.background]).toEqual([theme.ui.bg, theme.ui.border, theme.ui.bg]);
  }
  expect(hardToRead(withContrast(theme))).toEqual([]);
});

test("a new highlight tints the background again, but not one of the theme", () => {
  const theme = withBackground(THEMES[0], BACKGROUNDS[2]);
  const made = withHighlight(theme, "#FF8800");
  expect(backgroundOf(made)).toBe(BACKGROUNDS[2]);
  expect(made.ui.bg).not.toBe(theme.ui.bg);
  expect(withHighlight(THEMES[0], "#FF8800").ui.bg).toBe(THEMES[0].ui.bg);
});

test("each color can be changed, and changes nothing else", () => {
  for (const field of FIELDS) {
    const made = field.write(THEMES[0], "#123456");
    expect(field.read(made)).toBe("#123456");
    const others = FIELDS.filter((other) => other !== field && other.read(made) !== other.read(THEMES[0]));
    // The selected text is that of the terminal until it has a color of its own.
    expect(others.map(({ label }) => label)).toEqual(field === FIELDS.find(({ read }) => read(made) === made.terminal.foreground) ? ["Selected text"] : []);
  }
});

test("a picture gives its striking colors, and a theme that reads", () => {
  const pixels = [...Array<number[]>(90).fill([20, 40, 90, 255]), ...Array<number[]>(9).fill([250, 120, 20, 255]), [0, 255, 0, 0]].flat();
  const found = mainColors(new Uint8ClampedArray(pixels));
  expect(found.colors).toEqual(expect.arrayContaining(["#14285A", "#FA7814"]));
  expect(found.colors).toHaveLength(2);
  for (const theme of THEMES) expect(hardToRead(withPicture(theme, found))).toEqual([]);
});
