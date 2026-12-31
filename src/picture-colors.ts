import { isDark, toHex, toLch } from "./color";
import { highlightOf, withBackground, type Choice, type Choices } from "./theme-maker";
import type { Theme } from "./themes";

/** Enough points for the colors that count, and few enough to read at once. */
const SAMPLE_PX = 96;
const COLORS = 6;
const HUE_SECTORS = 18;
const LIGHT_BANDS = 5;
/** Under this chroma a color looks grey. */
const GREY = 0.03;

/** What a picture gives a theme: its main colors, the most striking first, and the hue that fills most of it. */
export interface PictureColors {
  colors: string[];
  hue: number;
}

/** Reads the pixels `rgba` of a picture. */
export function mainColors(rgba: Uint8ClampedArray): PictureColors {
  const bins = new Map<string, { count: number; r: number; g: number; b: number }>();
  const hueWeight = new Array<number>(HUE_SECTORS).fill(0);
  const hexOf = (channels: readonly number[]): string => `#${channels.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;
  for (let at = 0; at < rgba.length; at += 4) {
    if (rgba[at + 3] < 128) continue;
    const [r, g, b] = [rgba[at], rgba[at + 1], rgba[at + 2]];
    const [lightness, chroma, hue] = toLch(hexOf([r, g, b]));
    const sector = Math.floor((hue / 360) * HUE_SECTORS) % HUE_SECTORS;
    hueWeight[sector] += chroma;
    const key = `${chroma < GREY ? "grey" : sector} ${Math.floor(lightness * LIGHT_BANDS)}`;
    const bin = bins.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bins.set(key, { count: bin.count + 1, r: bin.r + r, g: bin.g + g, b: bin.b + b });
  }
  const colors = [...bins.values()]
    .map(({ count, r, g, b }) => {
      const hex = hexOf([r / count, g / count, b / count]).toUpperCase();
      // A small strong color catches the eye more than a large dull one.
      return { hex, strength: Math.sqrt(count) * (toLch(hex)[1] + 0.005) };
    })
    .sort((a, b) => b.strength - a.strength)
    .slice(0, COLORS)
    .map(({ hex }) => hex);
  return { colors, hue: ((hueWeight.indexOf(Math.max(...hueWeight)) + 0.5) * 360) / HUE_SECTORS };
}

/** The main colors of the picture in `file`; rejects when it holds none. */
export async function pictureColors(file: Blob): Promise<PictureColors> {
  const picture = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  canvas.width = SAMPLE_PX;
  canvas.height = SAMPLE_PX;
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("no canvas to read the picture");
  context.drawImage(picture, 0, 0, SAMPLE_PX, SAMPLE_PX);
  picture.close();
  const found = mainColors(context.getImageData(0, 0, SAMPLE_PX, SAMPLE_PX).data);
  if (found.colors.length === 0) throw new Error("the picture is empty");
  return found;
}

/** `theme` in the colors of a picture: its background, highlight and palette, dark or light as it was. `choices` has its highlights first. */
export function withPicture(theme: Theme, { colors, hue }: PictureColors, choices: Choices): Theme {
  const named = (from: readonly Choice[], id: string): Choice => from.find((choice) => choice.id === id) ?? from[0];
  // The background takes the hue of the highlight, so it goes first with the one of the picture.
  const tinted = highlightOf(toHex([0.7, 0.1, hue])).apply(theme);
  const ground = withBackground(tinted, named(choices.backgrounds, isDark(theme.ui.bg) ? "dark" : "light"), choices);
  const chroma = toLch(colors[0])[1];
  return named(choices.palettes, chroma > 0.15 ? "vivid" : chroma > 0.08 ? "soft" : "pastel").apply(choices.highlights[0].apply(ground));
}
