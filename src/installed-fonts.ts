import { FONT_FAMILIES, type FontFamily } from "./settings";

const SAMPLE = "mmmmmmmmmmlli10OQ@";
const FALLBACKS = ["monospace", "serif", "sans-serif"];

/**
 * The `FONT_FAMILIES` installed on this machine, in order: text in a missing family is as wide as in each fallback.
 * `measure` returns the width of the sample text in a CSS `font`.
 */
export function installedFonts(measure: (font: string) => number = canvasMeasure()): FontFamily[] {
  const widths = FALLBACKS.map((fallback) => measure(`72px ${fallback}`));
  return FONT_FAMILIES.filter((family) =>
    FALLBACKS.some((fallback, index) => measure(`72px '${family}', ${fallback}`) !== widths[index]),
  );
}

function canvasMeasure(): (font: string) => number {
  const context = document.createElement("canvas").getContext("2d");
  return (font) => {
    if (context === null) return 0;
    context.font = font;
    return context.measureText(SAMPLE).width;
  };
}
