import { channels, contrast, isDark, maxChroma, readable, toHex, toLch, type Lch } from "./color";
import { TERMINAL_COLORS, UI_COLORS, type TerminalColor, type Theme, type UiTokens } from "./themes";

/** The contrast WCAG asks for normal text. */
export const TEXT_CONTRAST = 4.5;
/** That of a color made for a dark background on a light one, or the other way round: with the least it looks dull. */
const FLIPPED_CONTRAST = 6.5;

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
interface Recipe {
  id: string;
  label: string;
  lightness: number;
  chroma: number;
  lift: number;
  light: number;
  hues: Record<Hue, number>;
}

const RECIPES: readonly Recipe[] = [
  { id: "pastel", label: "Pastel", lightness: 0.84, chroma: 0.065, lift: 0.03, light: 0.5, hues: PURE },
  { id: "soft", label: "Soft", lightness: 0.72, chroma: 0.105, lift: 0.04, light: 0.5, hues: PURE },
  { id: "earth", label: "Earth", lightness: 0.71, chroma: 0.085, lift: 0.05, light: 0.48, hues: WARM },
  { id: "vivid", label: "Vivid", lightness: 0.76, chroma: 0.3, lift: 0.1, light: 0.54, hues: PURE },
];

/** A background: its lightness, and how much of the color of the highlight it takes. */
interface Tone {
  id: string;
  label: string;
  lightness: number;
  chroma: number;
}

const TONES: readonly Tone[] = [
  { id: "black", label: "Black", lightness: 0, chroma: 0 },
  { id: "dark", label: "Dark", lightness: 0.17, chroma: 0.012 },
  { id: "medium", label: "Medium", lightness: 0.26, chroma: 0.018 },
  { id: "light", label: "Light", lightness: 0.95, chroma: 0.008 },
  { id: "white", label: "White", lightness: 1, chroma: 0 },
];

/** How many highlight colors there are around the wheel. */
const WHEEL = 12;

/** Some colors that are chosen together. `apply` gives them to a theme, as they read on its background. */
export interface Choice {
  id: string;
  label: string;
  apply: (theme: Theme) => Theme;
}

/** What a theme made from `base` can choose. */
export interface Choices {
  base: Theme;
  highlights: readonly Choice[];
  palettes: readonly Choice[];
  backgrounds: readonly Choice[];
  /** The texts follow the background, so nobody chooses them. */
  text: Choice;
}

const withUi = (theme: Theme, ui: Partial<UiTokens>): Theme => ({ ...theme, ui: { ...theme.ui, ...ui } });
const withTerminal = (theme: Theme, terminal: Partial<Theme["terminal"]>): Theme => ({ ...theme, terminal: { ...theme.terminal, ...terminal } });
const sameMode = (a: Theme, b: Theme): boolean => isDark(a.ui.bg) === isDark(b.ui.bg);

/** How far apart two colors that look the same may be: a tint is rounded each time its hue is read. */
const ROUNDING = 2;
const alike = (a: string, b: string): boolean => {
  const other = channels(b);
  return channels(a).every((channel, at) => Math.abs(channel - other[at]) <= ROUNDING);
};

/** The one of `choices` that `theme` has: the one that changes nothing in it. */
export function chosenIn(theme: Theme, choices: readonly Choice[]): Choice | undefined {
  return choices.find(({ apply }) => {
    const { ui, terminal } = apply(theme);
    return UI_COLORS.every((name) => alike(ui[name], theme.ui[name])) && TERMINAL_COLORS.every((name) => alike(terminal[name], theme.terminal[name]));
  });
}

const applyAll = (theme: Theme, choices: readonly (Choice | undefined)[]): Theme => choices.reduce((made, choice) => choice?.apply(made) ?? made, theme);

/** `color` where it calls the eye. */
export function highlightOf(color: string): Choice {
  return { id: color, label: color, apply: (theme) => withTerminal(withUi(theme, { accent: color }), { cursor: color }) };
}

/** Like `highlightOf`, with the color that `colorOn` a theme gives, lighter or darker if it would not read. */
function readableHighlight(id: string, label: string, colorOn: (theme: Theme) => string): Choice {
  return { id, label, apply: (theme) => highlightOf(readable(colorOn(theme), theme.ui.deep, TEXT_CONTRAST)).apply(theme) };
}

/** The highlight of each color of a picture. */
export const pictureHighlights = (colors: readonly string[]): Choice[] => colors.map((color, at) => readableHighlight(`picture ${at}`, `Color ${at + 1} of the picture`, () => color));

