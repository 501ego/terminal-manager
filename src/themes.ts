import type { ITheme } from "@xterm/xterm";
import { oneHalfDark } from "./one-half-dark";

/** Identifier of a built-in color theme. */
export type ThemeId =
  | "one-half-dark"
  | "one-half-light"
  | "dracula"
  | "catppuccin-mocha"
  | "catppuccin-latte"
  | "tokyo-night"
  | "gruvbox-dark"
  | "nord";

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
      muted: "#636671",
      accent: "#0277AB",
      danger: "#E45649",
      warning: "#A66F00",
      success: "#3F8A3E",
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
      muted: "#A3ACCF",
      accent: "#BD93F9",
      danger: "#FF5555",
      warning: "#F1FA8C",
      success: "#50FA7B",
    },
  },
  {
    id: "catppuccin-mocha",
    label: "Catppuccin Mocha",
    scheme: "dark",
    terminal: {
      foreground: "#CDD6F4",
      background: "#1E1E2E",
      cursor: "#F5E0DC",
      cursorAccent: "#1E1E2E",
      selectionBackground: "#45475A",
      black: "#45475A",
      red: "#F38BA8",
      green: "#A6E3A1",
      yellow: "#F9E2AF",
      blue: "#89B4FA",
      magenta: "#F5C2E7",
      cyan: "#94E2D5",
      white: "#BAC2DE",
      brightBlack: "#585B70",
      brightRed: "#F38BA8",
      brightGreen: "#A6E3A1",
      brightYellow: "#F9E2AF",
      brightBlue: "#89B4FA",
      brightMagenta: "#F5C2E7",
      brightCyan: "#94E2D5",
      brightWhite: "#A6ADC8",
    },
    ui: {
      bg: "#1E1E2E",
      deep: "#181825",
      surface: "#313244",
      hover: "#292A3C",
      border: "#45475A",
      text: "#CDD6F4",
      muted: "#A6ADC8",
      accent: "#89B4FA",
      danger: "#F38BA8",
      warning: "#F9E2AF",
      success: "#A6E3A1",
    },
  },
  {
    id: "catppuccin-latte",
    label: "Catppuccin Latte",
    scheme: "light",
    terminal: {
      foreground: "#4C4F69",
      background: "#EFF1F5",
      cursor: "#DC8A78",
      cursorAccent: "#EFF1F5",
      selectionBackground: "#ACB0BE",
      black: "#5C5F77",
      red: "#D20F39",
      green: "#40A02B",
      yellow: "#DF8E1D",
      blue: "#1E66F5",
      magenta: "#EA76CB",
      cyan: "#179299",
      white: "#ACB0BE",
      brightBlack: "#6C6F85",
      brightRed: "#D20F39",
      brightGreen: "#40A02B",
      brightYellow: "#DF8E1D",
      brightBlue: "#1E66F5",
      brightMagenta: "#EA76CB",
      brightCyan: "#179299",
      brightWhite: "#BCC0CC",
    },
    ui: {
      bg: "#EFF1F5",
      deep: "#E6E9EF",
      surface: "#F6F7FA",
      hover: "#DCE0E8",
      border: "#BCC0CC",
      text: "#4C4F69",
      muted: "#5C5F77",
      accent: "#1E66F5",
      danger: "#D20F39",
      warning: "#B8700F",
      success: "#2F7D20",
    },
  },
  {
    id: "tokyo-night",
    label: "Tokyo Night",
    scheme: "dark",
    terminal: {
      foreground: "#C0CAF5",
      background: "#1A1B26",
      cursor: "#C0CAF5",
      cursorAccent: "#1A1B26",
      selectionBackground: "#283457",
      black: "#15161E",
      red: "#F7768E",
      green: "#9ECE6A",
      yellow: "#E0AF68",
      blue: "#7AA2F7",
      magenta: "#BB9AF7",
      cyan: "#7DCFFF",
      white: "#A9B1D6",
      brightBlack: "#414868",
      brightRed: "#F7768E",
      brightGreen: "#9ECE6A",
      brightYellow: "#E0AF68",
      brightBlue: "#7AA2F7",
      brightMagenta: "#BB9AF7",
      brightCyan: "#7DCFFF",
      brightWhite: "#C0CAF5",
    },
    ui: {
      bg: "#1A1B26",
      deep: "#16161E",
      surface: "#24283B",
      hover: "#1F2335",
      border: "#3B4261",
      text: "#C0CAF5",
      muted: "#9099BF",
      accent: "#7AA2F7",
      danger: "#F7768E",
      warning: "#E0AF68",
      success: "#9ECE6A",
    },
  },
  {
    id: "gruvbox-dark",
    label: "Gruvbox Dark",
    scheme: "dark",
    terminal: {
      foreground: "#EBDBB2",
      background: "#282828",
      cursor: "#EBDBB2",
      cursorAccent: "#282828",
      selectionBackground: "#504945",
      black: "#282828",
      red: "#CC241D",
      green: "#98971A",
      yellow: "#D79921",
      blue: "#458588",
      magenta: "#B16286",
      cyan: "#689D6A",
      white: "#A89984",
      brightBlack: "#928374",
      brightRed: "#FB4934",
      brightGreen: "#B8BB26",
      brightYellow: "#FABD2F",
      brightBlue: "#83A598",
      brightMagenta: "#D3869B",
      brightCyan: "#8EC07C",
      brightWhite: "#EBDBB2",
    },
    ui: {
      bg: "#282828",
      deep: "#1D2021",
      surface: "#3C3836",
      hover: "#32302F",
      border: "#504945",
      text: "#EBDBB2",
      muted: "#BDAE93",
      accent: "#83A598",
      danger: "#FB4934",
      warning: "#FABD2F",
      success: "#B8BB26",
    },
  },
  {
    id: "nord",
    label: "Nord",
    scheme: "dark",
    terminal: {
      foreground: "#D8DEE9",
      background: "#2E3440",
      cursor: "#D8DEE9",
      cursorAccent: "#2E3440",
      selectionBackground: "#434C5E",
      black: "#3B4252",
      red: "#BF616A",
      green: "#A3BE8C",
      yellow: "#EBCB8B",
      blue: "#81A1C1",
      magenta: "#B48EAD",
      cyan: "#88C0D0",
      white: "#E5E9F0",
      brightBlack: "#4C566A",
      brightRed: "#BF616A",
      brightGreen: "#A3BE8C",
      brightYellow: "#EBCB8B",
      brightBlue: "#81A1C1",
      brightMagenta: "#B48EAD",
      brightCyan: "#8FBCBB",
      brightWhite: "#ECEFF4",
    },
    ui: {
      bg: "#2E3440",
      deep: "#272C36",
      surface: "#3B4252",
      hover: "#353C4A",
      border: "#4C566A",
      text: "#E5E9F0",
      muted: "#AEB8CB",
      accent: "#88C0D0",
      danger: "#D57780",
      warning: "#EBCB8B",
      success: "#A3BE8C",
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
