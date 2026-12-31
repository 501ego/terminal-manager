import { expect, test } from "vitest";
import { installedFonts } from "./installed-fonts";
import { DEFAULT_SETTINGS, parseSettings } from "./settings";

test("parseSettings falls back field by field", () => {
  expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
  expect(parseSettings("not json")).toEqual(DEFAULT_SETTINGS);
  expect(parseSettings('{"fontFamily":"Ubuntu Mono","theme":"nope","fontSize":999}')).toEqual({
    ...DEFAULT_SETTINGS,
    fontFamily: "Ubuntu Mono",
    fontSize: 24,
  });
});

test("installedFonts keeps the families that render unlike some fallback", () => {
  const widths: Record<string, number> = { monospace: 10, serif: 8, "sans-serif": 9 };
  const measure = (font: string): number => {
    // Hack is as wide as the monospace fallback, as when it is that fallback.
    if (font.includes("'Hack'")) return 10;
    return widths[font.replace(/^72px ('.*', )?/, "")];
  };
  expect(installedFonts(measure)).toEqual(["Hack"]);
});