const HIGHLIGHTS = Array.from({ length: WHEEL }, (_, step) =>
  readableHighlight(`wheel ${step}`, `Highlight ${step + 1}`, ({ ui }) => toHex([...(isDark(ui.deep) ? ([0.76, 0.15] as const) : ([0.52, 0.16] as const)), 25 + (step * 360) / WHEEL])),
);

/** The colors of a palette in the terminal, the signals and the tabs. */
const PALETTES = RECIPES.map(({ id, label, ...recipe }): Choice => {
  const apply = (theme: Theme): Theme => {
    const back = theme.terminal.background;
    const dark = isDark(back);
    const inApp = (color: string): string => readable(color, theme.ui.deep, TEXT_CONTRAST);
    const colors = {} as Record<Hue | (typeof BRIGHT)[Hue], string>;
    for (const name of HUES) {
      const lightness = dark ? recipe.lightness + recipe.lift * LIFT[name] : recipe.light + recipe.lift * LIFT[name] * 0.4;
      const at = (offset: number): string => readable(toHex([lightness + offset, recipe.chroma, recipe.hues[name]]), back, TEXT_CONTRAST);
      colors[name] = at(0);
      colors[BRIGHT[name]] = at(dark ? 0.06 : -0.06);
    }
    const [red, yellow] = [toLch(colors.red), toLch(colors.yellow)];
    const orange: Lch = [(red[0] + yellow[0]) / 2, (red[1] + yellow[1]) / 2, (red[2] + yellow[2]) / 2];
    return withUi(withTerminal(theme, colors), {
      danger: inApp(colors.red),
      warning: inApp(colors.yellow),
      success: inApp(colors.green),
      ...Object.fromEntries(HUES.map((name) => [TAB[name], inApp(colors[name])])),
      "tab-orange": inApp(toHex(orange)),
    });
  };
  return { id, label, apply };
});

/** The surfaces of the app in a tone, tinted with the hue of the highlight. */
const BACKGROUNDS = TONES.map(({ id, label, lightness, chroma }): Choice => {
  const dark = lightness < 0.5;
  const apply = (theme: Theme): Theme => {
    const hue = toLch(theme.ui.accent)[2];
    // A step apart from the background, which from black is the first one that can be seen.
    const step = (away: number, least: number): string => {
      const at = dark ? Math.max(lightness + away, least) : lightness - away;
      return toHex([at, chroma === 0 ? 0 : Math.max(chroma, 0.005), hue]);
    };
    const bg = toHex([lightness, chroma, hue]);
    const surfaces = { bg, deep: dark ? step(-0.03, 0.14) : step(0.03, 0), surface: step(dark ? 0.06 : -0.02, 0.215), hover: step(0.06, 0.235), border: step(0.14, 0.31) };
    const selectionBackground = toHex([dark ? Math.max(lightness + 0.2, 0.35) : lightness - 0.14, 0.05, hue]);
    return withTerminal(withUi(theme, surfaces), { background: bg, cursorAccent: bg, selectionBackground, selectionForeground: undefined });
  };
  return { id, label, apply };
});

/** `theme` with its texts in plain greys, for a dark or a light background. There what is white to a program is a text too, so it is dark. */
function withGreys(theme: Theme, dark: boolean): Theme {
  const [text, muted, black, brightBlack, white, brightWhite] = (dark ? [0.93, 0.7, 0.3, 0.55, 0.85, 0.97] : [0.25, 0.5, 0.25, 0.5, 0.5, 0.4]).map((lightness) => toHex([lightness, 0, 0]));
  return withTerminal(withUi(theme, { text, muted }), { foreground: text, black, brightBlack, white, brightWhite });
}

/** `theme` with the colors of a `part` of `base`, lighter or darker where they would not read on another background. */
function withPartOf(theme: Theme, base: Theme, part: Part): Theme {
  const least = sameMode(theme, base) ? TEXT_CONTRAST : FLIPPED_CONTRAST;
  return FIELDS.filter((field) => field.part === part).reduce((made, field) => {
    const color = field.read(base);
    const back = field.on?.(made);
    return field.write(made, back === undefined || back === field.on?.(base) ? color : readable(color, back, least));
  }, theme);
}

