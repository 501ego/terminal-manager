// @vitest-environment jsdom
import type { Terminal } from "@xterm/xterm";
import { expect, test } from "vitest";
import { contrast } from "./color";
import { dimColor, dimStyles, readWebglDim } from "./dim-text";
import { THEMES } from "./themes";

const LIGHT = THEMES.find(({ id }) => id === "one-half-light")!;

test.each(THEMES.map((theme) => [theme.label, theme] as const))("a dim text reads in %s, and is weaker than the text", (_, { terminal }) => {
  const dim = dimColor(terminal.foreground, terminal.background, 4.5);
  expect(contrast(dim, terminal.background)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(dim, terminal.background)).toBeLessThan(contrast(terminal.foreground, terminal.background));
  expect(contrast(dimColor(terminal.white, terminal.background, 4.5), terminal.background)).toBeGreaterThanOrEqual(4.5);
});

test("without a least contrast a dim text keeps half of its color, as xterm has it", () => {
  expect(dimColor("#000000", "#FFFFFF", 1)).toBe("#808080");
});

test("there is a style for the text and for each color of the palette", () => {
  const rules = dimStyles(LIGHT, 4.5).split("\n");
  expect(rules).toHaveLength(17);
  expect(rules[8]).toContain(`{color:${dimColor(LIGHT.terminal.white, LIGHT.terminal.background, 4.5)}}`);
});

test("the styles are for the texts on the background of the terminal, in a color of the theme", () => {
  const selectors = dimStyles(LIGHT, 4.5)
    .split("\n")
    .map((rule) => rule.slice(0, rule.indexOf("{")));
  const styled = (classes: string): number[] => {
    document.body.innerHTML = `<div class="xterm-rows"><span class="${classes}"></span></div>`;
    return selectors.flatMap((selector, at) => (document.querySelector(selector) === null ? [] : [at]));
  };
  expect(styled("xterm-dim")).toEqual([0]);
  expect(styled("xterm-dim xterm-fg-7")).toEqual([8]);
  expect(styled("xterm-dim xterm-fg-12")).toEqual([13]);
  // One of the palette of 256, an inverse text and one with a background.
  for (const other of ["xterm-dim xterm-fg-208", "xterm-dim xterm-bg-257 xterm-fg-257", "xterm-dim xterm-bg-1 xterm-fg-7", "xterm-fg-7"]) expect(styled(other)).toEqual([]);
});

test("WebGL gets the same colors, and those of no theme stay as xterm has them", () => {
  const cache = { getColor: (): { css: string; rgba: number } | null | undefined => undefined };
  readWebglDim({ _core: { _themeService: { colors: { halfContrastCache: cache } } } } as unknown as Terminal, () => ({ theme: LIGHT, least: 4.5 }));
  const getColor = cache.getColor as unknown as (back: number, color: number) => { css: string; rgba: number } | undefined;
  const { background, foreground, white } = LIGHT.terminal;
  expect(getColor(0, 0)?.css).toBe(dimColor(foreground, background, 4.5));
  expect(getColor(0, 0x1000007)?.css).toBe(dimColor(white, background, 4.5));
  expect(getColor(0x3000000, 0x3ffffff)).toEqual({ css: "#808080", rgba: 0x808080ff });
  expect(getColor(0, 0x2000000 + 200)).toBeUndefined();
  expect(getColor(0, 0x4000000)).toBeUndefined();
  // Another version of xterm may have no such cache.
  expect(() => readWebglDim({} as Terminal, () => ({ theme: LIGHT, least: 4.5 }))).not.toThrow();
});
