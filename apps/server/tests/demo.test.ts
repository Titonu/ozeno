import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../src/actions.js";
import { baseSteps, MARKER_CONTACT, PRODUCTS, productId } from "../src/demo/base.js";
import { closings } from "../src/demo/books.js";
import { CHAPTER_NAMES, stepsFor } from "../src/demo/build.js";
import { CAST, CAST_KEYS } from "../src/demo/cast.js";
import { PURCHASES, SALES, WRITE_OFF } from "../src/demo/plan.js";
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
    const ids = stepsFor("2026-10-15").map((step) => (typeof step.input === "function" ? undefined : step.input["id"])).filter((id) => id !== undefined);
    expect(ids.length).toBeGreaterThan(150);
    expect(new Set(ids).size).toBe(ids.length);
    const keys = stepsFor("2026-10-15").map((step) => step.key).filter((key) => key !== undefined);
    expect(new Set(keys).size).toBe(keys.length);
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
    // Tax and the purchasing limit are hundredths of a percent, which the actions take as whole numbers.
    const RATES = new Set(["taxRateBps", "maxPriceVarianceBps", "lineNo"]);
    const numbers: string[] = [];
    const look = (value: unknown, path: string): void => {
      if (typeof value === "number" && !RATES.has(path.split(".").at(-1)!)) {
        numbers.push(path);
      } else if (typeof value === "object" && value !== null) {
        for (const [key, inner] of Object.entries(value)) {
          look(inner, Array.isArray(value) ? path : `${path}.${key}`);
        }
      }
    };
    for (const each of stepsFor("2026-10-15")) {
      if (typeof each.input !== "function") {
        look(each.input, each.action);
      }
    }
    expect(numbers).toEqual([]);
  });

  it("accepts only days that setup can open a fiscal year for", () => {
    expect(["2026-10-15", "2000-05-01", "2099-12-31", "2028-02-29"].map(isDemoDay)).toEqual([true, true, true, true]);
    expect(["2026-02-30", "1999-06-01", "2000-02-01", "2100-01-01", "today"].map(isDemoDay)).toEqual([false, false, false, false, false]);
  });
});

/** DEMO-04's days: the first and last day of a year, both ends of February, and a month end. */
const DAYS = ["2026-10-15", "2027-01-01", "2026-12-31", "2027-02-28", "2028-02-29", "2026-04-30"];

describe("DEMO-10: the demo uses every action that writes", () => {
  /** Actions no chapter can use, each with its reason. */
  const EXCEPTIONS: Readonly<Record<string, string>> = {};

  it("in a chapter, or in the short list of exceptions", () => {
    const used = new Set(DAYS.flatMap((today) => stepsFor(today).map((step) => step.action)));
    const writing = [...COMMANDS.keys(), "purchase.settings.save"];
    expect(writing.filter((name) => !used.has(name) && !(name in EXCEPTIONS))).toEqual([]);
    // An exception that a chapter came to use is taken off the list.
    expect(Object.keys(EXCEPTIONS).filter((name) => used.has(name) || !writing.includes(name))).toEqual([]);
    expect([...used].filter((name) => !writing.includes(name))).toEqual([]);
  });
});

describe("the demo's plan", () => {
  it("never sells, delivers or writes off what has not arrived", () => {
    const onHand = new Map(PRODUCTS.map((product) => [product.sku, BigInt(product.opening)]));
    // On one day goods are received before they go out, as the chapters are ordered.
    const moves = [
      ...PURCHASES.flatMap((purchase) => purchase.receipts.map((receipt) => ({ day: receipt.day, order: 0, sku: purchase.lines[receipt.line]!.sku, change: BigInt(receipt.quantity) }))),
      { day: WRITE_OFF.day, order: 1, sku: WRITE_OFF.sku, change: -BigInt(WRITE_OFF.quantity) },
      ...SALES.flatMap((sale) => sale.deliveries.map((delivery) => ({ day: delivery.day, order: 2, sku: sale.lines[delivery.lineNo - 1]!.sku, change: -BigInt(delivery.quantity) }))),
    ].sort((a, b) => b.day - a.day || a.order - b.order);
    const short: string[] = [];
    for (const move of moves) {
      const left = onHand.get(move.sku)! + move.change;
      onHand.set(move.sku, left);
      if (left < 0n) {
        short.push(`${move.sku} on day ${move.day}`);
      }
    }
    expect(moves.length).toBeGreaterThan(100);
    expect(short).toEqual([]);
  });

  it("keeps every step inside the history, and in the order a real company would take it", () => {
    for (const sale of SALES) {
      const days = [sale.orderDay, sale.confirmDay ?? sale.orderDay, ...sale.deliveries.map((each) => each.day), ...(sale.invoiceDay === undefined ? [] : [sale.invoiceDay]), ...sale.payments.map((each) => each.day)];
      expect([sale.key, days.every((day) => day >= 0 && day <= 118), sale.orderDay >= (sale.confirmDay ?? sale.orderDay)]).toEqual([sale.key, true, true]);
      expect([sale.key, sale.payments.every((payment) => sale.invoiceDay !== undefined && payment.day <= sale.invoiceDay)]).toEqual([sale.key, true]);
    }
    for (const purchase of PURCHASES) {
      const after = [purchase.confirmDay ?? purchase.orderDay, ...purchase.receipts.map((each) => each.day), purchase.billDay ?? 0, purchase.payDay ?? 0];
      expect([purchase.key, after.every((day) => day >= 0 && day <= purchase.orderDay)]).toEqual([purchase.key, true]);
      expect([purchase.key, purchase.billDay === undefined || purchase.receipts.every((each) => each.day >= purchase.billDay!)]).toEqual([purchase.key, true]);
    }
  });

  it("closes months oldest first, after every step dated in them", () => {
    for (const today of DAYS) {
      const closed = closings(today);
      expect([today, closed.length > 0, closed.map((each) => each.periodId).join() === [...closed.map((each) => each.periodId)].sort().join()]).toEqual([today, true, true]);
      const steps = stepsFor(today);
      for (const closing of closed) {
        const lastDay = new Date(Date.UTC(Number(closing.periodId.slice(0, 4)), Number(closing.periodId.slice(5, 7)), 0)).toISOString().slice(0, 10);
        expect([closing.periodId, closing.on > lastDay]).toEqual([closing.periodId, true]);
        // Nothing dated in a closed month runs after the day it is closed.
        expect(steps.filter((step) => step.date >= closing.periodId && step.date <= lastDay && step.date > closing.on)).toEqual([]);
      }
    }
  });
});

describe("docs/demo.md", () => {
  const guide = readFileSync(join(import.meta.dirname, "../../../docs/demo.md"), "utf8");
  const section = (title: string): string => guide.split(/^## /m).find((part) => part.startsWith(title)) ?? "";

  it("names every chapter that exists, and no other", () => {
    const named = [...section("The chapters").matchAll(/^### (.+)$/gm)].map((match) => match[1]!.toLowerCase());
    expect(named).toEqual([...CHAPTER_NAMES]);
  });

  it("names the cast as it is, each with their own sign-in and role, and nobody else", () => {
    const rows = [...section("The people").matchAll(/^\| ([^|]+) \| `([^`|]+)` \| ([^|]+) \|/gm)].map((match) => [match[1]!.trim(), match[2]!.trim(), match[3]!.trim()]);
    expect(rows).toEqual(CAST_KEYS.map((key) => [CAST[key].name, CAST[key].email, CAST[key].role]));
  });
});
