import { isRecord, type Profile } from "./tab-state";
import { parseCustomThemes, withValidThemes } from "./custom-themes";
import { DEFAULT_THEMES, type Theme, type ThemeId } from "./themes";

/** Command separator placements offered in the settings dialog: off, or the side of the row the line sits on. */
export const SEPARATOR_STYLES = ["off", "left", "center", "right"] as const;

/** One entry of `SEPARATOR_STYLES`. */
export type SeparatorStyle = (typeof SEPARATOR_STYLES)[number];

/** Contrast ratios offered: none, and what WCAG asks for a text that reads (AA) and that reads easily (AAA). */
export const MIN_CONTRASTS = [1, 4.5, 7] as const;

/** What may show a desktop notification: nothing, long commands, or also a Claude that waits or finished. */
export const NOTIFY_LEVELS = ["off", "commands", "all"] as const;

/** What the prompt of the app can show, in its order. */
export const CHIP_NAMES = ["user", "python", "node", "folder", "git"] as const;

/** One entry of `CHIP_NAMES`. */
export type ChipName = (typeof CHIP_NAMES)[number];

/** User preferences persisted in `settings.json`. */
export type Settings = {
  defaultProfile: string | null;
  fontFamily: FontFamily;
  fontSize: number;
  cursorStyle: "block" | "bar" | "underline";
  cursorBlink: boolean;
  scrollback: number;
  copyOnSelect: boolean;
  confirmMultilinePaste: boolean;
  confirmClose: boolean;
  /** Where the short line colored by the exit code is drawn below each finished command (bash only), or off. */
  commandSeparator: SeparatorStyle;
  theme: ThemeId;
  /** Uses `lightTheme` instead of `theme` while the system is in light mode. */
  followSystem: boolean;
  lightTheme: ThemeId;
  /** The themes made by the user. */
  customThemes: readonly Theme[];
  /** Veils the panes of a split view that do not have the focus. */
  dimPanes: boolean;
  /** Least contrast between a text and its background; xterm shifts the color of a text below it. 1 changes nothing. */
  minContrast: (typeof MIN_CONTRASTS)[number];
  /** Opens a new tab in the folder of the active one instead of the home folder. */
  newTabHere: boolean;
  /** Shows the folder and git branch of each tab under its title. */
  tabDetails: boolean;
  /** Moves the cursor of the shell to a click on the line being typed. */
  clickMovesCursor: boolean;
  /** What shows a desktop notification while the window is not in front. */
  notify: (typeof NOTIFY_LEVELS)[number];
  /** Replaces the prompt of bash with chips that open menus; the tabs opened after a change follow it. */
  promptChips: boolean;
  /** The chips shown, in the order of `CHIP_NAMES`. */
  chips: readonly ChipName[];
  /** Starts the Python environment of a folder on entering it (bash only, see `prompt.bash`). */
  autoVenv: boolean;
  /** Writes a verbose trace (suggestions, shell markers, Claude events, paste) to `debug.log`; for diagnosing bugs. */
  debugLog: boolean;
};

/** Settings used before `settings.json` exists or when it is unreadable. */
export const DEFAULT_SETTINGS: Settings = {
  defaultProfile: null,
  fontFamily: "Cascadia Code PL",
  fontSize: 15,
  cursorStyle: "block",
  cursorBlink: false,
  scrollback: 2000,
  copyOnSelect: false,
  confirmMultilinePaste: true,
  confirmClose: true,
  commandSeparator: "left",
  theme: DEFAULT_THEMES.theme,
  followSystem: false,
  lightTheme: DEFAULT_THEMES.lightTheme,
  customThemes: [],
  dimPanes: true,
  minContrast: 4.5,
  newTabHere: true,
  tabDetails: true,
  clickMovesCursor: true,
  notify: "all",
  promptChips: true,
  chips: ["python", "node", "folder", "git"],
  autoVenv: true,
  debugLog: false,
};

/** Monospace font families known to the app; the settings dialog offers those installed (see `installedFonts`). */
export const FONT_FAMILIES = [
  "Cascadia Code PL",
  "Cascadia Code",
  "Consolas",
  "Lucida Console",
  "Courier New",
  "JetBrains Mono",
  "Fira Code",
  "Hack",
  "Source Code Pro",
  "Ubuntu Mono",
  "DejaVu Sans Mono",
  "Liberation Mono",
  "Noto Sans Mono",
] as const;

/** One entry of `FONT_FAMILIES`. */
export type FontFamily = (typeof FONT_FAMILIES)[number];

/** CSS `font-family` value for `family`, falling back to Consolas and the generic monospace font. */
export function fontStack(family: FontFamily): string {
  return `'${family}', Consolas, monospace`;
}

