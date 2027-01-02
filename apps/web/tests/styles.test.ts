import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOP_BAR_FROM } from "../src/preferences";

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

describe("I-UI-15: a row action is underlined text", () => {
  const body = (selector: string) => rules.filter((rule) => rule.selector.split(/,\s*/).includes(selector)).map((rule) => rule.body).join(";");

  it("has an underline at rest, and no box", () => {
    expect(body(".oz-act")).toMatch(/text-decoration:\s*underline/);
    expect(body(".oz-act")).toMatch(/border:\s*0\b/);
    expect(body(".oz-act")).toMatch(/background:\s*(none|transparent)/);
    for (const rule of rules.filter((rule) => /\.oz-act\b/.test(rule.selector))) {
      expect(rule.body, rule.selector).not.toMatch(/text-decoration:\s*none|border(-\w+)?:\s*[1-9]/);
    }
  });
});

/** The rules inside one `@media` block, found by its exact condition. */
function inside(condition: string): { selector: string; body: string }[] {
  const start = css.indexOf(`@media ${condition} {`);
  expect(start, condition).toBeGreaterThanOrEqual(0);
  let depth = 0;
  let end = start;
  for (let at = css.indexOf("{", start); at < css.length; at += 1) {
    depth += css[at] === "{" ? 1 : css[at] === "}" ? -1 : 0;
    if (depth === 0) {
      end = at;
      break;
    }
  }
  const block = css.slice(css.indexOf("{", start) + 1, end);
  return [...block.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim().replace(/\s+/g, " "), body: m[2]!.trim().replace(/\s+/g, " ") }));
}
const TOP = '[data-layout="top"]';
const wide = inside("(min-width: 1280px)");
const between = inside("(min-width: 901px) and (max-width: 1279px)");
const small = inside("(max-width: 900px)");

describe("I-UI-16: a layout moves the menu and nothing else", () => {
  it("hides and reorders no page", () => {
    const layoutRules = rules.filter((rule) => rule.selector.includes("data-layout"));
    expect(layoutRules.length).toBeGreaterThan(5);
    for (const rule of layoutRules.filter((rule) => /\.oz-(nav|menu|menu-group)\b/.test(rule.selector))) {
      expect(rule.body, rule.selector).not.toMatch(/display:\s*none|(^|[;\s])order:|visibility|row-reverse|column-reverse/);
    }
  });
});

describe("I-UI-19: the top bar", () => {
  it("shows its pages in a row only from 1280px", () => {
    const row = (list: { selector: string; body: string }[]) => list.filter((rule) => rule.selector.includes(`${TOP} .oz-menu`) && /flex-direction:\s*row/.test(rule.body));
    expect(row(wide)).toHaveLength(1);
    expect(row(rules)).toHaveLength(1);
    expect(wide.every((rule) => rule.selector.split(/,\s*/).every((part) => part.startsWith(TOP)))).toBe(true);
  });

  it("caps the account button at 180px", () => {
    const button = wide.find((rule) => rule.selector === `${TOP} .oz-account .oz-account-toggle`);
    expect(button?.body).toMatch(/max-width:\s*180px/);
  });

  it("is the closed Menu bar of small screens between 901 and 1279px", () => {
    const bar = small.filter((rule) => /^\.oz-(app|side|nav|account|main)\b/.test(rule.selector));
    expect(bar.length).toBeGreaterThan(8);
    for (const rule of bar) {
      const same = between.find((other) => other.selector === rule.selector.split(/,\s*/).map((part) => `${TOP} ${part}`).join(", "));
      expect(same?.body, rule.selector).toBe(rule.body);
    }
    expect(between).toHaveLength(bar.length);
  });

  it("stays at the top, and never leaves a focused heading under it", () => {
    const bar = wide.find((rule) => rule.selector === `${TOP} .oz-side`)?.body ?? "";
    expect(bar).toMatch(/height:\s*56px/);
    expect(bar).not.toMatch(/position:/);
    expect(rules.find((rule) => rule.selector === ".oz-side")?.body).toMatch(/position:\s*sticky;\s*top:\s*0/);
    const padding = /scroll-padding-top:\s*(\d+)px/.exec(wide.find((rule) => rule.selector === TOP)?.body ?? "");
    expect(Number(padding?.[1])).toBeGreaterThanOrEqual(56);
  });

  it("marks the current page with an ink line, not with colour alone", () => {
    expect(wide.find((rule) => rule.selector === `${TOP} .oz-nav[aria-current]`)?.body).toMatch(/box-shadow:\s*inset 0 -2px 0 var\(--oz-ink\)/);
  });

  it("uses the width the app uses", () => {
    expect(TOP_BAR_FROM).toBe(1280);
  });
});

describe("where the Trail sits (specs/record-page.spec.md §4)", () => {
  const BESIDE = "display: grid; grid-template-columns: minmax(0, 1fr) 340px; align-items: start;";
  const sets = (found: readonly { selector: string; body: string }[], selector: string) => found.filter((rule) => rule.selector === selector).map((rule) => rule.body);

  it("is under the record unless a wider screen says otherwise", () => {
    const outside = rules.filter((rule) => rule.selector.split(/,\s*/).includes(".oz-record"));
    expect(outside.map((rule) => rule.body.replace(/\s+/g, " ").trim())).toContain("display: flex; flex-direction: column; gap: var(--oz-space-8); min-width: 0;");
    expect(sets(between, ".oz-record")).toEqual([]);
    expect(sets(small, ".oz-record")).toEqual([]);
  });

  it("is beside the record from 1440px with the menu at the side, and from 1280px with the menu at the top", () => {
    expect(sets(inside("(min-width: 1440px)"), ".oz-record")).toEqual([BESIDE]);
    expect(sets(wide, `${TOP} .oz-record`)).toEqual([BESIDE]);
    // The side layout gets no such rule at 1280px.
    expect(sets(wide, ".oz-record")).toEqual([]);
  });
});
