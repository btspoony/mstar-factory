import { defineConfig } from "vite";

// Tauri expects a fixed dev port; 1420 is the Tauri convention.
export default defineConfig({
  server: { port: 1420, strictPort: true },
  clearScreen: false,
});
