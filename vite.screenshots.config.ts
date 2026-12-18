import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import wasm from "vite-plugin-wasm";
import topLevelAwait from "vite-plugin-top-level-await";
import path from "path";
import pkg from "./package.json";

export default defineConfig({
  plugins: [react(), wasm(), topLevelAwait()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      "@tauri-apps/plugin-store": path.resolve(__dirname, "src/mocks/store.ts"),
      "@tauri-apps/api/core": path.resolve(__dirname, "src/mocks/tauri-api.ts"),
      "@tauri-apps/api/event": path.resolve(__dirname, "src/mocks/tauri-api.ts"),
      "@tauri-apps/plugin-dialog": path.resolve(__dirname, "src/mocks/dialog.ts"),
      "@tauri-apps/plugin-fs": path.resolve(__dirname, "src/mocks/fs.ts"),
      "@tauri-apps/plugin-notification": path.resolve(__dirname, "src/mocks/notification.ts"),
      "@tauri-apps/plugin-opener": path.resolve(__dirname, "src/mocks/opener.ts"),
      "@tauri-apps/plugin-clipboard-manager": path.resolve(__dirname, "src/mocks/clipboard-manager.ts"),
    },
  },
  optimizeDeps: {
    include: [
      "react-markdown",
      "remark-gfm",
      "remark-breaks",
      "rehype-sanitize",
    ],
    exclude: [
      "@tauri-apps/api",
      "@tauri-apps/api/core",
      "@tauri-apps/api/event",
      "@tauri-apps/plugin-opener",
      "@tauri-apps/plugin-clipboard-manager",
    ],
  },
  server: {
    port: 5188,
  },
});
