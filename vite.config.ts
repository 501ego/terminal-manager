import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/** The minimum contrast of dim text, of which xterm asks only the half. */
const DIM = /minimumContrastRatio\/\(\w+\.isDim\(\)\?2:1\)/;
const INVERTED = /(_applyMinimumContrast\(\w+,\w+,)(\w+)\.foreground(,\w+,\w+,\w+\)\|\|)(\w+)&&/;

/**
 * Corrects the minimum contrast of the terminal drawn as text of xterm 6.0.0 (see `src/rendering.ts`): it compares
 * inverted text of the default color with the wrong color and turns it gray, and leaves some dim text too dark (see
 * `src/dim-text.ts`). Fails when xterm changes that code, to look at whether it still needs this.
 */
const textContrast: Plugin = {
  name: "xterm-text-contrast",
  apply: "build",
  transform(code, id) {
    if (!id.endsWith("@xterm/xterm/lib/xterm.mjs")) return null;
    if (!INVERTED.test(code) || !DIM.test(code)) this.error("the code of xterm changed: check whether its contrast still needs to be corrected");
    return { code: code.replace(INVERTED, "$1($4?$2.background:$2.foreground)$3$4&&").replace(DIM, "minimumContrastRatio"), map: null };
  },
};

/** Vite dev server and build config consumed by the Tauri CLI on port 1420. */
export default defineConfig({
  plugins: [react(), textContrast],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
