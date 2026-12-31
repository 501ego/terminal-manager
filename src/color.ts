/** Lightness (0 to 1), chroma and hue (degrees) in OKLCH, where equal steps look equal to the eye. */
export type Lch = readonly [lightness: number, chroma: number, hue: number];

const LIGHTNESS_STEP = 0.01;
/** More than any color of a screen has. */
const CHROMA_MOST = 0.4;
const CHROMA_TRIES = 12;
/** The luminance from which black text reads better than white. */
const MID_LUMINANCE = 0.18;

const toLinear = (channel: number): number => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
const toGamma = (channel: number): number => (channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055);
const clamp = (value: number): number => Math.min(1, Math.max(0, value));

/** `text` as `#RRGGBB`, with or without its `#` and also from three digits; null when it is no color. */
export function parseHex(text: string): string | null {
  const digits = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(text.trim())?.[1];
  if (digits === undefined) return null;
  return `#${digits.length === 3 ? digits.replace(/./g, "$&$&") : digits}`.toUpperCase();
}

/** Red, green and blue of `#RRGGBB`, from 0 to 255. */
export function channels(hex: string): number[] {
  return [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
}

/** The color `#RRGGBB` with those channels, from 0 to 255. */
export function hexOf(rgb: readonly number[]): string {
  return `#${rgb.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
}

const linearRgb = (hex: string): number[] => channels(hex).map((channel) => toLinear(channel / 255));

/** Of a color `#RRGGBB`. */
export function toLch(hex: string): Lch {
  const [r, g, b] = linearRgb(hex);
  // The matrices of OKLab: https://bottosson.github.io/posts/oklab/
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [lightness, Math.hypot(a, bb), ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360];
}

function lchToLinear([lightness, chroma, hue]: Lch): number[] {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const isShown = (lch: Lch): boolean => lchToLinear(lch).every((channel) => channel > -0.0005 && channel < 1.0005);

/** The most chroma a screen shows at that lightness and hue. */
export function maxChroma(lightness: number, hue: number): number {
  let [shown, tooMuch] = [0, CHROMA_MOST];
  for (let tries = 0; tries < CHROMA_TRIES; tries++) {
    const half = (shown + tooMuch) / 2;
    if (isShown([lightness, half, hue])) shown = half;
    else tooMuch = half;
  }
  return shown;
}

/** `lch` as `#RRGGBB`. One no screen can show loses chroma, never lightness or hue. */
export function toHex([lightness, chroma, hue]: Lch): string {
  const light = clamp(lightness);
  const shown = isShown([light, chroma, hue]) ? chroma : maxChroma(light, hue);
  return hexOf(lchToLinear([light, shown, hue]).map((channel) => toGamma(clamp(channel)) * 255));
}

/** Hue (degrees), strength and light (0 to 1): the color as a point on a square, for choosing it by hand. */
export type Hsv = readonly [hue: number, strength: number, light: number];

/** Of a color `#RRGGBB`; the hue of a grey is 0. */
export function toHsv(hex: string): Hsv {
  const [r, g, b] = channels(hex).map((channel) => channel / 255);
  const light = Math.max(r, g, b);
  const range = light - Math.min(r, g, b);
  if (range === 0) return [0, 0, light];
  const sector = light === r ? (g - b) / range : light === g ? 2 + (b - r) / range : 4 + (r - g) / range;
  return [(sector * 60 + 360) % 360, range / light, light];
}

export function fromHsv([hue, strength, light]: Hsv): string {
  const channel = (offset: number): number => {
    const sector = (offset + hue / 60) % 6;
    return 255 * light * (1 - strength * Math.max(0, Math.min(sector, 4 - sector, 1)));
  };
  return hexOf([channel(5), channel(3), channel(1)]);
}

/** `color` over `back`, of which it lets the rest of `strength` through. */
export function mix(color: string, back: string, strength: number): string {
  const under = channels(back);
  return hexOf(channels(color).map((channel, at) => channel * strength + under[at] * (1 - strength)));
}

function luminance(hex: string): number {
  const [r, g, b] = linearRgb(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function isDark(hex: string): boolean {
  return luminance(hex) < MID_LUMINANCE;
}

/** The contrast ratio of WCAG between two colors, from 1 to 21. */
export function contrast(a: string, b: string): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

/** `color` if it reads on `back` with the contrast `least`; else the nearest lightness that does, or white or black. */
export function readable(color: string, back: string, least: number): string {
  if (contrast(color, back) >= least) return color;
  const [from, chroma, hue] = toLch(color);
  const step = isDark(back) ? LIGHTNESS_STEP : -LIGHTNESS_STEP;
  let shown = color;
  for (let lightness = from + step; lightness > 0 && lightness < 1; lightness += step) {
    shown = toHex([lightness, chroma, hue]);
    if (contrast(shown, back) >= least) return shown;
  }
  return isDark(back) ? "#FFFFFF" : "#000000";
}
