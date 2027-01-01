/**
 * Changes in the built code of xterm 6.0.0 so that `minimumContrastRatio` holds for every text. Each one is a pattern and
 * what takes its place.
 */

/**
 * Text joined to the cells before it takes their color, and the minimum leaves out the ones drawn as a background, such as
 * the border of a table: a text does not join them.
 */
const JOINED = /(\w+)(\.fg===\w+\)&&)(.{0,120}?isInvisible\(\)\?)(\w+)\+=/;
const IS_BACKGROUND = /minimumContrastRatio===1\|\|([\w$]+)\(/;

/** The minimum of an inverted text of the default color is measured with the color of the background. */
const INVERTED = /(_applyMinimumContrast\(\w+,\w+,)(\w+)\.foreground(,\w+,\w+,\w+\)\|\|)(\w+)&&/;

/** A dim text is asked half of the minimum, before it is dimmed: it is dimmed on its own background, and then asked for all of it. */
const DIM = /(\w+)=([\w.]+\.minimumContrastRatio)\/\((\w+)\.isDim\(\)\?2:1\);(\w+)=(\w+)\.ensureContrastRatio\((\w+\|\|\w+),(\w+\|\|\w+),\1\)/;
const DIM_IN_WEBGL = /(\w+)=(\w+)\.ensureContrastRatio\((\w+),(\w+),([\w.]+\.minimumContrastRatio)\/\((\w+)\?2:1\)\)/;

/** Another minimum forgets the colors of the plain texts alone. */
const FORGET = "()=>this._contrastCache.clear()";

const changed = (pattern: RegExp | string): Error => new Error(`the code of xterm changed: check whether its contrast still needs ${pattern}`);

function corrected(code: string, pattern: RegExp | string, place: string | ((...parts: string[]) => string)): string {
  const next = code.replace(pattern, place as string);
  if (next === code) throw changed(pattern);
  return next;
}

/** `code`, the built module `id`, with its contrast corrected; null for a module that needs nothing. Fails when xterm changes that code. */
export function correctContrast(code: string, id: string): string | null {
  if (id.endsWith("@xterm/addon-webgl/lib/addon-webgl.mjs")) {
    return corrected(code, DIM_IN_WEBGL, "$$dim=$6?$2.blend($3,$4&0xffffff00|128):void 0,$1=$2.ensureContrastRatio($3,$$dim??$4,$5)??$$dim");
  }
  if (!id.endsWith("@xterm/xterm/lib/xterm.mjs")) return null;
  const isBackground = IS_BACKGROUND.exec(code)?.[1];
  if (isBackground === undefined) throw changed(IS_BACKGROUND);
  const joined = corrected(code, JOINED, (_, cell, sameColor, rest, text) => `${cell}${sameColor}${isBackground}(${text}.charCodeAt(0))===${isBackground}(${cell}.getCode())&&${rest}${text}+=`);
  const inverted = corrected(joined, INVERTED, "$1($4?$2.background:$2.foreground)$3$4&&");
  const dim = corrected(inverted, DIM, "$1=$2,$$dim=$3.isDim()?$5.blend($6,$5.multiplyOpacity($7,.5)):void 0;$4=$5.ensureContrastRatio($6,$$dim??($7),$1)??$$dim");
  return corrected(dim, FORGET, "()=>{this._contrastCache.clear();this._halfContrastCache.clear()}");
}
