import { describe, expect, it } from "vitest";
import { baseSteps, MARKER_CONTACT, PRODUCTS, productId } from "../src/demo/base.js";
import { isDemoDay } from "../src/demo/dates.js";
import { demoId } from "../src/demo/ids.js";
import { timeline, type Step } from "../src/demo/runner.js";

/** specs/demo-company.spec.md §3, the parts that need no database. */

describe("the demo's fixed ids", () => {
  // Written out on purpose. A build recognises an earlier one by these, so they can never change.
  it("are the same on every machine and in every version", () => {
    expect(demoId("contact/hotel-nusa-indah")).toBe("fb08eb95-845f-5818-9526-605f710557e4");
    expect(MARKER_CONTACT).toEqual({ id: "fb08eb95-845f-5818-9526-605f710557e4", name: "Hotel Nusa Indah" });
    expect(productId("CHR-JPR")).toBe("8e7e0d4d-5746-5c80-b79b-d1e793759fc7");
  });

  it("differ for every key", () => {
    const ids = baseSteps("2026-10-15").map((step) => (typeof step.input === "function" ? undefined : step.input["id"])).filter((id) => id !== undefined);
    expect(ids.length).toBeGreaterThan(60);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("the demo's timeline", () => {
  const step = (date: string, action: string): Step => ({ date, as: "sari", action, input: {} });

  it("runs steps in date order and keeps the given order within a day", () => {
    const sorted = timeline([step("2026-03-02", "c"), step("2026-03-01", "a"), step("2026-03-02", "d"), step("2026-02-28", "first"), step("2026-03-01", "b")]);
    expect(sorted.map((each) => each.action)).toEqual(["first", "a", "b", "c", "d"]);
  });

  it("sets the company up before anything else", () => {
    expect(timeline(baseSteps("2027-01-02"))[0]?.action).toBe("company.setup");
  });
});

describe("the demo's amounts and days", () => {
  it("keeps every amount and quantity as text, never as a number", () => {
    for (const product of PRODUCTS) {
      expect([product.sku, typeof product.cost, typeof product.opening]).toEqual([product.sku, "string", "string"]);
    }
    const numbers = baseSteps("2026-10-15").flatMap((each) => (typeof each.input === "function" ? [] : Object.entries(each.input).filter(([, value]) => typeof value === "number")));
    expect(numbers).toEqual([]);
  });

  it("accepts only days that setup can open a fiscal year for", () => {
    expect(["2026-10-15", "2000-05-01", "2099-12-31", "2028-02-29"].map(isDemoDay)).toEqual([true, true, true, true]);
    expect(["2026-02-30", "1999-06-01", "2000-02-01", "2100-01-01", "today"].map(isDemoDay)).toEqual([false, false, false, false, false]);
  });
});
