import type { Terminal } from "@xterm/xterm";
import { contrast, mix, readable } from "./color";
import type { Theme } from "./themes";

/** How much of its color a dim text keeps: what xterm gives it, and more while it does not read. */
const STRENGTHS = [0.5, 0.6, 0.7, 0.8, 0.9];

/** The colors of the palette, in the order of their numbers. */
const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;

/** `color` as a dim text on `back`, with the contrast `least`; xterm on its own only asks it for the half. */
export function dimColor(color: string, back: string, least: number): string {
  const dimmed = STRENGTHS.map((strength) => mix(color, back, strength));
  return dimmed.find((shown) => contrast(shown, back) >= least) ?? readable(color, back, least);
}

/**
 * The styles of the dim texts of every terminal made of text. They count more than the styles of xterm for them, so they
 * leave out a text on a background of its own, as an inverse one, and the colors that are of no theme. A color that does
 * not read even when it is not dim gets its contrast from xterm itself (see `vite.config.ts`).
 */
export function dimStyles({ terminal }: Theme, least: number): string {
  const rule = (selector: string, color: string): string =>
    `.xterm-rows .xterm-dim.xterm-dim.xterm-dim${selector}:not([class*="xterm-bg-"]){color:${dimColor(color, terminal.background, least)}}`;
  return [rule(':not([class*="xterm-fg-"])', terminal.foreground), ...ANSI.map((name, at) => rule(`.xterm-fg-${at}`, terminal[name]))].join("\n");
}

// How xterm packs a color and its flags in a number.
const INVERSE = 0x4000000;
const MODE = 0x3000000;
const RGB_MODE = 0x3000000;

/** The color in `packed`: `own` when it has none, and null for one of the palette of 256 that is of no theme. */
function unpacked(packed: number, own: string, terminal: Theme["terminal"]): string | null {
  const mode = packed & MODE;
  if (mode === 0) return own;
  if (mode === RGB_MODE) return `#${(packed & 0xffffff).toString(16).padStart(6, "0")}`;
  const name = ANSI[packed & 0xff];
  return name === undefined ? null : terminal[name];
}

interface ContrastCache {
  getColor: (back: number, color: number) => { css: string; rgba: number } | null | undefined;
}

/** Gives `dimColor` to the dim texts of a terminal drawn with WebGL, which asks for them where xterm keeps the ones it has corrected. */
export function readWebglDim(term: Terminal, current: () => { theme: Theme; least: number }): void {
  const cache = (term as unknown as { _core?: { _themeService?: { colors?: { halfContrastCache?: ContrastCache } } } })._core?._themeService?.colors?.halfContrastCache;
  if (cache === undefined) return;
  const getColor = cache.getColor.bind(cache);
  cache.getColor = (packedBack, packedColor) => {
    const { theme, least } = current();
    const back = unpacked(packedBack, theme.terminal.background, theme.terminal);
    const color = unpacked(packedColor, theme.terminal.foreground, theme.terminal);
    if (back === null || color === null || (packedColor & INVERSE) !== 0) return getColor(packedBack, packedColor);
    const css = dimColor(color, back, least);
    return { css, rgba: Number.parseInt(`${css.slice(1)}FF`, 16) };
  };
}