/** Font sizes offered in the settings dialog, ascending. */
export const FONT_SIZES: readonly number[] = Array.from({ length: 15 }, (_, index) => 10 + index);

/** Scrollback line counts offered in the settings dialog, ascending. */
export const SCROLLBACK_SIZES: readonly number[] = [500, 1000, 2000, 5000, 10000];

/** Cursor shapes offered in the settings dialog. */
export const CURSOR_STYLES: readonly Settings["cursorStyle"][] = ["block", "bar", "underline"];

/** Rounds `n` and clamps it to the first and last entry of the option list of `field`. */
export function clampSetting(field: "fontSize" | "scrollback", n: number): number {
  const options = field === "fontSize" ? FONT_SIZES : SCROLLBACK_SIZES;
  return Math.min(Math.max(Math.round(n), Math.min(...options)), Math.max(...options));
}

/** The font size `step` (+1, -1) from `size`, or the default one for 0. */
export function zoomed(size: number, step: -1 | 0 | 1): number {
  return step === 0 ? DEFAULT_SETTINGS.fontSize : clampSetting("fontSize", size + step);
}

function parseDoc(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function numberOr(field: "fontSize" | "scrollback", value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? clampSetting(field, value) : DEFAULT_SETTINGS[field];
}

function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
  return options.find((option) => option === value) ?? fallback;
}

function chipsOr(value: unknown): readonly ChipName[] {
  return Array.isArray(value) ? CHIP_NAMES.filter((name) => value.includes(name)) : DEFAULT_SETTINGS.chips;
}

/** Parses `settings.json` text; never throws, falling back to the default of every missing or invalid field. */
export function parseSettings(raw: string | null): Settings {
  const doc = raw === null ? null : parseDoc(raw);
  if (!isRecord(doc)) {
    return DEFAULT_SETTINGS;
  }
  return withValidThemes({
    defaultProfile: typeof doc.defaultProfile === "string" ? doc.defaultProfile : DEFAULT_SETTINGS.defaultProfile,
    fontFamily: oneOf(doc.fontFamily, FONT_FAMILIES, DEFAULT_SETTINGS.fontFamily),
    fontSize: numberOr("fontSize", doc.fontSize),
    cursorStyle: oneOf(doc.cursorStyle, CURSOR_STYLES, DEFAULT_SETTINGS.cursorStyle),
    cursorBlink: booleanOr(doc.cursorBlink, DEFAULT_SETTINGS.cursorBlink),
    scrollback: numberOr("scrollback", doc.scrollback),
    copyOnSelect: booleanOr(doc.copyOnSelect, DEFAULT_SETTINGS.copyOnSelect),
    confirmMultilinePaste: booleanOr(doc.confirmMultilinePaste, DEFAULT_SETTINGS.confirmMultilinePaste),
    confirmClose: booleanOr(doc.confirmClose, DEFAULT_SETTINGS.confirmClose),
    commandSeparator: oneOf(doc.commandSeparator, SEPARATOR_STYLES, DEFAULT_SETTINGS.commandSeparator),
    // Whether they exist is seen at the end, once the ones of the user are read.
    theme: doc.theme as ThemeId,
    followSystem: booleanOr(doc.followSystem, DEFAULT_SETTINGS.followSystem),
    lightTheme: doc.lightTheme as ThemeId,
    customThemes: parseCustomThemes(doc.customThemes),
    dimPanes: booleanOr(doc.dimPanes, DEFAULT_SETTINGS.dimPanes),
    minContrast: MIN_CONTRASTS.find((ratio) => ratio === doc.minContrast) ?? DEFAULT_SETTINGS.minContrast,
    newTabHere: booleanOr(doc.newTabHere, DEFAULT_SETTINGS.newTabHere),
    tabDetails: booleanOr(doc.tabDetails, DEFAULT_SETTINGS.tabDetails),
    clickMovesCursor: booleanOr(doc.clickMovesCursor, DEFAULT_SETTINGS.clickMovesCursor),
    notify: oneOf(doc.notify, NOTIFY_LEVELS, DEFAULT_SETTINGS.notify),
    promptChips: booleanOr(doc.promptChips, DEFAULT_SETTINGS.promptChips),
    chips: chipsOr(doc.chips),
    autoVenv: booleanOr(doc.autoVenv, DEFAULT_SETTINGS.autoVenv),
    debugLog: booleanOr(doc.debugLog, DEFAULT_SETTINGS.debugLog),
  });
}

/** Returns the profile with `id`, or the first available profile when `id` is null or unknown. */
export function resolveProfile(profiles: Profile[], id: string | null): Profile | undefined {
  return profiles.find(([pid]) => pid === id) ?? profiles.at(0);
}
