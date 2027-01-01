import { expect, test } from "vitest";
import { newTheme, parseCustomThemes, themeOf, withSavedTheme, withoutTheme } from "./custom-themes";
import { DEFAULT_SETTINGS, parseSettings } from "./settings";
import { THEMES, type Theme } from "./themes";

const byId = (id: string): Theme => THEMES.find((theme) => theme.id === id) ?? THEMES[0];
const mine = (from: string, id: number): Theme => ({ ...byId(from), id: `custom-${id}`, label: `Mine ${id}` });

test("a saved theme comes back whole and in use", () => {
  const saved = withSavedTheme(DEFAULT_SETTINGS, mine("apprentice", 1));
  const loaded = parseSettings(JSON.stringify(saved));
  expect(loaded).toEqual(saved);
  expect(themeOf(loaded)).toEqual(mine("apprentice", 1));
});

test("damaged and repeated themes are left out, and their use falls back to the default one", () => {
  const good = mine("nord", 1);
  const damaged = [null, {}, { ...good, id: "nord" }, { ...good, id: "custom-2", label: " " }, { ...good, id: "custom-3", ui: { ...good.ui, bg: "url(x)" } }, { ...good, id: "custom-4", terminal: {} }];
  expect(parseCustomThemes([...damaged, good, good])).toEqual([good]);
  expect(parseCustomThemes("nothing")).toEqual([]);
  expect(parseSettings(JSON.stringify({ theme: "custom-3", customThemes: damaged })).theme).toBe(DEFAULT_SETTINGS.theme);
});

test("the scheme of a theme is that of its background, whatever the file says", () => {
  expect(parseCustomThemes([{ ...mine("one-half-light", 1), scheme: "dark" }])[0].scheme).toBe("light");
});

test("while the theme follows the system, each one goes to its own mode", () => {
  const following = { ...DEFAULT_SETTINGS, followSystem: true };
  const light = withSavedTheme(following, mine("github-light", 1));
  expect([light.theme, light.lightTheme]).toEqual([DEFAULT_SETTINGS.theme, "custom-1"]);
  // It turns dark, so the light mode needs another.
  const dark = withSavedTheme(light, mine("nord", 1));
  expect([dark.theme, dark.lightTheme]).toEqual(["custom-1", DEFAULT_SETTINGS.lightTheme]);
  expect(withoutTheme(dark, "custom-1")).toEqual(following);
});

test("a new theme has a name of its own", () => {
  const first = newTheme(byId("nord"), THEMES);
  expect(first.label).toBe("My Nord");
  expect(newTheme(first, [...THEMES, first]).label).toBe("My Nord 2");
});

test("every theme saved is there at the next start", () => {
  const many = Array.from({ length: 150 }, (_, at) => mine("nord", at)).reduce(withSavedTheme, DEFAULT_SETTINGS);
  expect(parseSettings(JSON.stringify(many))).toEqual(many);
});
