import { createMoney, toRateString, type CurrencyCode } from "@ozeno/kernel";
import { describe, expect, it } from "vitest";
import { convertMoney, validateExchangeRate, type ExchangeRate } from "../src/index.js";

const IDR = "IDR" as CurrencyCode;
const USD = "USD" as CurrencyCode;

function rate(value: string): ExchangeRate {
  return {
    id: "rate-idr-usd",
    tenantId: "tenant-fx",
    companyId: "company-fx",
    baseCurrency: IDR,
    quoteCurrency: USD,
    rate: toRateString(value),
    effectiveDate: "2026-03-01",
    source: "bi",
  };
}

describe("FX rates carry twelve decimals", () => {
  it("accepts an IDR to USD rate with twelve decimals and keeps it exact", () => {
    const validated = validateExchangeRate(rate("0.000061234567"));
    expect(validated.rate).toBe("0.000061234567");
  });

  it("converts 10,000,000 IDR at 0.000061234567 to 612.34567 USD, rounded half-up to 61235 minor units", () => {
    const converted = convertMoney(createMoney(10000000n, IDR, 0), USD, 2, rate("0.000061234567"));
    expect(converted).toEqual(createMoney(61235n, USD, 2));
  });

  it("rejects a rate with more than twelve decimals or a zero rate through the FX module", () => {
    expect(() => validateExchangeRate(rate("0.0000612345678"))).toThrow();
    expect(() => validateExchangeRate(rate("0.000000000000"))).toThrow();
  });
});
