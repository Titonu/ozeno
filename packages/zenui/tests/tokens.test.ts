import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface TokenNode {
  readonly $value?: string;
  readonly [key: string]: TokenNode | string | undefined;
}

const read = (name: string) => readFileSync(new URL(`../tokens/${name}`, import.meta.url), "utf8");
const json = JSON.parse(read("ozeno-tokens.dtcg.json")) as Record<"color" | "shadow" | "base", TokenNode>;
const css = read("ozeno-tokens.css");

/** `{ a: { b: { $value } } }` becomes `{ "--oz-a-b": value }`. */
function flatten(node: TokenNode, path: readonly string[] = []): Record<string, string> {
  if (node.$value !== undefined) {
    return { [`--oz-${path.join("-")}`]: node.$value };
  }
  return Object.assign(
    {},
    ...Object.entries(node).map(([key, child]) => (typeof child === "object" ? flatten(child, [...path, key]) : {})),
  ) as Record<string, string>;
}

function cssBlock(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  expect(start, `no "${selector}" block`).toBeGreaterThanOrEqual(0);
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/(--oz-[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

const themed = (theme: "light" | "dark") => ({
  ...flatten(json.color[theme] as TokenNode),
  ...flatten(json.shadow[theme] as TokenNode),
});

describe("I-UI-08: the CSS and JSON token files hold the same values", () => {
  it("in both themes and in the shared block", () => {
    expect(cssBlock(':root,\n[data-theme="light"]')).toEqual(themed("light"));
    expect(cssBlock('\n[data-theme="dark"]')).toEqual(themed("dark"));
    expect(cssBlock("/* Shared */\n:root")).toEqual(flatten(json.base));
  });
});

function luminance(hex: string): number {
  const channel = (at: number) => {
    const v = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const GROUNDS = ["canvas", "surface", "sunken"];
const STATES = ["truth", "agent", "attention", "stop"];
const pair = (mark: string, ground: string) => [mark, ground] as const;
const TEXT_PAIRS = [
  ...["ink", "muted", ...STATES].flatMap((text) => GROUNDS.map((ground) => pair(text, ground))),
  ...STATES.flatMap((state) => [pair(state, `${state}-tint`), pair("ink", `${state}-tint`)]),
  pair("on-ink", "ink"),
];
const MARK_PAIRS = [
  ...GROUNDS.map((ground) => pair("edge", ground)),
  ...[1, 2, 3, 4].flatMap((n) => [pair(`chart-${n}`, "surface"), pair("on-chart", `chart-${n}`)]),
];

describe.each(["light", "dark"] as const)("I-UI-05: contrast in the %s theme", (theme) => {
  const tokens = themed(theme);
  const ratio = (a: string, b: string) => contrast(tokens[`--oz-${a}`]!, tokens[`--oz-${b}`]!);

  it.each(TEXT_PAIRS)("%s text on %s is at least 4.5:1", (a, b) => {
    expect(ratio(a, b)).toBeGreaterThanOrEqual(4.5);
  });
  it.each(MARK_PAIRS)("%s against %s is at least 3:1", (a, b) => {
    expect(ratio(a, b)).toBeGreaterThanOrEqual(3);
  });
});
