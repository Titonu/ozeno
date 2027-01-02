import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fc from "fast-check";
import { sql } from "drizzle-orm";
import { computeInvoiceTotals, computeTrialBalance } from "@ozeno/accounting";
import { createMoney, type CurrencyCode, type SecurityContext } from "@ozeno/kernel";
import type { Permission } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, ownerQuery, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createDraftInvoice, postForeignInvoiceCommand, postJournalCommand, saveExchangeRate } from "@ozeno/accounting/pg";
import { createOpportunity } from "@ozeno/crm/pg";
import { createLocation, createProduct, postStockMove } from "@ozeno/inventory/pg";
import { confirmPurchaseOrderCommand, createPurchaseOrder, receiveLineCommand, sendRfqCommand } from "@ozeno/purchase/pg";
import { buildBrief, computeTotals } from "../../src/index.js";
import { readBriefTotals } from "../../src/pg/index.js";
import { addDocument, dayOf, dealArb, docArb, entryArb, freshCompany, loadSource, MARKED, reader, TODAY, usd, type Doc } from "./fixtures.js";

/** I-PULSE-08: PostgreSQL and the lists in memory add up to the same totals (specs/pulse-slice2.spec.md). */

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

/** Both answers for one day, after checking that they are equal. */
async function bothAgree(ctx: SecurityContext, today = TODAY) {
  return tx(test, ctx, async (db) => {
    const fromSql = await readBriefTotals(db, reader(ctx), today);
    const { source, config } = await loadSource(db, ctx);
    expect(fromSql).toEqual(computeTotals(ctx, source, config, today));
    return fromSql;
  });
}

