import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const MIME: Record<string, string> = {
  ".json": "application/json",
  ".geojson": "application/geo+json",
  ".png": "image/png",
  ".bin": "application/octet-stream",
};

/** Dev only: serve pipeline output (`data/export`) at /data and `shared/` at /shared, without copying it into the build. */
function localData(): Plugin {
  const roots: Record<string, string> = {
    "/data/": resolve(import.meta.dirname, "../data/export"),
    "/shared/": resolve(import.meta.dirname, "../shared"),
  };
  return {
    name: "roofray-local-data",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0];
        const prefix = Object.keys(roots).find((p) => url.startsWith(p));
        if (!prefix) return next();
        const file = join(
          roots[prefix],
          decodeURIComponent(url.slice(prefix.length))
        );
        if (
          !file.startsWith(roots[prefix] + sep) ||
          !existsSync(file) ||
          !statSync(file).isFile()
        ) {
          res.statusCode = 404;
          return res.end("not found");
        }
        res.setHeader(
          "Content-Type",
          MIME[extname(file)] ?? "application/octet-stream"
        );
        res.setHeader("Cache-Control", "no-cache");
        createReadStream(file).pipe(res);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), localData()],
  worker: { format: "es" },
  // src imports shared/assumptions.json and shared/colormaps.json (the contract lives outside web/)
  server: { fs: { allow: [".."] } },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
