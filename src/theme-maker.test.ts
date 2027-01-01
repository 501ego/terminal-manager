import { expect, test } from "vitest";
import { contrast, fromHsv, mix, parseHex, readable, toHex, toHsv, toLch } from "./color";
import { mainColors, withPicture } from "./picture-colors";
import { COLOR_GROUPS, chosenIn, choicesFrom, hardToRead, highlightOf, intensityOf, pictureHighlights, sameTheme, withBackground, withContrast, withHighlight, withIntensity, type Choice, type Part } from "./theme-maker";
import { THEMES, type Theme } from "./themes";

const FIELDS = COLOR_GROUPS.flatMap(({ fields }) => fields);
const each = THEMES.map((theme) => [theme.label, theme] as const);
const labels = (theme: Theme): string[] => hardToRead(theme).map(({ label }) => label);
const named = (choices: readonly Choice[], label: string): Choice => choices.find((choice) => choice.label === label)!;

/** What shows as chosen in `theme`, made from `base`. */
function marks(theme: Theme, base: Theme) {
  const { highlights, palettes, backgrounds } = choicesFrom(base);
  return [highlights, palettes, backgrounds].map((choices) => chosenIn(theme, choices)?.label);
}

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

test("a color is a point on the square of its hue, and back", () => {
  for (const color of ["#000000", "#FFFFFF", "#FF0000", "#61AFEF", "#0B0B0C", "#C559C4", "#98C379"]) expect(fromHsv(toHsv(color))).toBe(color);
  expect(toHsv("#00FF00")).toEqual([120, 1, 1]);
  expect(toHsv("#808080").slice(0, 2)).toEqual([0, 0]);
  expect(mix("#FFFFFF", "#000000", 0.5)).toBe("#808080");
});

test("a color is only changed when it does not read, and then it does", () => {
  expect(readable("#FFFFFF", "#000000", 4.5)).toBe("#FFFFFF");
  for (const [color, back] of [["#222244", "#000000"], ["#FFFF88", "#FFFFFF"], ["#777777", "#808080"]]) expect(contrast(readable(color, back, 4.5), back)).toBeGreaterThanOrEqual(4.5);
});

test.each(each)("%s starts as the original, and every choice reads and shows as the one chosen", (_, theme) => {
  const choices = choicesFrom(theme);
  expect(marks(theme, theme)[1]).toBe("Original");
  expect(marks(theme, theme)).not.toContain(undefined);
  for (const palette of choices.palettes) {
    const made = palette.apply(theme);
    expect(marks(made, theme)[1]).toBe(palette.label);
    if (palette.label !== "Original") expect(labels(made).filter((label) => !labels(theme).includes(label))).toEqual([]);
    expect(choices.palettes[0].apply(made)).toEqual(theme);
  }
  for (const highlight of choices.highlights) expect(marks(withHighlight(theme, highlight, choices), theme)[0]).toBe(highlight.label);
});

test.each(each)("a background for %s keeps the palette and the highlight chosen, and leaves it readable", (_, theme) => {
  const choices = choicesFrom(theme);
  const backgrounds = choices.backgrounds.filter(({ label }) => label !== "Original");
  for (const palette of choices.palettes) {
    for (const highlight of choices.highlights.filter((_, at) => at % 4 === 0)) {
      const start = withHighlight(palette.apply(theme), highlight, choices);
      let made = start;
      // From each one to the next, so from dark to light and back.
      for (const background of [...backgrounds, ...[...backgrounds].reverse()]) {
        made = withBackground(made, background, choices);
        expect(marks(made, theme)).toEqual([highlight.label, palette.label, background.label]);
        // What is as in the theme it comes from may be hard to read there too.
        expect(labels(made).filter((label) => !labels(theme).includes(label))).toEqual([]);
        expect(contrast(made.terminal.cursor, made.ui.bg)).toBeGreaterThan(3);
      }
      if (choices.backgrounds[0].label === "Original") expect(withBackground(made, choices.backgrounds[0], choices)).toEqual(start);
    }
  }
  expect(labels(withContrast(theme))).toEqual([]);
});

