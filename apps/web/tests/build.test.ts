import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** Names that appear as text in React, SVG and the licence notice of decimal.js. Nothing is loaded from them. */
const NOT_REQUESTS = ["www.w3.org", "react.dev", "github.com"];

describe("I-UI-09: the built app requests nothing from another host", () => {
  const outDir = mkdtempSync(path.join(tmpdir(), "ozeno-web-"));
  let files: readonly string[] = [];

  beforeAll(async () => {
    // Vitest sets "test", which would bundle the development build of React.
    vi.stubEnv("NODE_ENV", "production");
    await build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "error", build: { outDir, emptyOutDir: true } });
    files = readdirSync(outDir, { recursive: true, encoding: "utf8" });
  }, 60_000);
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(outDir, { recursive: true, force: true });
  });

  it("names no other host in its pages, styles, scripts or images", () => {
    const hosts = new Set<string>();
    for (const file of files.filter((f) => /\.(html|css|js|svg)$/.test(f))) {
      for (const [, host] of readFileSync(path.join(outDir, file), "utf8").matchAll(/(?:https?:)?\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)) {
        hosts.add(host!);
      }
    }
    expect([...hosts].filter((host) => !NOT_REQUESTS.includes(host))).toEqual([]);
  });

  it("I-PHONE-11: the service worker answers no page request and uses no cache", () => {
    const worker = readFileSync(path.join(outDir, "sw.js"), "utf8");
    const listeners = [...worker.matchAll(/addEventListener\(\s*["'](\w+)["']/g)].map(([, name]) => name);
    expect(listeners).toEqual(["push", "notificationclick"]);
    expect(worker).not.toMatch(/\bcaches\b|\bfetch\b|importScripts|indexedDB|onfetch|\bimport\b/);
    // Nothing else registers a worker, and no other file is one.
    const scripts = files.filter((f) => f.endsWith(".js") && f !== "sw.js").map((f) => readFileSync(path.join(outDir, f), "utf8")).join("\n");
    expect(scripts.match(/serviceWorker\.register\([^)]*\)/g)).toEqual([expect.stringMatching(/register\([`"']\/sw\.js[`"']\)/)]);
  });

  it("ships both fonts itself", () => {
    const fonts = files.filter((f) => f.endsWith(".woff2"));
    expect(fonts.some((f) => f.includes("hanken-grotesk"))).toBe(true);
    expect(fonts.some((f) => f.includes("plus-jakarta-sans"))).toBe(true);
  });
});