/** What can be chosen in a theme made from `base`: also its own colors, as "Original", where they are none of the others. */
export function choicesFrom(base: Theme, fromPicture: readonly Choice[] = []): Choices {
  const withOriginal = (choices: readonly Choice[], apply: Choice["apply"]): readonly Choice[] => (chosenIn(base, choices) === undefined ? [{ id: "original", label: "Original", apply }, ...choices] : choices);
  return {
    base,
    highlights: [
      ...fromPicture,
      ...withOriginal(HIGHLIGHTS, (theme) => {
        const made = withPartOf(theme, base, "highlight");
        // The cursor of a dark theme is lost on a light background, and the other way round.
        return sameMode(theme, base) ? made : withTerminal(made, { cursor: made.ui.accent });
      }),
    ],
    palettes: withOriginal(PALETTES, (theme) => withPartOf(theme, base, "palette")),
    backgrounds: withOriginal(BACKGROUNDS, (theme) => withTerminal(withPartOf(theme, base, "background"), { selectionForeground: base.terminal.selectionForeground })),
    text: { id: "text", label: "Text", apply: (theme) => withPartOf(theme, sameMode(theme, base) ? base : withGreys(base, isDark(theme.ui.bg)), "text") },
  };
}

/** `theme` with a highlight, which also tints its background if that is one of the tones. */
export function withHighlight(theme: Theme, highlight: Choice, { backgrounds, palettes }: Choices): Theme {
  return applyAll(theme, [highlight, chosenIn(theme, backgrounds), highlight, chosenIn(theme, palettes)]);
}

/** `theme` on another background, where what it had chosen stays chosen and every text reads. */
export function withBackground(theme: Theme, background: Choice, { base, highlights, palettes, text }: Choices): Theme {
  const grounded = background.apply(theme);
  const flipped = !sameMode(grounded, theme);
  const highlight = chosenIn(theme, highlights) ?? (flipped ? readableHighlight("own", "Own", () => theme.ui.accent) : undefined);
  const made = applyAll(grounded, [highlight, chosenIn(theme, palettes), flipped ? text : chosenIn(theme, [text])]);
  return withContrast(made, base);
}

/** `theme` with the texts and signals that could not be read made lighter or darker, but not those that are as in `base`. */
export function withContrast(theme: Theme, base?: Theme): Theme {
  return FIELDS.reduce((fixed, field) => {
    if (field.on === undefined) return fixed;
    const [color, back] = [field.read(fixed), field.on(fixed)];
    if (base !== undefined && color === field.read(base) && back === field.on(base)) return fixed;
    const seen = readable(color, back, TEXT_CONTRAST);
    return seen === color ? fixed : field.write(fixed, seen);
  }, theme);
}

/** Whether two themes have the same name and colors. */
export function sameTheme(a: Theme, b: Theme): boolean {
  return a.label === b.label && FIELDS.every(({ read }) => read(a) === read(b));
}

/** Under this chroma a color is a grey, whose hue means nothing. */
const GREY = 0.004;
/** The chroma the bar leaves at least in a color that means something: it looks like a grey, and its hue can come back. */
const TRACE = 0.012;

/** The colors of a `part` whose intensity can be changed; of the texts, those that are read. */
const intenseFields = (part: Part): ColorField[] => FIELDS.filter((field) => field.part === part && (part !== "text" || field.on !== undefined));

/** How far a text is from its background, or another color from grey: from 0 to 1 of the `most` it can be. And that color with another intensity. */
function intensityIn(theme: Theme, field: ColorField): { value: number; most: number; withValue: (value: number) => string } {
  const [lightness, chroma, ownHue] = toLch(field.read(theme));
  if (field.part === "text") {
    const on = field.on?.(theme) ?? theme.ui.bg;
    const back = toLch(on)[0];
    const most = (isDark(on) ? 1 : 0) - back;
    return { value: Math.min(1, Math.max(0, (lightness - back) / most)), most: Math.abs(most), withValue: (value) => toHex([back + most * value, chroma, ownHue]) };
  }
  const hue = chroma < GREY ? toLch(theme.ui.accent)[2] : ownHue;
  const most = maxChroma(lightness, hue);
  const least = field.part === "background" ? 0 : Math.min(TRACE, chroma);
  const room = most - least;
  return { value: room < GREY ? 0 : Math.min(1, (chroma - least) / room), most: Math.max(0, room), withValue: (value) => toHex([lightness, least + room * value, hue]) };
}

/** How intense the colors of a `part` of `theme` are together, from 0 to 1; one that can hardly change, as a white, hardly counts. */
export function intensityOf(theme: Theme, part: Part): number {
  const all = intenseFields(part).map((field) => intensityIn(theme, field));
  const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
  return sum(all.map(({ value, most }) => value * most)) / sum(all.map(({ most }) => most));
}

/** `theme` with the colors of a `part` as intense as `target` together, where the ones that were more so still are. */
export function withIntensity(theme: Theme, part: Part, target: number): Theme {
  const now = intensityOf(theme, part);
  const moved = (value: number): number => (target > now ? value + ((1 - value) * (target - now)) / (1 - now) : now === 0 ? 0 : (value * target) / now);
  return intenseFields(part).reduce((made, field) => {
    const { value, withValue } = intensityIn(theme, field);
    return field.write(made, withValue(moved(value)));
  }, theme);
}

