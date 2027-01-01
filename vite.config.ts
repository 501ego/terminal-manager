import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { correctContrast } from "./xterm-contrast.ts";

const textContrast: Plugin = {
  name: "xterm-text-contrast",
  apply: (_, { command, mode }) => command === "build" || mode === "test",
  transform(code, id) {
    const corrected = correctContrast(code, id);
    return corrected === null ? null : { code: corrected, map: null };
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
  // The tests run the same xterm as the app, corrected too.
  test: {
    alias: [{ find: /^@xterm\/xterm$/, replacement: "@xterm/xterm/lib/xterm.mjs" }],
    server: { deps: { inline: [/@xterm\/xterm/] } },
  },
});
