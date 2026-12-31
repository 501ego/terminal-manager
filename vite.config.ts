import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const INVERTED = /(_applyMinimumContrast\(\w+,\w+,)(\w+)\.foreground(,\w+,\w+,\w+\)\|\|)(\w+)&&/;

/**
 * Corrects the terminal drawn as text of xterm 6.0.0 (see `src/rendering.ts`): with a minimum contrast, it compares
 * inverted text of the default color with the wrong color and turns it gray. Fails when xterm changes that code, to look
 * at whether it still needs this.
 */
const invertedText: Plugin = {
  name: "xterm-inverted-text",
  apply: "build",
  transform(code, id) {
    if (!id.endsWith("@xterm/xterm/lib/xterm.mjs")) return null;
    if (!INVERTED.test(code)) this.error("the code of xterm changed: check whether it still turns inverted text gray");
    return { code: code.replace(INVERTED, "$1($4?$2.background:$2.foreground)$3$4&&"), map: null };
  },
};

/** Vite dev server and build config consumed by the Tauri CLI on port 1420. */
export default defineConfig({
  plugins: [react(), invertedText],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
