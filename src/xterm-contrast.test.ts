// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import webglCode from "@xterm/addon-webgl/lib/addon-webgl.mjs?raw";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { correctContrast } from "../xterm-contrast.ts";
import { contrast } from "./color";
import { THEMES } from "./themes";

const LEAST = 4.5;
const DARK = THEMES.find(({ id }) => id === "jellybeans")!.terminal;
const LIGHT = THEMES.find(({ id }) => id === "github-light")!.terminal;

// What jsdom lacks and xterm measures its letters with.
beforeAll(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(320);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(20);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => document.body.replaceChildren());

/** The color that xterm gives to the piece of `line` with `word`, drawn as text. */
async function colorOf(line: string, word: string, theme: typeof DARK, selected = false): Promise<string> {
  const term = new Terminal({ theme, minimumContrastRatio: LEAST, allowProposedApi: true });
  const host = document.body.appendChild(document.createElement("div"));
  term.open(host);
  await new Promise<void>((done) => term.write(line, done));
  if (selected) term.selectAll();
  const piece = await vi.waitUntil(() => [...host.querySelectorAll<HTMLElement>(".xterm-rows span")].find((span) => span.textContent?.includes(word) && (!selected || span.style.backgroundColor !== "")));
  const channels = getComputedStyle(piece).color.match(/\d+/g)!.map(Number);
  term.dispose();
  return `#${channels.slice(0, 3).map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

test.each([
  ["after the border of a table", "97;100", "│ word", DARK, DARK.brightBlack],
  ["after a block", "97;100", "█ word", DARK, DARK.brightBlack],
  ["dim", "2", "word", DARK, DARK.background],
  ["dim on a light theme", "2", "word", LIGHT, LIGHT.background],
  ["dim on a color of the palette", "2;97;100", "word", DARK, DARK.brightBlack],
  ["dim on a color of its own", "2;48;2;55;55;55", "word", DARK, "#373737"],
  ["dim in a color of its own", "2;38;2;90;90;90", "word", DARK, DARK.background],
  ["dim and inverted", "2;7", "word", DARK, DARK.foreground],
  ["inverted", "7", "word", DARK, DARK.foreground],
] as const)("a text reads: %s", async (_, style, text, theme, back) => {
  expect(contrast(await colorOf(`\x1b[${style}m${text}`, "word", theme), back)).toBeGreaterThanOrEqual(LEAST - 0.05);
});

test("a dim text that is selected reads on the color of the selection", async () => {
  expect(contrast(await colorOf("\x1b[2mword", "word", DARK, true), DARK.selectionBackground)).toBeGreaterThanOrEqual(LEAST - 0.05);
});

test("a dim text stays weaker than the text", async () => {
  expect(contrast(await colorOf("\x1b[2mword", "word", DARK), DARK.background)).toBeLessThan(contrast(DARK.foreground, DARK.background));
});

test("the code drawn with WebGL is corrected too, and other modules are left alone", () => {
  expect(correctContrast(webglCode, "@xterm/addon-webgl/lib/addon-webgl.mjs")).toContain("$dim=");
  expect(correctContrast("", "src/app.tsx")).toBeNull();
});

test("another xterm stops the build", () => {
  expect(() => correctContrast("", "@xterm/xterm/lib/xterm.mjs")).toThrow("the code of xterm changed");
});
