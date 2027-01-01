import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ICONS = new URL("../public/brand/app-icons/", import.meta.url);
const css = readFileSync(new URL("../../../packages/zenui/tokens/ozeno-tokens.css", import.meta.url), "utf8");

/** The tile colour shows the kind of work (specs/zenui-v2.spec.md, section 8). */
const TILES: Readonly<Record<string, readonly string[]>> = {
  "chart-1": ["accounting", "expenses", "subscriptions"],
  "chart-2": ["inventory", "purchase", "mrp-quality"],
  "chart-3": ["crm-sales", "pos-commerce", "desk"],
  "chart-4": ["hr-payroll", "projects"],
  ink: ["agents", "flow", "hub", "pulse", "studio"],
};
const APPS = Object.entries(TILES).flatMap(([tile, apps]) => apps.map((app) => ({ app, tile })));
const names = APPS.map(({ app }) => app);

/** A token's value; the light block comes first in the file, the dark one second. */
function token(name: string, theme: "light" | "dark"): string {
  const values = [...css.matchAll(new RegExp(`--oz-${name}:\\s*(#[0-9A-F]{6});`, "gi"))].map((match) => match[1]!.toUpperCase());
  expect(values, name).toHaveLength(2);
  return values[theme === "light" ? 0 : 1]!;
}

/** Every colour that is painted: a mask's black and white only cut the shape. */
function paints(svg: string): string[] {
  const visible = svg.replace(/<mask[\s\S]*?<\/mask>/g, "");
  return [...visible.matchAll(/(?:fill|stroke)="([^"]+)"/g)].map((match) => match[1]!.toUpperCase());
}

const read = (path: string) => readFileSync(new URL(path, ICONS), "utf8");

describe("app icons", () => {
  it("has the 16 apps in light, dark and glyph, and nothing else", () => {
    const files = (folder: string) => readdirSync(new URL(folder, ICONS)).sort();
    expect(names).toHaveLength(16);
    expect(files("light")).toEqual(names.map((app) => `ozeno-${app}.svg`).sort());
    expect(files("dark")).toEqual(files("light"));
    expect(files("glyph")).toEqual(names.map((app) => `ozeno-${app}-glyph.svg`).sort());
  });

  it.each(APPS)("$app is one flat shape on a $tile tile", ({ app, tile }) => {
    for (const theme of ["light", "dark"] as const) {
      expect(paints(read(`${theme}/ozeno-${app}.svg`)), theme).toEqual([token(tile, theme), token("on-chart", theme)]);
    }
    expect(paints(read(`glyph/ozeno-${app}-glyph.svg`))).toEqual([token("ink", "light")]);
  });

  it.each(APPS)("$app has no gradient, script or outside link, and is named", ({ app }) => {
    for (const path of [`light/ozeno-${app}.svg`, `dark/ozeno-${app}.svg`, `glyph/ozeno-${app}-glyph.svg`]) {
      const svg = read(path);
      expect(svg, path).not.toMatch(/gradient|filter|opacity|<script|<style|<image|<use|href|\son\w+=/i);
      expect(svg, path).toMatch(/<title>[^<]+<\/title>/);
    }
  });
});