describe("I-PULSE-08: the SQL totals equal the totals over lists", () => {
  it("for random invoices, payments, entries and deals, on days around today", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(docArb, { minLength: 1, maxLength: 12 }), fc.array(entryArb, { maxLength: 10 }), fc.array(dealArb, { maxLength: 4 }), fc.boolean(), fc.boolean(), async (docs, entries, deals, cash, stock) => {
        const ctx = await freshCompany(test, { cash, stock });
        await tx(test, ctx, async (db) => {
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
            await createOpportunity(db, ctx, { id: `deal-${index}`, partyId: "p1", ownerId: "someone", title: "Deal", stageId: "lead", expectedRevenue: createMoney(deal.minor, deal.currency, 2), probabilityBps: deal.probabilityBps, probabilitySource: "manual" });
          }
        });
        const { source } = await tx(test, ctx, (db) => loadSource(db, ctx));
        for (const today of [dayOf(-30), TODAY, dayOf(20)]) {
          const { ledger } = await bothAgree(ctx, today);
          // I-PULSE-13, worked out apart from Pulse: cash is what the trial balance gives every marked account.
          const balances = computeTrialBalance(source.journalEntries.filter((entry) => entry.entryDate <= today)).accounts;
          const inHand = balances.filter((balance) => MARKED.includes(balance.accountId)).reduce((sum, balance) => sum + balance.netDebitMinusCredit, 0n);
          expect(ledger!.cash?.reduce((sum, amount) => sum + amount.minorUnits, 0n)).toBe(cash ? inHand : undefined);
        }
        // Once every date has passed, what is owed is what the documents say is unpaid.
        const { ledger } = await bothAgree(ctx, dayOf(200));
        for (const [direction, owed] of [["customer_invoice", ledger!.customers], ["vendor_bill", ledger!.suppliers]] as const) {
          const unpaid = source.invoices
            .filter((invoice) => invoice.direction === direction && invoice.status !== "draft" && invoice.status !== "voided")
            .reduce((sum, invoice) => sum + computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale).grandTotal.minorUnits - invoice.amountPaid.minorUnits, 0n);
          expect(owed.open.reduce((sum, amount) => sum + amount.minorUnits, 0n)).toBe(unpaid);
        }
      }),
      { numRuns: 40 },
    );
  }, 240_000);

  it("for stock and purchase orders", async () => {
    const ctx = await freshCompany(test);
    await tx(test, ctx, async (db) => {
      await createLocation(db, ctx, { id: "vendor", code: "VEN", name: "Vendor", type: "vendor" });
      await createLocation(db, ctx, { id: "stock", code: "STK", name: "Stock", type: "internal" });
      await createLocation(db, ctx, { id: "customer", code: "CUS", name: "Customer", type: "customer" });
      await createProduct(db, ctx, { id: "widget", sku: "W-1", name: "Widget", uom: "ea", tracking: "none", costingMethod: "fifo" });
      for (const id of ["po-draft", "po-open", "po-part", "po-full"]) {
        await createPurchaseOrder(db, ctx, { id, vendorPartyId: "p1", currency: "USD" as CurrencyCode, scale: 2, orderDate: dayOf(-10), lines: [{ lineId: `${id}-L1`, productId: "widget", description: "Widget", orderedQty: "10", unitPrice: usd(333n), taxRateBps: 0, accountId: "rent" }] });
        if (id !== "po-draft") {
          await sendRfqCommand(db, ctx, id);
          await confirmPurchaseOrderCommand(db, ctx, { orderId: id, confirmedDate: dayOf(-9) });
        }
      }
      await receiveLineCommand(db, ctx, { orderId: "po-part", lineId: "po-part-L1", quantity: "4", receiveDate: dayOf(-5), vendorLocationId: "vendor", destLocationId: "stock", moveId: "in" });
      await receiveLineCommand(db, ctx, { orderId: "po-full", lineId: "po-full-L1", quantity: "10", receiveDate: dayOf(-3), vendorLocationId: "vendor", destLocationId: "stock", moveId: "in-full" });
      await postStockMove(db, ctx, { id: "out", productId: "widget", sourceLocationId: "stock", destLocationId: "customer", quantity: "1.5", moveDate: dayOf(-4) });
    });
    const totals = await bothAgree(ctx);
    expect(totals.openPurchaseOrders).toBe(3);
    // 14 at 3.33 came in, and 1.5 of them went out for 5.00.
    expect(totals.stockValue).toEqual([usd(4162n)]);
    expect(totals.ledger!.goodsNotBilled).toEqual([usd(4662n)]);
  });

  it("for customers who owe the same amount", async () => {
    const ctx = await freshCompany(test);
    await tx(test, ctx, async (db) => {
      for (const partyId of ["p1", "p2", "P4"]) {
        await addDocument(db, ctx, `doc-${partyId}`, { direction: "customer_invoice", partyId, minor: 500n, tax: 0, issued: -5, end: "open", via: "bank", later: 0 });
      }
    });
    expect((await bothAgree(ctx)).ledger!.largestDebtors.map(({ contact }) => contact.id)).toEqual(["P4", "p1"]);
  });

  it("for invoices in two currencies, which are never added together", async () => {
    const ctx = await freshCompany(test);
    await tx(test, ctx, async (db) => {
      await saveExchangeRate(db, ctx, { id: "eur", baseCurrency: "EUR", quoteCurrency: "USD", rate: "1.1", effectiveDate: dayOf(-20), source: "test" });
      for (const [index, partyId] of ["p1", "p2"].entries()) {
        const id = `eur-${index}`;
        await createDraftInvoice(db, ctx, { id, direction: "customer_invoice", partyId, currency: "EUR" as CurrencyCode, scale: 2, issueDate: dayOf(-20), lines: [{ description: "Work", quantity: "1", unitPrice: createMoney(700n, "EUR", 2), taxRateBps: 0, revenueOrExpenseAccountId: "sales" }] });
        await postForeignInvoiceCommand(db, ctx, { invoiceId: id, bookingRateId: "eur" });
      }
      await addDocument(db, ctx, "usd", { direction: "customer_invoice", partyId: "p1", minor: 500n, tax: 0, issued: -5, end: "open", via: "bank", later: 0 });
    });
    const { ledger } = await bothAgree(ctx);
    expect(ledger!.customers.open).toEqual([createMoney(1400n, "EUR", 2), usd(500n)]);
    expect(ledger!.largestDebtors.map(({ amount, customers }) => [amount.currency, amount.minorUnits, customers])).toEqual([["EUR", 700n, 2], ["EUR", 700n, 2], ["USD", 500n, 1]]);
  });

  it("for a company with nothing in it", async () => {
    const totals = await bothAgree(await freshCompany(test));
    expect(buildBrief(totals).findings).toEqual([]);
    expect(buildBrief(totals).figures.cash).toEqual([usd(0n)]);
  });
});

