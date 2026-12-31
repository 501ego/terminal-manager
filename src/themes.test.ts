import { expect, test } from "vitest";
import { THEMES, themesFor } from "./themes";

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

test.each(THEMES.map((theme) => [theme.label, theme] as const))("%s has readable text in every part of the app", (_, { ui }) => {
  for (const back of [ui.bg, ui.deep, ui.surface]) {
    expect(contrast(ui.text, back)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(ui.muted, back)).toBeGreaterThanOrEqual(3.8);
  }
  for (const color of [ui.accent, ui.danger, ui.warning, ui.success]) expect(contrast(color, ui.deep)).toBeGreaterThanOrEqual(3);
});

test("each mode of the system only offers its own themes", () => {
  expect(themesFor("light").map((theme) => theme.scheme)).not.toContain("dark");
  expect(themesFor("dark").map((theme) => theme.scheme)).not.toContain("light");
  expect(themesFor(null)).toHaveLength(THEMES.length);
});
