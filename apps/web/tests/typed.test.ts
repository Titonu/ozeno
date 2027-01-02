import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api";
import { pricedFigures, readPricedLine } from "../src/screens/documentLines";
import { Typed, typedAmount, typedQuantity } from "../src/typed";

describe("what people type", () => {
  it("becomes exact minor units, whatever the currency's decimals", () => {
    expect(["1,200.50", "1200.5", " 0.01 ", "1,234,567", "007"].map((text) => typedAmount(text, 2))).toEqual(["120050", "120050", "1", "123456700", "700"]);
    expect(typedAmount("99,999,999,999,999.99", 2)).toBe("9999999999999999");
    expect([typedAmount("1500", 0), typedAmount("1500.5", 0)]).toEqual(["1500", null]);
  });

  it("is refused when it could mean something else", () => {
    for (const text of ["", "1,50", "1.200,50", "1,2345", "-5", "+5", "1e3", "12.345", "0x10", ".5", "5.", "1 000", "\u0661"]) {
      expect([text, typedAmount(text, 2)]).toEqual([text, null]);
    }
    expect(["0", "0.000000", "1.1234567", "999999999999999"].map(typedQuantity)).toEqual([null, null, null, null]);
    expect(typedQuantity("1,000.25")).toBe("1000.25");
  });

  it("is marked wrong field by field, before anything is sent", () => {
    const typed = new Typed(2);
    readPricedLine(typed, { quantity: "x", unitPriceMinor: "5", taxRateBps: "101" }, 3);
    typed.amount("amountMinor", "0", true);
    const check = () => typed.check();
    expect(check).toThrow(ApiError);
    try {
      check();
    } catch (error) {
      expect(Object.keys((error as ApiError).fields)).toEqual(["lines.3.quantity", "lines.3.taxRateBps", "amountMinor"]);
    }
  });
});

it("adds up lines by the rule the server posts with: round each line, then its tax", () => {
  const line = (quantity: string, unitPriceMinor: string, discountBps: string, taxRateBps: string) => ({ quantity, unitPriceMinor, discountBps, taxRateBps });
  const lines = [line("2", "9,000.00", "10", "11"), line("0.333333", "0.10", "", "10"), line("3", "", "", "0")];
  const figures = pricedFigures(lines, 2);
  expect(lines.map(figures.ofLine)).toEqual(["16,200.00", "0.03", ""]);
  expect(figures.totals).toEqual([
    ["Before tax", "16,200.03"],
    ["Tax", "1,782.00"],
    ["Total", "17,982.03"],
  ]);
});
