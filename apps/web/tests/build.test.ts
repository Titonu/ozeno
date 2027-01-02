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

  it("ships both fonts itself", () => {
    const fonts = files.filter((f) => f.endsWith(".woff2"));
    expect(fonts.some((f) => f.includes("hanken-grotesk"))).toBe(true);
    expect(fonts.some((f) => f.includes("plus-jakarta-sans"))).toBe(true);
  });
});
