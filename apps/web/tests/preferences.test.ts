import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const script = readFileSync(new URL("../public/preferences.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

/** Runs the real start-up script against a fake page. */
function start(getItem: (key: string) => string | null): Record<string, string> {
  const dataset: Record<string, string> = {};
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call
  new Function("document", "localStorage", script)({ documentElement: { dataset } }, { getItem });
  return dataset;
}

const DEFAULTS = { theme: "light", density: "default", layout: "side" };

describe("I-UI-10: theme and row height", () => {
  it("uses what was stored", () => {
    const stored: Record<string, string> = { "oz-theme": "dark", "oz-density": "compact" };
    expect(start((key) => stored[key] ?? null)).toEqual({ theme: "dark", density: "compact", layout: "side" });
  });

  it.each([
    ["nothing stored", () => null],
    ["an unknown value", () => "sepia"],
    ["blocked storage", () => { throw new Error("SecurityError"); }],
  ])("falls back to light and 40px with %s", (_name, getItem) => {
    expect(start(getItem)).toEqual(DEFAULTS);
  });

  it("runs before anything is painted, and the page has the same defaults without it", () => {
    expect(html).toMatch(/<html[^>]*data-theme="light"[^>]*data-density="default"[^>]*data-layout="side"/);
    const tag = html.indexOf('<script src="/preferences.js"></script>');
    expect(tag).toBeGreaterThan(0);
    expect(tag).toBeLessThan(html.indexOf("</head>"));
  });
});

describe("I-UI-18: where the menu is", () => {
  it("uses the stored choice", () => {
    expect(start((key) => (key === "oz-layout" ? "top" : null)).layout).toBe("top");
  });

  it.each([
    ["nothing stored", () => null],
    ["an unknown value", () => "command"],
    ["blocked storage", () => { throw new Error("SecurityError"); }],
  ])("is at the side with %s", (_name, getItem) => {
    expect(start(getItem).layout).toBe("side");
  });
});
