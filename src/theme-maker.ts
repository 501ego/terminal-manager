import { contrast, isDark, readable, toHex, toLch, type Lch } from "./color";
import type { TerminalColor, Theme, UiTokens } from "./themes";

/** The contrast WCAG asks for normal text. */
export const TEXT_CONTRAST = 4.5;

const HUES = ["red", "green", "yellow", "blue", "magenta", "cyan"] as const;
type Hue = (typeof HUES)[number];
const BRIGHT = { red: "brightRed", green: "brightGreen", yellow: "brightYellow", blue: "brightBlue", magenta: "brightMagenta", cyan: "brightCyan" } as const;

/** The tab color of each hue; the tabs also have an orange and a gray. */
const TAB = { red: "tab-red", green: "tab-green", yellow: "tab-yellow", blue: "tab-blue", magenta: "tab-purple", cyan: "tab-cyan" } as const;

/** Far apart around the wheel, so that a red always means an error and a green that all went well. */
const PURE: Record<Hue, number> = { red: 25, green: 145, yellow: 92, blue: 252, magenta: 328, cyan: 198 };
const WARM: Record<Hue, number> = { red: 32, green: 122, yellow: 78, blue: 225, magenta: 5, cyan: 172 };
/** Where each hue is most itself: a yellow is light, a blue or a red darker. */
const LIFT: Record<Hue, number> = { red: -0.6, green: 0.1, yellow: 1, blue: -0.6, magenta: -0.3, cyan: 0.2 };

/** Six colors of a like lightness and strength; `lift` is how far each hue leaves them, and `light` is for a light background. */
interface Palette {
  id: string;
  label: string;
  lightness: number;
  chroma: number;
  lift: number;
  light: number;
  hues: Record<Hue, number>;
}

export const PALETTES: readonly Palette[] = [
  { id: "pastel", label: "Pastel", lightness: 0.84, chroma: 0.065, lift: 0.03, light: 0.5, hues: PURE },
  { id: "soft", label: "Soft", lightness: 0.72, chroma: 0.105, lift: 0.04, light: 0.5, hues: PURE },
  { id: "earth", label: "Earth", lightness: 0.71, chroma: 0.085, lift: 0.05, light: 0.48, hues: WARM },
  { id: "vivid", label: "Vivid", lightness: 0.76, chroma: 0.3, lift: 0.1, light: 0.54, hues: PURE },
];

/** Backgrounds from black to white: their lightness, and how much of the color of the theme they take. */
export const BACKGROUNDS = [
  { id: "black", label: "Black", lightness: 0, chroma: 0 },
  { id: "dark", label: "Dark", lightness: 0.17, chroma: 0.012 },
  { id: "medium", label: "Medium", lightness: 0.26, chroma: 0.018 },
  { id: "light", label: "Light", lightness: 0.95, chroma: 0.008 },
  { id: "white", label: "White", lightness: 1, chroma: 0 },
] as const;
type Background = (typeof BACKGROUNDS)[number];

/** Twelve highlight colors around the wheel that read on `theme`. */
export function highlights({ ui }: Theme): string[] {
  const [lightness, chroma] = isDark(ui.deep) ? [0.76, 0.15] : [0.52, 0.16];
  return Array.from({ length: 12 }, (_, step) => readable(toHex([lightness, chroma, 25 + step * 30]), ui.deep, TEXT_CONTRAST));
}

const withUi = (theme: Theme, ui: Partial<UiTokens>): Theme => ({ ...theme, ui: { ...theme.ui, ...ui } });
const withTerminal = (theme: Theme, terminal: Partial<Theme["terminal"]>): Theme => ({ ...theme, terminal: { ...theme.terminal, ...terminal } });

/** `theme` with `color` where it calls the eye, and as the tint of its background when it has one of `BACKGROUNDS`. */
export function withHighlight(theme: Theme, color: string): Theme {
  const next = withTerminal(withUi(theme, { accent: color }), { cursor: color });
  const background = backgroundOf(theme);
  return background === undefined ? next : withBackground(next, background);
}

/** The six colors of a palette and their bright ones, on the background of `theme`. */
export function paletteColors({ terminal }: Theme, palette: Palette): Record<Hue | (typeof BRIGHT)[Hue], string> {
  const back = terminal.background;
  const dark = isDark(back);
  const colors: Partial<Record<TerminalColor, string>> = {};
  for (const name of HUES) {
    const lightness = dark ? palette.lightness + palette.lift * LIFT[name] : palette.light + palette.lift * LIFT[name] * 0.4;
    const at = (offset: number): string => readable(toHex([lightness + offset, palette.chroma, palette.hues[name]]), back, TEXT_CONTRAST);
    colors[name] = at(0);
    colors[BRIGHT[name]] = at(dark ? 0.06 : -0.06);
  }
  return colors as Record<Hue | (typeof BRIGHT)[Hue], string>;
}

