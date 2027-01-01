import { describe, expect, it } from "vitest";
import { moneyColumn } from "../src/money";
import { remainingQty } from "../src/quantity";

const money = (minorUnits: string, currency: string, scale = 2) => ({ minorUnits, currency, scale });

describe("moneyColumn", () => {
  it("names a shared currency once, in the heading", () => {
    const column = moneyColumn("Expected", [money("125000", "USD"), undefined]);
    expect(column.head).toBe("Expected, USD");
    expect(column.show(money("125000", "USD"))).toBe("1,250.00");
  });

  it("puts the currency on every amount when they differ", () => {
    const column = moneyColumn("Expected", [money("125000", "USD"), money("1250000", "IDR", 0)]);
    expect(column.head).toBe("Expected");
    expect(column.show(money("1250000", "IDR", 0))).toBe("IDR 1,250,000");
  });
});

describe("remainingQty", () => {
  it("subtracts exactly and gives null when nothing remains", () => {
    expect(remainingQty("10", "0")).toBe("10");
    expect(remainingQty("0.3", "0.1")).toBe("0.2");
    expect(remainingQty("9007199254740993", "0.000001")).toBe("9007199254740992.999999");
    expect(remainingQty("10", "10.000000")).toBeNull();
    expect(remainingQty("1", "2")).toBeNull();
    expect(() => remainingQty("1e3", "0")).toThrow("Invalid quantity");
  });
});
