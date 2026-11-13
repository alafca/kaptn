import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],
  // The dev edition (KAPTN_DEV_EDITION set when it's built): the unpolished features too. The public
  // one leaves them out (their code is dropped from the bundle as unreachable).
  define: { __KAPTN_DEV__: JSON.stringify(!!process.env.KAPTN_DEV_EDITION) },
  // The window loads from disk, not a network: one ~800 kB chunk (xterm, React) costs a few ms of
  // parsing. The orchestrator loads apart (App.tsx).
  build: { chunkSizeWarningLimit: 1000 },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
