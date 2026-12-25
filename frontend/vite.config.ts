import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", sourcemap: true },
  server: {
    host: "127.0.0.1",
    port: 5173,
    // In development the API runs separately; in the Compose deployment the
    // reverse proxy serves both under one origin, so the app always calls
    // same-origin /api paths and never needs CORS.
    proxy: { "/api": { target: "http://127.0.0.1:8080", changeOrigin: false } },
  },
});
