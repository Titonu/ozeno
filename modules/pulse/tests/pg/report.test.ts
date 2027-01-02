import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fc from "fast-check";
import { sql } from "drizzle-orm";
import { createMoney, type CurrencyCode, type Money, type SecurityContext } from "@ozeno/kernel";
import type { OzenoDb } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, ownerQuery, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createDraftInvoice, postJournalCommand } from "@ozeno/accounting/pg";
import { createOpportunity } from "@ozeno/crm/pg";
import { createLocation, createProduct } from "@ozeno/inventory/pg";
import { cancelPurchaseOrderCommand, confirmPurchaseOrderCommand, createPurchaseOrder, receiveLineCommand, sendRfqCommand } from "@ozeno/purchase/pg";
import { DATASETS, PulseQuerySpec, runPulseQuery, type Dataset, type PulseSource } from "../../src/index.js";
import { readReport, ReportTooSlowError } from "../../src/pg/index.js";
import { addDocument, dayOf, docArb, entryArb, freshCompany, loadSource, usd, type Doc } from "./fixtures.js";

/** I-PULSE-09: PostgreSQL and the lists in memory answer a report question the same (specs/pulse-slice2.spec.md). */

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

const STAGES = ["lead", "qualified", "proposal", "won", "lost"];
/** What a filter may name: what is there, what is not, and text that would do harm if it ran as SQL. */
const WORDS: Readonly<Record<string, readonly string[]>> = {
  accountId: ["bank", "sales", "rent", "nothing"],
  accountType: ["asset", "revenue", "expense"],
  direction: ["customer_invoice", "vendor_bill"],
  status: ["draft", "posted", "partially_paid", "paid", "voided", "rfq", "sent", "confirmed", "partially_received", "cancelled"],
  partyId: ["p1", "p2", "P4"],
  vendorPartyId: ["p1", "p2", "P4"],
  stageId: STAGES,
  stageCategory: ["open", "won", "lost"],
  productId: ["widget", "gadget"],
  currency: ["USD", "EUR"],
};
const HOSTILE = ["'); DROP TABLE ozeno.accounts; --", "p1' OR '1'='1", "\\", "%", "$1"];

const questionArb = fc.constantFrom(...(Object.keys(DATASETS) as Dataset[])).chain((dataset) => {
  const { dimensions, time, money, counts } = DATASETS[dataset];
  const day = fc.integer({ min: -95, max: 45 }).map(dayOf);
  const wordFilter = fc.constantFrom(...dimensions, "currency").chain((field) => {
    const word = fc.oneof({ weight: 6, arbitrary: fc.constantFrom(...WORDS[field]!) }, { weight: 1, arbitrary: fc.constantFrom(...HOSTILE) });
    return fc.oneof(
      word.map((value) => ({ field, op: "eq" as const, value })),
      fc.array(word, { minLength: 1, maxLength: 4 }).map((values) => ({ field, op: "in" as const, values })),
    );
  });
  const dayFilter = fc.tuple(day, day, fc.constantFrom("both", "from", "to")).map(([a, b, ends]) => {
    const [from, to] = a < b ? [a, b] : [b, a];
    return { field: time, op: "between" as const, ...(ends === "to" ? {} : { from }), ...(ends === "from" ? {} : { to }) };
  });
  return fc
    .record({
      dimensions: fc.shuffledSubarray([...dimensions]),
      measures: fc.shuffledSubarray([...money, ...counts], { minLength: 1 }),
      timeGrain: fc.option(fc.constantFrom("day" as const, "month" as const, "quarter" as const, "year" as const), { nil: undefined }),
      filters: fc.array(fc.oneof(wordFilter, dayFilter), { maxLength: 2 }),
      limit: fc.constantFrom(1, 2, 5, 1000),
    })
    .chain((question) =>
      fc
        .option(fc.record({ field: fc.constantFrom(...question.dimensions, ...question.measures, ...(question.timeGrain === undefined ? [] : ["period"])), direction: fc.constantFrom("asc", "desc") }), { nil: undefined })
        .map((orderBy) => ({ dataset, ...question, ...(orderBy === undefined ? {} : { orderBy }) })),
    );
});

const dealArb = fc.record({
  stageId: fc.constantFrom(...STAGES),
  partyId: fc.constantFrom("p1", "p2", "P4"),
  minor: fc.bigInt({ min: 0n, max: 10n ** 10n }),
  probabilityBps: fc.integer({ min: 1, max: 9999 }),
  currency: fc.constantFrom("USD", "EUR"),
  close: fc.option(fc.integer({ min: -90, max: 40 }), { nil: undefined }),
});