/** What a color is chosen with in the quick part. */
export type Part = "highlight" | "palette" | "background" | "text";

/** One color of the app that can be chosen. */
export interface ColorField {
  id: string;
  label: string;
  part?: Part;
  read: (theme: Theme) => string;
  write: (theme: Theme, color: string) => Theme;
  /** What it is read on, when it is a text. */
  on?: (theme: Theme) => string;
}

const ui = (label: string, part: Part, key: keyof UiTokens, on?: keyof UiTokens): ColorField => ({
  id: `ui.${key}`,
  label,
  part,
  read: (theme) => theme.ui[key],
  write: (theme, color) => withUi(theme, { [key]: color }),
  on: on === undefined ? undefined : (theme) => theme.ui[on],
});

const inTerminal = (label: string, part: Part, key: TerminalColor, isText = true): ColorField => ({
  id: `terminal.${key}`,
  label,
  part,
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
      { id: "ui.bg", label: "Terminal", part: "background", read: (theme) => theme.ui.bg, write: (theme, color) => withTerminal(withUi(theme, { bg: color }), { background: color }) },
      ui("Sidebar and status bar", "background", "deep"),
      ui("Menus and dialogs", "background", "surface"),
      ui("Under the mouse", "background", "hover"),
      ui("Borders", "background", "border"),
    ],
  },
  {
    title: "App text and signals",
    fields: [
      ui("Text", "text", "text", "deep"),
      ui("Secondary text", "text", "muted", "surface"),
      ui("Highlight", "highlight", "accent", "deep"),
      ui("Success", "palette", "success", "deep"),
      ui("Warning", "palette", "warning", "deep"),
      ui("Error", "palette", "danger", "deep"),
    ],
  },
  {
    title: "Tabs",
    fields: [
      ui("Blue tab", "palette", "tab-blue", "deep"),
      ui("Green tab", "palette", "tab-green", "deep"),
      ui("Yellow tab", "palette", "tab-yellow", "deep"),
      ui("Orange tab", "palette", "tab-orange", "deep"),
      ui("Purple tab", "palette", "tab-purple", "deep"),
      ui("Cyan tab", "palette", "tab-cyan", "deep"),
      ui("Red tab", "palette", "tab-red", "deep"),
      ui("Gray tab", "text", "tab-gray", "deep"),
    ],
  },
  {
    title: "Terminal text",
    fields: [
      inTerminal("Normal text", "text", "foreground"),
      inTerminal("Cursor", "highlight", "cursor", false),
      inTerminal("Letter under the cursor", "background", "cursorAccent", false),
      inTerminal("Selection", "background", "selectionBackground", false),
      {
        id: "terminal.selectionForeground",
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
      inTerminal("Black", "text", "black", false),
      inTerminal("Red", "palette", "red"),
      inTerminal("Green", "palette", "green"),
      inTerminal("Yellow", "palette", "yellow"),
      inTerminal("Blue", "palette", "blue"),
      inTerminal("Magenta", "palette", "magenta"),
      inTerminal("Cyan", "palette", "cyan"),
      inTerminal("White", "text", "white"),
    ],
  },
  {
    title: "Bright terminal colors",
    fields: [
      // Claude Code puts it behind the messages of the user, with its themes of ANSI colors.
      inTerminal("Bright black (your messages in Claude)", "text", "brightBlack", false),
      inTerminal("Bright red", "palette", "brightRed"),
      inTerminal("Bright green", "palette", "brightGreen"),
      inTerminal("Bright yellow", "palette", "brightYellow"),
      inTerminal("Bright blue", "palette", "brightBlue"),
      inTerminal("Bright magenta", "palette", "brightMagenta"),
      inTerminal("Bright cyan", "palette", "brightCyan"),
      inTerminal("Bright white", "text", "brightWhite"),
    ],
  },
];

/** Every color of a theme that can be chosen. */
export const FIELDS = COLOR_GROUPS.flatMap(({ fields }) => fields);

/** The fields of `theme` whose text is hard to read. */
export function hardToRead(theme: Theme): ColorField[] {
  return FIELDS.filter((field) => (fieldContrast(theme, field) ?? TEXT_CONTRAST) < TEXT_CONTRAST);
}

/** The contrast of `field` with what it is read on; null when it is no text. */
export function fieldContrast(theme: Theme, field: ColorField): number | null {
  return field.on === undefined ? null : contrast(field.read(theme), field.on(theme));
}
