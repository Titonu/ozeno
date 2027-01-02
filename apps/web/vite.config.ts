import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    // Small files stay files. Built in as data: addresses, the fonts would be refused by the server's content policy.
    assetsInlineLimit: 0,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:4000",
        changeOrigin: true,
      },
      "/mcp": {
        target: "http://localhost:4000",
        changeOrigin: true,
      },
    },
  },
});
