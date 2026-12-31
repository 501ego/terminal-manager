import { isDark, parseHex } from "./color";
import type { Settings } from "./settings";
import { isRecord } from "./tab-state";
import { DEFAULT_THEMES, TERMINAL_COLORS, THEMES, UI_COLORS, themeById, type Theme, type ThemeId } from "./themes";

export const NAME_MAX = 40;
const THEMES_MAX = 100;
const CUSTOM_ID = /^custom-\d+$/;

/** Every theme to choose from: those of the app, then those of the user. */
export function allThemes({ customThemes }: Pick<Settings, "customThemes">): readonly Theme[] {
  return [...THEMES, ...customThemes];
}

/** The theme in use in `settings`. */
export function themeOf({ theme, customThemes }: Pick<Settings, "theme" | "customThemes">): Theme {
  return themeById(theme, customThemes);
}

export function isCustom({ id }: Theme): boolean {
  return CUSTOM_ID.test(id);
}

/** `theme` with the scheme its background asks for. */
export function withOwnScheme(theme: Theme): Theme {
  return { ...theme, scheme: isDark(theme.ui.bg) ? "dark" : "light" };
}

/** The colors named `keys` in `value`; null when one is missing or is no color. */
function colorsIn<K extends string>(value: unknown, keys: readonly K[]): Record<K, string> | null {
  if (!isRecord(value)) return null;
  const colors = keys.map((key) => [key, typeof value[key] === "string" ? parseHex(value[key]) : null] as const);
  return colors.some(([, color]) => color === null) ? null : (Object.fromEntries(colors) as Record<K, string>);
}

function parseTheme(value: unknown): Theme[] {
  if (!isRecord(value) || typeof value.id !== "string" || !CUSTOM_ID.test(value.id) || typeof value.label !== "string") return [];
  const label = value.label.trim().slice(0, NAME_MAX);
  const terminal = colorsIn(value.terminal, TERMINAL_COLORS);
  const ui = colorsIn(value.ui, UI_COLORS);
  if (label === "" || terminal === null || ui === null) return [];
  const selected = colorsIn(value.terminal, ["selectionForeground"]);
  return [withOwnScheme({ id: value.id as ThemeId, label, scheme: "dark", terminal: { ...terminal, ...selected }, ui })];
}

/** The themes of the user in `settings.json`, without the ones that are damaged or repeated. */
export function parseCustomThemes(value: unknown): Theme[] {
  if (!Array.isArray(value)) return [];
  const themes = value.slice(0, THEMES_MAX).flatMap(parseTheme);
  return themes.filter((theme, at) => themes.findIndex(({ id }) => id === theme.id) === at);
}

/** `settings` with themes that exist, each one in the mode it is for while they follow the system. */
export function withValidThemes(settings: Settings): Settings {
  const themes = allThemes(settings);
  const theme = themes.find(({ id }) => id === settings.theme);
  const light = themes.find(({ id }) => id === settings.lightTheme);
  const lightTheme = light?.scheme === "light" ? light.id : DEFAULT_THEMES.lightTheme;
  if (theme === undefined) return { ...settings, theme: DEFAULT_THEMES.theme, lightTheme };
  if (settings.followSystem && theme.scheme === "light") return { ...settings, theme: DEFAULT_THEMES.theme, lightTheme: theme.id };
  return { ...settings, lightTheme };
}

/** `settings` in the colors of `theme`; while they follow the system, only in its mode. */
export function withTheme(settings: Settings, { id, scheme }: Theme): Settings {
  return { ...settings, [settings.followSystem && scheme === "light" ? "lightTheme" : "theme"]: id };
}

/** `settings` with `theme` saved and in use. */
export function withSavedTheme(settings: Settings, theme: Theme): Settings {
  const known = settings.customThemes.some(({ id }) => id === theme.id);
  const customThemes = known ? settings.customThemes.map((other) => (other.id === theme.id ? theme : other)) : [...settings.customThemes, theme];
  return withValidThemes(withTheme({ ...settings, customThemes }, theme));
}

/** `settings` without the theme `id` of the user. */
export function withoutTheme(settings: Settings, id: ThemeId): Settings {
  return withValidThemes({ ...settings, customThemes: settings.customThemes.filter((theme) => theme.id !== id) });
}

/** Why `label` cannot name a theme among `others`; null when it can. */
export function nameProblem(label: string, others: readonly Theme[]): string | null {
  const name = label.trim().toLowerCase();
  if (name === "") return "Give it a name";
  return others.some((theme) => theme.label.toLowerCase() === name) ? "Another theme has this name" : null;
}

/** A theme to be made with the colors of `from`, under a name of its own among `themes`. */
export function newTheme(from: Theme, themes: readonly Theme[]): Theme {
  const name = `My ${from.label.replace(/^My /, "")}`.slice(0, NAME_MAX - 4);
  let label = name;
  for (let copy = 2; nameProblem(label, themes) !== null; copy++) label = `${name} ${copy}`;
  return { ...from, id: `custom-${Date.now()}`, label };
}