describe("what the SQL reads", () => {
  it("joins whole lists by hash, also before PostgreSQL has statistics on a company", async () => {
    const ctx = await freshCompany(test);
    const joins = await tx(test, ctx, async (db) => {
      const setting = async () => (await db.execute<{ enable_nestloop: string }>(sql`SHOW enable_nestloop`)).rows[0]?.enable_nestloop;
      const before = await setting();
      await readBriefTotals(db, reader(ctx), TODAY);
      return [before, await setting()];
    });
    expect(joins).toEqual(["on", "off"]);
  });

  it("leaves out each part the reader may not see", async () => {
    const ctx = await freshCompany(test);
    const parts = (...permissions: Permission[]) =>
      tx(test, ctx, async (db) => Object.keys(await readBriefTotals(db, reader(ctx, permissions), TODAY)).filter((key) => !["days", "currency", "scale"].includes(key)).sort());
    expect(await parts("accounting:read")).toEqual(["ledger"]);
    // The stock levels need inventory alone (specs/reorder-rules.spec.md §6).
    expect(await parts("inventory:read")).toEqual(["stockLow"]);
    expect(await parts("accounting:read", "inventory:read")).toEqual(["ledger", "stockLow", "stockValue"]);
    expect(await parts("crm:read")).toEqual(["openDeals"]);
    expect(await parts("purchase:read")).toEqual(["openPurchaseOrders"]);
  });

  it("adds up one company only, also for a role that row-level security does not stop", async () => {
    const [mine, other] = [await freshCompany(test), await freshCompany(test)];
    const sale: Doc = { direction: "customer_invoice", partyId: "p1", minor: 5000n, tax: 0, issued: -20, end: "part", via: "till", later: 1 };
    await tx(test, mine, (db) => addDocument(db, mine, "same-id", sale));
    await tx(test, other, async (db) => {
      await addDocument(db, other, "same-id", { ...sale, minor: 70000n });
      await createLocation(db, other, { id: "vendor", code: "VEN", name: "Vendor", type: "vendor" });
      await createLocation(db, other, { id: "stock", code: "STK", name: "Stock", type: "internal" });
      await createProduct(db, other, { id: "widget", sku: "W-1", name: "Widget", uom: "ea", tracking: "none", costingMethod: "fifo" });
      await createPurchaseOrder(db, other, { id: "po", vendorPartyId: "p1", currency: "USD" as CurrencyCode, scale: 2, orderDate: dayOf(-10), lines: [{ lineId: "po-L1", productId: "widget", description: "Widget", orderedQty: "10", unitPrice: usd(333n), taxRateBps: 0, accountId: "rent" }] });
      await sendRfqCommand(db, other, "po");
      await confirmPurchaseOrderCommand(db, other, { orderId: "po", confirmedDate: dayOf(-9) });
      await receiveLineCommand(db, other, { orderId: "po", lineId: "po-L1", quantity: "4", receiveDate: dayOf(-5), vendorLocationId: "vendor", destLocationId: "stock", moveId: "in" });
      await createOpportunity(db, other, { id: "deal", partyId: "p1", ownerId: "someone", title: "Deal", stageId: "lead", expectedRevenue: usd(900n), probabilityBps: 5000, probabilitySource: "manual" });
    });
    const expected = await bothAgree(mine);
    expect(expected.ledger!.customers.open).toEqual([usd(2500n)]);
    await ownerQuery(test, "ALTER ROLE ozeno_app BYPASSRLS");
    try {
      expect(await tx(test, mine, (db) => readBriefTotals(db, reader(mine), TODAY))).toEqual(expected);
    } finally {
      await ownerQuery(test, "ALTER ROLE ozeno_app NOBYPASSRLS");
    }
  });
});