/** Whether `theme` has the `colors` of a palette. */
export function hasColors({ terminal }: Theme, colors: Partial<Theme["terminal"]>): boolean {
  return HUES.every((name) => terminal[name] === colors[name]);
}

/** `theme` with the colors of a palette in the terminal, the signals and the tabs. */
export function withPalette(theme: Theme, palette: Palette): Theme {
  const colors = paletteColors(theme, palette);
  const inApp = (color: string): string => readable(color, theme.ui.deep, TEXT_CONTRAST);
  const [red, yellow] = [toLch(colors.red), toLch(colors.yellow)];
  const orange: Lch = [(red[0] + yellow[0]) / 2, (red[1] + yellow[1]) / 2, (red[2] + yellow[2]) / 2];
  return withUi(withTerminal(theme, colors), {
    danger: inApp(colors.red),
    warning: inApp(colors.yellow),
    success: inApp(colors.green),
    ...Object.fromEntries(HUES.map((name) => [TAB[name], inApp(colors[name])])),
    "tab-orange": inApp(toHex(orange)),
  });
}

/** `theme` with the text and signals that could not be read on their background made lighter or darker. */
export function withContrast(theme: Theme): Theme {
  return COLOR_GROUPS.flatMap((group) => group.fields).reduce((fixed, field) => {
    if (field.on === undefined) return fixed;
    const color = field.read(fixed);
    const seen = readable(color, field.on(fixed), TEXT_CONTRAST);
    return seen === color ? fixed : field.write(fixed, seen);
  }, theme);
}

const SURFACES = ["bg", "deep", "surface", "hover", "border"] as const;

function surfacesOf({ lightness, chroma }: Background, hue: number): Pick<UiTokens, (typeof SURFACES)[number]> {
  const dark = lightness < 0.5;
  // A step apart from the background, which from black is the first one that can be seen.
  const step = (away: number, least: number): string => {
    const at = dark ? Math.max(lightness + away, least) : lightness - away;
    return toHex([at, chroma === 0 ? 0 : Math.max(chroma, 0.005), hue]);
  };
  return {
    bg: toHex([lightness, chroma, hue]),
    deep: dark ? step(-0.03, 0.14) : step(0.03, 0),
    surface: step(dark ? 0.06 : -0.02, 0.215),
    hover: step(0.06, 0.235),
    border: step(0.14, 0.31),
  };
}

/** The background `theme` has now, when it is one of `BACKGROUNDS` in the hue of its highlight. */
export function backgroundOf(theme: Theme): Background | undefined {
  const hue = toLch(theme.ui.accent)[2];
  return BACKGROUNDS.find((background) => {
    const surfaces = surfacesOf(background, hue);
    return SURFACES.every((name) => surfaces[name] === theme.ui[name]);
  });
}

/** The surfaces of the app on a new background, tinted with `hue` or that of the highlight, and the texts so that they read. */
export function withBackground(theme: Theme, background: Background, hue = toLch(theme.ui.accent)[2]): Theme {
  const { lightness } = background;
  const dark = lightness < 0.5;
  const surfaces = surfacesOf(background, hue);
  const next = withTerminal(withUi(theme, surfaces), {
    background: surfaces.bg,
    cursorAccent: surfaces.bg,
    selectionBackground: toHex([dark ? Math.max(lightness + 0.2, 0.35) : lightness - 0.14, 0.05, hue]),
    selectionForeground: undefined,
  });
  if (isDark(theme.ui.bg) === dark) return withContrast(next);
  const text = toHex([dark ? 0.93 : 0.25, 0.005, hue]);
  const greys = { black: toHex([0.3, 0.005, hue]), brightBlack: toHex([0.55, 0.005, hue]), white: toHex([0.85, 0.005, hue]), brightWhite: toHex([0.97, 0.002, hue]) };
  return withContrast(withTerminal(withUi(next, { text, muted: toHex([dark ? 0.7 : 0.5, 0.01, hue]) }), { foreground: text, ...greys }));
}

/** `theme` with the colors of `base` in the terminal, the signals and the tabs; from dark to light or back, so that they read. */
export function withPaletteOf(theme: Theme, base: Theme): Theme {
  const inTerminal = [...HUES, ...Object.values(BRIGHT)] as const;
  const inApp = ["danger", "warning", "success", "tab-orange", ...Object.values(TAB)] as const;
  const next = withUi(withTerminal(theme, Object.fromEntries(inTerminal.map((name) => [name, base.terminal[name]]))), Object.fromEntries(inApp.map((name) => [name, base.ui[name]])));
  return isDark(theme.ui.bg) === isDark(base.ui.bg) ? next : withContrast(next);
}

