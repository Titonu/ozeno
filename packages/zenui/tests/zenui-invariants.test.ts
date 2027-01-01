import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { formatAmount, formatBps, formatMinorUnits, getGridDensityHeightPx } from "../src/index.js";

describe("I-UI-01: Zero-Float BigInt Minor-Unit Formatter", () => {
  it("formats signed BigInt strings deterministically across scales 0..6 without JS floats", () => {
    expect(formatMinorUnits("0", "USD", 2)).toBe("USD 0.00");
    expect(formatMinorUnits("2400000", "USD", 2)).toBe("USD 24,000.00");
    expect(formatMinorUnits("-150025", "USD", 2)).toBe("-USD 1,500.25");
    expect(formatMinorUnits("15800000", "IDR", 0)).toBe("IDR 15,800,000");

    expect(() => formatMinorUnits("12.34", "USD", 2)).toThrow();
    expect(() => formatMinorUnits("abc", "USD", 2)).toThrow();
    expect(() => formatMinorUnits("100", "USD", 9)).toThrow();
    expect(() => formatMinorUnits("100", "", 2)).toThrow();
    expect(() => formatMinorUnits("100", "US", 2)).toThrow();
    expect(() => formatMinorUnits("100", "INVALID", 2)).toThrow();
    expect(() => formatMinorUnits("100", "12A", 2)).toThrow();

    fc.assert(
      fc.property(
        fc.bigInt({ min: -100_000_000_000_000n, max: 100_000_000_000_000n }),
        fc.integer({ min: 0, max: 6 }),
        (minor, scale) => {
          const amount = formatAmount(minor.toString(), scale);
          expect(amount.startsWith("-")).toBe(minor < 0n);
          expect(amount.split(".")[1] ?? "").toHaveLength(scale);
          // Nothing is lost: the digits alone give the integer back.
          expect(BigInt(amount.replace(/[.,]/g, ""))).toBe(minor);
          expect(formatMinorUnits(minor.toString(), "USD", scale)).toBe(
            minor < 0n ? `-USD ${amount.slice(1)}` : `USD ${amount}`,
          );
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-UI-03: Multi-Density Grid Row Heights", () => {
  it("returns exact Compact (32px), Default (40px), and Comfortable (48px) heights", () => {
    expect(getGridDensityHeightPx("compact")).toBe(32);
    expect(getGridDensityHeightPx("default")).toBe(40);
    expect(getGridDensityHeightPx("comfortable")).toBe(48);
  });
});

describe("I-UI-04: Zero-Float Integer Basis-Point Formatter", () => {
  it("formats integer bps in 0..10000 exactly without JS float math", () => {
    expect(formatBps(0)).toBe("0.00%");
    expect(formatBps(50)).toBe("0.50%");
    expect(formatBps(1150)).toBe("11.50%");
    expect(formatBps(5000)).toBe("50.00%");
    expect(formatBps(10_000)).toBe("100.00%");

    expect(() => formatBps(-1)).toThrow();
    expect(() => formatBps(10_001)).toThrow();
    expect(() => formatBps(12.5)).toThrow();
    expect(() => formatBps(Number.NaN)).toThrow();

    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000 }), (bps) => {
        const formatted = formatBps(bps);
        expect(/^\d{1,3}\.\d{2}%$/.test(formatted)).toBe(true);
        const numericPart = formatted.slice(0, -1);
        const [wholeStr, fracStr] = numericPart.split(".");
        const roundTrip = Number(wholeStr) * 100 + Number(fracStr);
        expect(roundTrip).toBe(bps);
      }),
      { numRuns: 1000 },
    );
  });
});
