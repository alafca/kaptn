// The phone page (phone.html): a build of its own, into dist-phone, which the daemon serves to paired
// devices (kaptn/build.rs, remote.rs). Paths are relative: it's served at the door's root.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "./",
  publicDir: "phone-public",
  build: { outDir: "dist-phone", emptyOutDir: true, chunkSizeWarningLimit: 1500, rollupOptions: { input: "phone.html" } },
});
