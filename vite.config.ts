import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/** Vite dev server and build config consumed by the Tauri CLI on port 1420. */
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