const orderArb = fc.record({
  partyId: fc.constantFrom("p1", "p2", "P4"),
  productId: fc.constantFrom("widget", "gadget"),
  quantity: fc.constantFrom("4", "2.5", "1.333333"),
  minor: fc.bigInt({ min: 1n, max: 10n ** 8n }),
  tax: fc.constantFrom(0, 1100, 333),
  ordered: fc.integer({ min: -90, max: -10 }),
  end: fc.constantFrom("rfq" as const, "sent" as const, "confirmed" as const, "part" as const, "full" as const, "cancelled" as const),
});

async function addGoods(db: OzenoDb, ctx: SecurityContext) {
  await createLocation(db, ctx, { id: "vendor", code: "VEN", name: "Vendor", type: "vendor" });
  await createLocation(db, ctx, { id: "stock", code: "STK", name: "Stock", type: "internal" });
  for (const [id, sku] of [["widget", "W-1"], ["gadget", "G-1"]] as const) {
    await createProduct(db, ctx, { id, sku, name: `The ${id}`, uom: "ea", tracking: "none", costingMethod: "fifo" });
  }
}

async function addOrder(db: OzenoDb, ctx: SecurityContext, id: string, order: typeof orderArb extends fc.Arbitrary<infer T> ? T : never) {
  const line = { lineId: `${id}-L1`, productId: order.productId, description: "Goods", orderedQty: order.quantity, unitPrice: usd(order.minor), taxRateBps: order.tax, accountId: "rent" };
  await createPurchaseOrder(db, ctx, { id, vendorPartyId: order.partyId, currency: "USD" as CurrencyCode, scale: 2, orderDate: dayOf(order.ordered), lines: [line, { ...line, lineId: `${id}-L2`, orderedQty: "0.5" }] });
  if (order.end === "rfq") {
    return;
  }
  if (order.end === "cancelled") {
    await cancelPurchaseOrderCommand(db, ctx, id);
    return;
  }
  await sendRfqCommand(db, ctx, id);
  if (order.end === "sent") {
    return;
  }
  await confirmPurchaseOrderCommand(db, ctx, { orderId: id, confirmedDate: dayOf(order.ordered + 1) });
  if (order.end !== "confirmed") {
    await receiveLineCommand(db, ctx, { orderId: id, lineId: `${id}-L1`, quantity: order.end === "part" ? "1" : order.quantity, receiveDate: dayOf(order.ordered + 2), vendorLocationId: "vendor", destLocationId: "stock", moveId: `${id}-in` });
  }
}

const sumOf = (values: readonly (Money | number | undefined)[]) => values.reduce<bigint>((sum, value) => sum + (typeof value === "object" ? value.minorUnits : BigInt(value ?? 0)), 0n);
const ask = (ctx: SecurityContext, question: unknown) => tx(test, ctx, (db) => readReport(db, ctx, PulseQuerySpec.parse(question)));

describe("I-PULSE-09: the SQL report equals the report over lists", () => {
  it("for random records and random questions", async () => {
    let compared = 0;
    let found = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(docArb, { minLength: 2, maxLength: 12 }),
        fc.array(entryArb, { maxLength: 8 }),
        fc.array(dealArb, { minLength: 2, maxLength: 8 }),
        fc.array(orderArb, { minLength: 2, maxLength: 6 }),
        fc.array(questionArb, { minLength: 30, maxLength: 30 }),
        async (docs, entries, deals, orders, questions) => {
          const ctx = await freshCompany(test);
          const source: PulseSource = await tx(test, ctx, async (db) => {
            await addGoods(db, ctx);
            for (const [index, doc] of docs.entries()) {
              await addDocument(db, ctx, `doc-${index}`, doc);
            }
            for (const [index, entry] of entries.entries()) {
              if (entry.debit !== entry.credit) {
                const lines = [{ accountId: entry.debit, side: "debit" as const, amount: usd(entry.minor) }, { accountId: entry.credit, side: "credit" as const, amount: usd(entry.minor) }];
                await postJournalCommand(db, ctx, { id: `je-${index}`, entryDate: dayOf(entry.day), memo: "Entry", sourceType: "manual", sourceId: `je-${index}`, lines });
              }
            }
            for (const [index, deal] of deals.entries()) {
              await createOpportunity(db, ctx, {
                id: `deal-${index}`,
                partyId: deal.partyId,
                ownerId: "someone",
                title: "Deal",
                stageId: deal.stageId,
                expectedRevenue: createMoney(deal.minor, deal.currency, 2),
                probabilityBps: deal.probabilityBps,
                probabilitySource: "manual",
                ...(deal.close === undefined ? {} : { expectedCloseDate: dayOf(deal.close) }),
              });
            }
            for (const [index, order] of orders.entries()) {
              await addOrder(db, ctx, `po-${index}`, order);
            }
            return (await loadSource(db, ctx)).source;
          });
          await tx(test, ctx, async (db) => {
            for (const question of questions) {
              const spec = PulseQuerySpec.parse(question);
              const answer = await readReport(db, ctx, spec);
              expect(answer, JSON.stringify(question)).toEqual(runPulseQuery(ctx, source, question));
              compared += 1;
              found += answer.rows.length > 0 ? 1 : 0;
            }
          });
        },
      ),
      // Simplifying a failure can take minutes. Stop in time to report it.
      { numRuns: 20, interruptAfterTimeLimit: 150_000 },
    );
    expect(compared).toBeGreaterThanOrEqual(600);
    // Most questions must find something, or equal answers would prove little.
    expect(found / compared).toBeGreaterThan(0.5);
  }, 240_000);
});

