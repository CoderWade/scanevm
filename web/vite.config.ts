import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

declare const process: { env: Record<string, string | undefined> };

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: process.env.SCANEVM_DEV_API || "http://127.0.0.1:8100",
        changeOrigin: false,
      },
    },
  },
  build: {
    target: "es2020",
    sourcemap: false,
    cssCodeSplit: true,
  },
});
