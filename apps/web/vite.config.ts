import { DEV_PROXIED_PATH_PREFIXES } from "@starter/shared/devProxy";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const port = Number(process.env.PORT ?? 5733);
const host = process.env.STARTER_DEV_WEB_HOST || process.env.HOST || "127.0.0.1";
const backendOrigin = `http://127.0.0.1:${process.env.STARTER_PORT ?? 3773}`;

export default defineConfig({
  plugins: [tanstackRouter({ autoCodeSplitting: true }), react({ compiler: true }), tailwindcss()],
  resolve: {
    tsconfigPaths: true,
    dedupe: ["react", "react-dom"],
  },
  server: {
    host,
    port,
    strictPort: true,
    // The desktop dev renderer loads from a custom scheme, so the HMR client cannot derive the socket from its origin.
    hmr: { protocol: "ws", host, port, clientPort: port },
    proxy: Object.fromEntries(
      DEV_PROXIED_PATH_PREFIXES.map((prefix) => [
        prefix,
        {
          target: backendOrigin,
          // The server compares cookie Origin checks against the URL the client used.
          changeOrigin: false,
          ...(prefix === "/ws" || prefix === "/api" ? { ws: true } : {}),
        },
      ]),
    ),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    manifest: true,
  },
});