describe("what a report holds", () => {
  const sale: Doc = { direction: "customer_invoice", partyId: "p1", minor: 5000n, tax: 0, issued: -20, end: "open", via: "bank", later: 1 };

  it("I-DISC-06: rounds every record in the decimals of its own currency", async () => {
    const ctx = await freshCompany(test);
    await tx(test, ctx, async (db) => {
      await addGoods(db, ctx);
      for (const [code, scale] of [["JPY", 0], ["USD", 2], ["KWD", 3]] as const) {
        const line = { description: "Work", quantity: "0.333333", unitPrice: createMoney(1001n, code, scale), taxRateBps: 1100 };
        await createDraftInvoice(db, ctx, { id: `draft-${code}`, direction: "customer_invoice", partyId: "p1", currency: code as CurrencyCode, scale, issueDate: dayOf(-5), lines: [{ ...line, discountBps: 3333, revenueOrExpenseAccountId: "sales" }] });
        await createPurchaseOrder(db, ctx, { id: `po-${code}`, vendorPartyId: "p1", currency: code as CurrencyCode, scale, orderDate: dayOf(-5), lines: [{ lineId: `${code}-L1`, productId: "widget", description: "Goods", orderedQty: line.quantity, unitPrice: line.unitPrice, taxRateBps: 1100, accountId: "rent" }] });
        await createOpportunity(db, ctx, { id: `deal-${code}`, partyId: "p1", ownerId: "someone", title: "Deal", stageId: "lead", expectedRevenue: createMoney(1001n, code, scale), probabilityBps: 3333, probabilitySource: "manual" });
      }
    });
    const { source } = await tx(test, ctx, (db) => loadSource(db, ctx));
    for (const question of [
      { dataset: "invoices", measures: ["grand_total"], filters: [{ field: "status", op: "eq", value: "draft" }] },
      { dataset: "purchase_orders", measures: ["grand_total"] },
      { dataset: "opportunities", measures: ["expected_revenue", "weighted_revenue"] },
    ]) {
      const answer = await ask(ctx, question);
      expect(answer.totals).toHaveLength(3);
      expect(answer).toEqual(runPulseQuery(ctx, source, question));
    }
  });

  it("puts the largest first within each currency, never across them", async () => {
    const ctx = await freshCompany(test);
    await tx(test, ctx, async (db) => {
      for (const [partyId, minor, currency] of [["p1", 500n, "USD"], ["p2", 900n, "EUR"], ["p3", 100n, "EUR"], ["P4", 700n, "USD"]] as const) {
        await createOpportunity(db, ctx, { id: `deal-${partyId}`, partyId, ownerId: "someone", title: "Deal", stageId: "lead", expectedRevenue: createMoney(minor, currency, 2), probabilityBps: 5000, probabilitySource: "manual" });
      }
    });
    const { rows } = await ask(ctx, { dataset: "opportunities", dimensions: ["partyId"], measures: ["expected_revenue"], orderBy: { field: "expected_revenue", direction: "desc" } });
    expect(rows.map(({ keys }) => keys["partyId"])).toEqual(["p2", "p3", "P4", "p1"]);
  });

  it("joins whole lists by hash, also before PostgreSQL has statistics on a company", async () => {
    const ctx = await freshCompany(test);
    const nested = await tx(test, ctx, async (db) => {
      await readReport(db, ctx, PulseQuerySpec.parse({ dataset: "ledger_lines", measures: ["net"] }));
      return (await db.execute<{ enable_nestloop: string }>(sql`SHOW enable_nestloop`)).rows[0]?.enable_nestloop;
    });
    expect(nested).toBe("off");
  });

  it("I-PULSE-14: totals cover every row, also when only some are returned", async () => {
    const ctx = await freshCompany(test);
    await tx(test, ctx, async (db) => {
      for (const [index, partyId] of ["p1", "p2", "p3", "P4"].entries()) {
        await addDocument(db, ctx, `doc-${index}`, { ...sale, partyId, minor: BigInt(100 * (index + 1)) });
      }
    });
    const question = { dataset: "invoices", dimensions: ["partyId"], measures: ["grand_total", "count"], orderBy: { field: "grand_total", direction: "desc" } };
    const whole = await ask(ctx, question);
    const cut = await ask(ctx, { ...question, limit: 1 });
    expect(whole).toMatchObject({ matched: 4, truncated: false });
    expect(cut).toMatchObject({ matched: 4, truncated: true, rows: [{ keys: { partyId: "P4" }, names: { partyId: "Contact P4" } }] });
    expect(cut.totals).toEqual([{ grand_total: usd(1000n), count: 4 }]);
    expect(whole.totals).toEqual(cut.totals);
    expect(sumOf(whole.rows.map((row) => row.values["grand_total"]))).toBe(1000n);
  });

  it("reads stages in the order a deal goes through them, and everything else by name", async () => {
    const ctx = await freshCompany(test);
    await tx(test, ctx, async (db) => {
      for (const [index, stageId] of ["won", "proposal", "lead"].entries()) {
        await createOpportunity(db, ctx, { id: `deal-${index}`, partyId: "p1", ownerId: "someone", title: "Deal", stageId, expectedRevenue: usd(100n), probabilityBps: 5000, probabilitySource: "manual" });
      }
    });
    const { rows } = await ask(ctx, { dataset: "opportunities", dimensions: ["stageId"], measures: ["count"], timeGrain: "month" });
    expect(rows.map(({ keys }) => keys)).toEqual(["lead", "proposal", "won"].map((stageId) => ({ stageId, period: "(none)" })));
  });

  it("I-PULSE-12: no other company's records, also when a filter names one and row-level security is off", async () => {
    const [mine, other] = [await freshCompany(test), await freshCompany(test)];
    const order = { partyId: "p1", productId: "widget", quantity: "4", minor: 700n, tax: 0, ordered: -20, end: "full" } as const;
    for (const [ctx, minor] of [[mine, 100n], [other, 70000n]] as const) {
      await tx(test, ctx, async (db) => {
        await addGoods(db, ctx);
        await addDocument(db, ctx, "same-id", { ...sale, minor, end: "part" });
        await addDocument(db, ctx, "same-draft", { ...sale, minor, end: "draft" });
        await createOpportunity(db, ctx, { id: "deal", partyId: "p1", ownerId: "someone", title: "Deal", stageId: "lead", expectedRevenue: usd(minor), probabilityBps: 5000, probabilitySource: "manual" });
        await addOrder(db, ctx, "po", { ...order, minor });
      });
    }
    await tx(test, other, (db) => addDocument(db, other, "theirs", { ...sale, partyId: "p2" }));
    const questions = [
      ...(Object.keys(DATASETS) as Dataset[]).map((dataset) => ({ dataset, dimensions: [...DATASETS[dataset].dimensions], measures: [...DATASETS[dataset].money, ...DATASETS[dataset].counts] })),
      // A draft is added up from its lines, which posted invoices are not.
      { dataset: "invoices", measures: ["grand_total"], filters: [{ field: "status", op: "eq", value: "draft" }] },
    ];
    const { source } = await tx(test, mine, (db) => loadSource(db, mine));
    await ownerQuery(test, "ALTER ROLE ozeno_app BYPASSRLS");
    try {
      for (const question of questions) {
        const answer = await ask(mine, question);
        expect(answer.rows.length).toBeGreaterThan(0);
        expect(answer).toEqual(runPulseQuery(mine, source, question));
      }
      const theirs = await ask(mine, { dataset: "invoices", dimensions: ["partyId"], measures: ["count"], filters: [{ field: "partyId", op: "eq", value: "p2" }] });
      expect(theirs).toEqual({ rows: [], totals: [], matched: 0, truncated: false });
    } finally {
      await ownerQuery(test, "ALTER ROLE ozeno_app NOBYPASSRLS");
    }
  });

  it("stops after 5 seconds and says what to do", async () => {
    const ctx = await freshCompany(test);
    const owner = await test.owner.connect();
    try {
      // Nothing can read the invoices while this lasts, as if adding them up took forever.
      await owner.query("BEGIN; LOCK TABLE ozeno.invoices IN ACCESS EXCLUSIVE MODE");
      const started = Date.now();
      await expect(ask(ctx, { dataset: "invoices", measures: ["count"] })).rejects.toThrow(ReportTooSlowError);
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
    }
  }, 20_000);
});
