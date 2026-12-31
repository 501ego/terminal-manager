import type { ITheme } from "@xterm/xterm";
import { oneHalfDark } from "./one-half-dark";

/** Identifier of a built-in color theme. */
export type ThemeId = "one-half-dark" | "one-half-light" | "dracula";

/** App chrome colors, applied as CSS custom properties of the same name. */
export type UiTokens = {
  bg: string;
  deep: string;
  surface: string;
  hover: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  danger: string;
  warning: string;
  success: string;
};

/** Built-in themes pairing an xterm.js palette with app chrome colors. */
export const THEMES: readonly { id: ThemeId; label: string; scheme: "dark" | "light"; terminal: ITheme; ui: UiTokens }[] = [
  {
    id: "one-half-dark",
    label: "One Half Dark",
    scheme: "dark",
    terminal: oneHalfDark,
    ui: {
      bg: "#282C34",
      deep: "#21252B",
      surface: "#323842",
      hover: "#2C313A",
      border: "#3E4451",
      text: "#DCDFE4",
      muted: "#9DA5B4",
      accent: "#61AFEF",
      danger: "#E06C75",
      warning: "#E5C07B",
      success: "#98C379",
    },
  },
  {
    id: "one-half-light",
    label: "One Half Light",
    scheme: "light",
    terminal: {
      foreground: "#383A42",
      background: "#FAFAFA",
      cursor: "#383A42",
      cursorAccent: "#FAFAFA",
      selectionBackground: "#BFCEFF",
      black: "#383A42",
      red: "#E45649",
      green: "#50A14F",
      yellow: "#C18401",
      blue: "#0184BC",
      magenta: "#A626A4",
      cyan: "#0997B3",
      white: "#FAFAFA",
      brightBlack: "#383A42",
      brightRed: "#E45649",
      brightGreen: "#50A14F",
      brightYellow: "#C18401",
      brightBlue: "#0184BC",
      brightMagenta: "#A626A4",
      brightCyan: "#0997B3",
      brightWhite: "#FAFAFA",
    },
    ui: {
      bg: "#FAFAFA",
      deep: "#F0F0F0",
      surface: "#FFFFFF",
      hover: "#E5E5E6",
      border: "#D4D4D4",
      text: "#383A42",
      muted: "#A0A1A7",
      accent: "#0184BC",
      danger: "#E45649",
      warning: "#C18401",
      success: "#50A14F",
    },
  },
  {
    id: "dracula",
    label: "Dracula",
    scheme: "dark",
    terminal: {
      foreground: "#F8F8F2",
      background: "#282A36",
      cursor: "#F8F8F2",
      cursorAccent: "#282A36",
      selectionBackground: "#44475A",
      black: "#21222C",
      red: "#FF5555",
      green: "#50FA7B",
      yellow: "#F1FA8C",
      blue: "#BD93F9",
      magenta: "#FF79C6",
      cyan: "#8BE9FD",
      white: "#F8F8F2",
      brightBlack: "#6272A4",
      brightRed: "#FF6E6E",
      brightGreen: "#69FF94",
      brightYellow: "#FFFFA5",
      brightBlue: "#D6ACFF",
      brightMagenta: "#FF92DF",
      brightCyan: "#A4FFFF",
      brightWhite: "#FFFFFF",
    },
    ui: {
      bg: "#282A36",
      deep: "#21222C",
      surface: "#343746",
      hover: "#44475A",
      border: "#44475A",
      text: "#F8F8F2",
      muted: "#6272A4",
      accent: "#BD93F9",
      danger: "#FF5555",
      warning: "#F1FA8C",
      success: "#50FA7B",
    },
  },
];

/** Returns the built-in theme with the given `id`. */
export function themeById(id: ThemeId): (typeof THEMES)[number] {
  return THEMES.find((theme) => theme.id === id) ?? THEMES[0];
}

/**
 * Writes every UI token of the theme onto the document root as a `--<key>` CSS custom property, and its scheme as the
 * `color-scheme` that native controls follow.
 */
export function applyUiTheme({ scheme, ui }: Pick<(typeof THEMES)[number], "scheme" | "ui">): void {
  document.documentElement.style.colorScheme = scheme;
  for (const [key, value] of Object.entries(ui)) {
    document.documentElement.style.setProperty(`--${key}`, value);
  }
}