test("a saved theme opens with the choices it was saved with, each one once", () => {
  const choices = choicesFrom(THEMES[0]);
  const saved = withBackground(withHighlight(named(choices.palettes, "Pastel").apply(THEMES[0]), choices.highlights[3], choices), named(choices.backgrounds, "Dark"), choices);
  expect(marks(saved, saved)).toEqual([choices.highlights[3].label, "Pastel", "Dark"]);
  const again = choicesFrom(saved);
  for (const group of [again.highlights, again.palettes, again.backgrounds]) expect(group.map(({ label }) => label)).not.toContain("Original");
  // A color changed by hand is none of the palettes, so that of the theme is there to go back to.
  const changed = FIELDS.find(({ label }) => label === "Red")!.write(saved, "#FF0000");
  expect(marks(changed, changed)[1]).toBe("Original");
  expect(marks(changed, saved)[1]).toBeUndefined();
});

test("a new highlight tints the background again, but not one of the theme", () => {
  const choices = choicesFrom(THEMES[0]);
  const theme = withBackground(THEMES[0], named(choices.backgrounds, "Medium"), choices);
  const made = withHighlight(theme, highlightOf("#FF8800"), choices);
  expect(marks(made, THEMES[0])).toEqual([undefined, "Original", "Medium"]);
  expect(made.ui.accent).toBe("#FF8800");
  expect(made.ui.bg).not.toBe(theme.ui.bg);
  expect(withHighlight(THEMES[0], highlightOf("#FF8800"), choices).ui.bg).toBe(THEMES[0].ui.bg);
});

const PARTS: readonly Part[] = ["background", "text", "highlight", "palette"];

test.each(each)("the intensity of each part of %s goes where the bar does, and changes nothing else", (_, theme) => {
  for (const part of PARTS) {
    const now = intensityOf(theme, part);
    const others = FIELDS.filter((field) => field.part !== part);
    for (const target of [0.1, 0.4, 0.9]) {
      const made = withIntensity(theme, part, target);
      // A weak color is rounded a lot, and a black or a white background has no color to give.
      if (part !== "background") expect(Math.abs(intensityOf(made, part) - target)).toBeLessThan(0.1);
      for (const { read, id } of others) if (id !== "terminal.selectionForeground") expect(read(made)).toBe(read(theme));
    }
    expect(Math.abs(intensityOf(withIntensity(theme, part, now), part) - now)).toBeLessThan(0.02);
  }
  const text = (target: number): number => contrast(withIntensity(theme, "text", target).terminal.foreground, theme.ui.bg);
  expect(text(0.9)).toBeGreaterThan(text(0.6));
});

test("a part taken to no intensity and back has its own hues again", () => {
  const theme = THEMES[0];
  const hue = (color: string): number => toLch(color)[2];
  const grey = withIntensity(withIntensity(theme, "palette", 0), "highlight", 0);
  expect(Math.max(...[grey.ui.danger, grey.ui.success, grey.ui.accent].map((color) => toLch(color)[1]))).toBeLessThan(0.02);
  for (const part of ["palette", "highlight"] as const) expect(intensityOf(grey, part)).toBeLessThan(0.005);
  const back = withIntensity(withIntensity(grey, "palette", 0.8), "highlight", 0.8);
  for (const key of ["danger", "success", "warning", "accent"] as const) expect(Math.abs(hue(back.ui[key]) - hue(theme.ui[key]))).toBeLessThan(20);
});

test("a text goes away from what it is read on, also where the panels are not as the terminal", () => {
  const field = FIELDS.find(({ id }) => id === "ui.deep")!;
  const text = FIELDS.find(({ id }) => id === "ui.text")!;
  for (const [id, panel] of [["one-half-dark", "#F0F0F0"], ["github-light", "#1B1F24"]] as const) {
    const mixed = withContrast(field.write(THEMES.find((theme) => theme.id === id)!, panel));
    for (const target of [0.6, 0.9]) expect(contrast(text.read(withIntensity(mixed, "text", target)), panel)).toBeGreaterThan(3);
  }
});

test.each(each)("every text of %s reads", (_, theme) => {
  expect(labels(theme)).toEqual([]);
});

test("themes are the same by their name and colors", () => {
  expect(sameTheme(THEMES[0], { ...THEMES[0], ui: { ...THEMES[0].ui } })).toBe(true);
  expect(sameTheme(THEMES[0], { ...THEMES[0], label: "Other" })).toBe(false);
  for (const field of FIELDS) expect(sameTheme(THEMES[0], field.write(THEMES[0], "#123456"))).toBe(false);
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
  for (const theme of THEMES) {
    const choices = choicesFrom(theme, pictureHighlights(found.colors));
    const made = withPicture(theme, found, choices);
    expect(labels(made).filter((label) => !labels(theme).includes(label))).toEqual([]);
    expect(chosenIn(made, choices.highlights)).toBe(choices.highlights[0]);
  }
});
