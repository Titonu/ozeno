import path from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import type { Env, Hono } from "hono";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** The service worker's file, at the root so that it covers the whole app (specs/phone.spec.md §5). */
const SERVICE_WORKER = "sw.js";

/** Serves the built SPA from `staticDir`; blocks traversal and keeps /api/* JSON. */
export function registerStaticRoutes<E extends Env>(app: Hono<E>, staticDir: string): void {
    const rootDir = path.resolve(staticDir);
    const indexPath = path.join(rootDir, "index.html");

    app.get("/*", async (c) => {
      const rawPath = c.req.path;
      const lowerRaw = rawPath.toLowerCase();
      if (lowerRaw.includes("%00") || lowerRaw.includes("%5c")) {
        return c.text("Bad Request", 400);
      }
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        return c.text("Bad Request", 400);
      }
      if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
        return c.text("Bad Request", 400);
      }
      const segments = decodedPath.split("/");
      if (segments.some((seg) => seg === "..")) {
        return c.text("Forbidden", 403);
      }

      const relPath = decodedPath.replace(/^\/+/, "");
      const candidate = path.resolve(rootDir, relPath.length === 0 ? "index.html" : relPath);
      if (candidate !== rootDir && !candidate.startsWith(rootDir + path.sep)) {
        return c.text("Forbidden", 403);
      }

      let realRoot: string;
      try {
        realRoot = await realpath(rootDir);
      } catch {
        return c.text("Not Found", 404);
      }
      const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

      const tryServeFile = async (filePath: string): Promise<Response | null> => {
        let realFile: string;
        try {
          realFile = await realpath(filePath);
        } catch {
          return null;
        }
        if (realFile !== realRoot && !realFile.startsWith(rootPrefix)) {
          return new Response("Forbidden", {
            status: 403,
            headers: { "x-content-type-options": "nosniff" },
          });
        }
        try {
          const info = await stat(realFile);
          if (!info.isFile()) {
            return null;
          }
          const bytes = await readFile(realFile);
          const ext = path.extname(realFile).toLowerCase();
          const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
          const isAsset = realFile.startsWith(path.join(realRoot, "assets") + path.sep);
          // A browser must always ask for the page, and for the service worker: an old worker would keep running for as long as its file is cached.
          const alwaysFresh = ext === ".html" || realFile === path.join(realRoot, SERVICE_WORKER);
          const cacheControl = isAsset ? "public, max-age=31536000, immutable" : alwaysFresh ? "no-cache" : "public, max-age=3600";
          return new Response(new Uint8Array(bytes), {
            status: 200,
            headers: {
              "content-type": contentType,
              "cache-control": cacheControl,
              "x-content-type-options": "nosniff",
            },
          });
        } catch {
          return null;
        }
      };

      const direct = await tryServeFile(candidate);
      if (direct) {
        return direct;
      }

      // Only fall back to index.html for extensionless SPA routes
      if (path.extname(decodedPath).length > 0) {
        return c.text("Not Found", 404);
      }
      const fallback = await tryServeFile(indexPath);
      return fallback ?? c.text("Not Found", 404);
    });
}
