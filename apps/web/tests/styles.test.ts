import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim(), body: m[2]! }));
const COLOUR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|color|color-mix)\(/i;

describe("I-UI-06: Jade and Indigo each mean one thing", () => {
  it.each([
    ["--oz-truth", /^\.oz-(state|notice)--posted$/],
    ["--oz-agent", /^\.oz-((state|notice)--)?proposed$/],
  ])("%s is used only by its own state", (token, allowed) => {
    const users = rules.filter((rule) => rule.body.includes(token)).flatMap((rule) => rule.selector.split(/,\s*/));
    expect(users.length).toBeGreaterThan(0);
    for (const selector of users) {
      expect(selector).toMatch(allowed);
    }
  });

  it("has no colour outside the tokens", () => {
    for (const { selector, body } of rules) {
      expect(body, selector).not.toMatch(COLOUR);
    }
  });

  it("uses only tokens that exist", () => {
    const tokens = read("../../../packages/zenui/tokens/ozeno-tokens.css");
    for (const [, name] of css.matchAll(/var\((--oz-[\w-]+)/g)) {
      expect(tokens).toContain(`${name}:`);
    }
  });

  it("keeps both colours and raw colours out of the components", () => {
    const files = readdirSync(new URL("../src", import.meta.url), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const source = read(`../src/${file}`);
      expect(source, file).not.toMatch(/--oz-(truth|agent)/);
      expect(source, file).not.toMatch(/["'`]#[0-9a-f]{6}\b/i);
    }
  });
});