/** `theme` with the surfaces of `base`; from dark to light or back, also with its texts, and the rest so that it reads. */
export function withBackgroundOf(theme: Theme, base: Theme): Theme {
  const { bg, deep, surface, hover, border, text, muted } = base.ui;
  const { background, cursorAccent, selectionBackground, selectionForeground, foreground, black, white, brightBlack, brightWhite } = base.terminal;
  const next = withTerminal(withUi(theme, { bg, deep, surface, hover, border }), { background, cursorAccent, selectionBackground, selectionForeground });
  if (isDark(theme.ui.bg) === isDark(bg)) return next;
  return withContrast(withTerminal(withUi(next, { text, muted }), { foreground, black, white, brightBlack, brightWhite }));
}

/** One color of the app that can be chosen. */
export interface ColorField {
  label: string;
  read: (theme: Theme) => string;
  write: (theme: Theme, color: string) => Theme;
  /** What it is read on, when it is a text. */
  on?: (theme: Theme) => string;
}

const ui = (label: string, key: keyof UiTokens, on?: keyof UiTokens): ColorField => ({
  label,
  read: (theme) => theme.ui[key],
  write: (theme, color) => withUi(theme, { [key]: color }),
  on: on === undefined ? undefined : (theme) => theme.ui[on],
});

const inTerminal = (label: string, key: TerminalColor, isText = true): ColorField => ({
  label,
  read: (theme) => theme.terminal[key],
  write: (theme, color) => withTerminal(theme, { [key]: color }),
  on: isText ? (theme) => theme.terminal.background : undefined,
});

/** Every color of a theme, by what it is for. */
export const COLOR_GROUPS: readonly { title: string; fields: readonly ColorField[] }[] = [
  {
    title: "Backgrounds",
    fields: [
      // The pane around the text is the same background.
      { label: "Terminal", read: (theme) => theme.ui.bg, write: (theme, color) => withTerminal(withUi(theme, { bg: color }), { background: color }) },
      ui("Sidebar and status bar", "deep"),
      ui("Menus and dialogs", "surface"),
      ui("Under the mouse", "hover"),
      ui("Borders", "border"),
    ],
  },
  {
    title: "App text and signals",
    fields: [
      ui("Text", "text", "deep"),
      ui("Secondary text", "muted", "surface"),
      ui("Highlight", "accent", "deep"),
      ui("Success", "success", "deep"),
      ui("Warning", "warning", "deep"),
      ui("Error", "danger", "deep"),
    ],
  },
  {
    title: "Tabs",
    fields: [
      ui("Blue tab", "tab-blue", "deep"),
      ui("Green tab", "tab-green", "deep"),
      ui("Yellow tab", "tab-yellow", "deep"),
      ui("Orange tab", "tab-orange", "deep"),
      ui("Purple tab", "tab-purple", "deep"),
      ui("Cyan tab", "tab-cyan", "deep"),
      ui("Red tab", "tab-red", "deep"),
      ui("Gray tab", "tab-gray", "deep"),
    ],
  },
  {
    title: "Terminal text",
    fields: [
      inTerminal("Text", "foreground"),
      inTerminal("Cursor", "cursor", false),
      inTerminal("Letter under the cursor", "cursorAccent", false),
      inTerminal("Selection", "selectionBackground", false),
      {
        label: "Selected text",
        read: ({ terminal }) => terminal.selectionForeground ?? terminal.foreground,
        write: (theme, color) => withTerminal(theme, { selectionForeground: color }),
        on: ({ terminal }) => terminal.selectionBackground,
      },
    ],
  },
  {
    title: "Terminal colors",
    fields: [
      inTerminal("Black", "black", false),
      inTerminal("Red", "red"),
      inTerminal("Green", "green"),
      inTerminal("Yellow", "yellow"),
      inTerminal("Blue", "blue"),
      inTerminal("Magenta", "magenta"),
      inTerminal("Cyan", "cyan"),
      inTerminal("White", "white", false),
    ],
  },
  {
    title: "Bright terminal colors",
    fields: [
      inTerminal("Bright black", "brightBlack", false),
      inTerminal("Bright red", "brightRed"),
      inTerminal("Bright green", "brightGreen"),
      inTerminal("Bright yellow", "brightYellow"),
      inTerminal("Bright blue", "brightBlue"),
      inTerminal("Bright magenta", "brightMagenta"),
      inTerminal("Bright cyan", "brightCyan"),
      inTerminal("Bright white", "brightWhite", false),
    ],
  },
];

/** The contrast of `field` with what it is read on; null when it is no text. */
export function fieldContrast(theme: Theme, field: ColorField): number | null {
  return field.on === undefined ? null : contrast(field.read(theme), field.on(theme));
}
