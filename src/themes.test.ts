import { expect, test } from "vitest";
import { contrast, isDark } from "./color";
import { SWATCHES, tabPaint } from "./tab-state";
import { THEMES, uiVariables } from "./themes";

test.each(THEMES.map((theme) => [theme.label, theme] as const))("%s has readable text in every part of the app", (_, { ui, terminal, scheme }) => {
  expect(terminal.background).toBe(ui.bg);
  expect(isDark(ui.bg)).toBe(scheme === "dark");
  for (const back of [ui.bg, ui.deep, ui.surface]) {
    expect(contrast(ui.text, back)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(ui.muted, back)).toBeGreaterThanOrEqual(3.8);
  }
  for (const color of [ui.accent, ui.danger, ui.warning, ui.success]) expect(contrast(color, ui.deep)).toBeGreaterThanOrEqual(3);
  expect(contrast(terminal.cursorAccent, terminal.cursor)).toBeGreaterThanOrEqual(4.5);
});

test("each color a tab can have is one of the theme, and another one stays as it is", () => {
  const names = Object.keys(uiVariables(THEMES[0].ui));
  for (const { hex } of SWATCHES) expect(names).toContain(/^var\((--[a-z-]+), #/.exec(tabPaint(hex))?.[1]);
  expect(tabPaint("#123456")).toBe("#123456");
});
