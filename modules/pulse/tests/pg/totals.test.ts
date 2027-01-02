import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import fc from "fast-check";
import type { Account } from "@ozeno/accounting";
import type { CurrencyCode, SecurityContext } from "@ozeno/kernel";
import { createMoney } from "@ozeno/kernel";
import { createAccount, createCompany, createFiscalPeriod, createParty, loadAccounts, loadJournalEntries, loadParties, type AuthorizedContext, type OzenoDb, type Permission } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, ownerQuery, scopeOf, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { applyPaymentCommand, createDraftInvoice, findPostingSettings, listInvoices, postInvoiceCommand, postJournalCommand, reversePaymentCommand, savePostingSettings, voidInvoiceCommand } from "@ozeno/accounting/pg";
import { createOpportunity, listOpportunities, loadStages, seedDefaultPipeline } from "@ozeno/crm/pg";
import { createLocation, createProduct, loadInventoryState, loadValuationAccounts, postStockMove, saveInventorySettings } from "@ozeno/inventory/pg";
import { confirmPurchaseOrderCommand, createPurchaseOrder, listPurchaseOrders, receiveLineCommand, sendRfqCommand } from "@ozeno/purchase/pg";
import { buildBrief, computeTotals, type PulseConfig, type PulseSource } from "../../src/index.js";
import { readBriefTotals } from "../../src/pg/index.js";

/** I-PULSE-08: PostgreSQL and the lists in memory add up to the same totals (specs/pulse-slice2.spec.md). */

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

const TODAY = "2026-04-30";
const usd = (minor: bigint) => createMoney(minor, "USD", 2);
const dayOf = (offset: number) => new Date(Date.parse(TODAY) + offset * 86_400_000).toISOString().slice(0, 10);
const READS: readonly Permission[] = ["accounting:read", "crm:read", "inventory:read", "purchase:read"];
const reader = (ctx: SecurityContext, permissions = READS): AuthorizedContext => ({ ...ctx, permissions: new Set(permissions) });

const ACCOUNTS = [
  ["bank", "1000", "asset"],
  ["till", "1050", "asset"],
  ["ar", "1100", "asset"],
  ["tax-in", "1200", "asset"],
  ["inv", "1300", "asset"],
  ["ap", "2100", "liability"],
  ["tax-out", "2200", "liability"],
  ["interim", "2300", "liability"],
  ["equity", "3000", "equity"],
  ["sales", "4000", "revenue"],
  ["service", "4100", "revenue"],
  ["cogs", "5100", "expense"],
  ["loss", "5200", "expense"],
  ["ppv", "5300", "expense"],
  ["rent", "6000", "expense"],
] as const;

async function freshCompany(options: { readonly cash?: boolean; readonly stock?: boolean } = {}): Promise<SecurityContext> {
  const hex = randomBytes(6).toString("hex");
  const ctx: SecurityContext = { tenantId: `t-${hex}`, companyId: `c-${hex}`, actorType: "human", actorId: `actor-${hex}` };
  await tx(test, ctx, async (db) => {
    await createCompany(db, ctx, { name: "Pulse Co", functionalCurrency: "USD", scale: 2 });
    for (const [id, code, type] of ACCOUNTS) {
      await createAccount(db, ctx, { id, code, name: `Account ${id}`, type, ...(id === "bank" && options.cash !== false ? { isCash: true } : {}) });
    }
    await createFiscalPeriod(db, ctx, { id: "FY2026", startDate: "2026-01-01", endDate: "2026-12-31" });
    await savePostingSettings(db, ctx, { arAccountId: "ar", apAccountId: "ap", taxPayableAccountId: "tax-out", taxReceivableAccountId: "tax-in" });
    if (options.stock !== false) {
      await saveInventorySettings(db, ctx, { inventoryAssetAccountId: "inv", stockInterimAccountId: "interim", cogsAccountId: "cogs", inventoryLossAccountId: "loss", purchasePriceVarianceAccountId: "ppv" });
    }
    for (const id of ["p1", "p2", "p3", "P4"]) {
      await createParty(db, ctx, { id, kind: "organization", name: `Contact ${id}` });
    }
    await seedDefaultPipeline(db, ctx);
  });
  return ctx;
}

/** The whole company as lists, which the server never loads. */
async function loadSource(db: OzenoDb, ctx: SecurityContext): Promise<{ readonly source: PulseSource; readonly config: PulseConfig }> {
  const posting = await findPostingSettings(db, ctx);
  const stock = await loadValuationAccounts(db, ctx);
  const accounts = await loadAccounts(db, ctx);
  return {
    source: {
      accounts: accounts.map((account) => ({ ...scopeOf(ctx), id: account.id, code: account.code, name: account.name, type: account.type as Account["type"], isActive: account.isActive })),
      parties: await loadParties(db, ctx),
      journalEntries: await loadJournalEntries(db, ctx),
      invoices: await listInvoices(db, ctx),
      opportunities: await listOpportunities(db, ctx),
      pipelineStages: await loadStages(db, ctx),
      inventory: await loadInventoryState(db, ctx),
      purchaseOrders: await listPurchaseOrders(db, ctx),
    },
    config: {
      currency: "USD" as CurrencyCode,
      scale: 2,
      cashAccountIds: accounts.filter((account) => account.isCash).map((account) => account.id),
      documentAccountIds: [posting?.accounts.arAccountId, posting?.accounts.taxReceivableAccountId, stock?.inventoryAssetAccountId].filter((id) => id !== undefined),
      ...(stock === undefined ? {} : { cogsAccountId: stock.cogsAccountId, stockInterimAccountId: stock.stockInterimAccountId }),
      ...(stock?.purchasePriceVarianceAccountId === undefined ? {} : { purchasePriceVarianceAccountId: stock.purchasePriceVarianceAccountId }),
    },
  };
}

/** Both answers for one day, after checking that they are equal. */
async function bothAgree(ctx: SecurityContext, today = TODAY) {
  return tx(test, ctx, async (db) => {
    const fromSql = await readBriefTotals(db, reader(ctx), today);
    const { source, config } = await loadSource(db, ctx);
    expect(fromSql).toEqual(computeTotals(ctx, source, config, today));
    return fromSql;
  });
}

interface Doc {
  readonly direction: "customer_invoice" | "vendor_bill";
  readonly partyId: string;
  readonly minor: bigint;
  readonly tax: number;
  readonly issued: number;
  readonly due?: number;
  readonly end: "draft" | "open" | "voided" | "part" | "paid" | "reversed";
  readonly via: "bank" | "till";
  readonly later: number;
}

async function addDocument(db: OzenoDb, ctx: SecurityContext, id: string, doc: Doc): Promise<void> {
  const issueDate = dayOf(doc.issued);
  const invoice = await createDraftInvoice(db, ctx, {
    id,
    direction: doc.direction,
    partyId: doc.partyId,
    currency: "USD" as CurrencyCode,
    scale: 2,
    issueDate,
    ...(doc.due === undefined ? {} : { dueDate: dayOf(doc.issued + doc.due) }),
    lines: [{ description: "Work", quantity: "1", unitPrice: usd(doc.minor), taxRateBps: doc.tax, revenueOrExpenseAccountId: doc.direction === "customer_invoice" ? "sales" : "rent" }],
  });
  if (doc.end === "draft") {
    return;
  }
  await postInvoiceCommand(db, ctx, { invoiceId: invoice.id, postingDate: issueDate });
  const laterDate = dayOf(doc.issued + doc.later);
  if (doc.end === "voided") {
    await voidInvoiceCommand(db, ctx, { invoiceId: id, reversalDate: laterDate });
  } else if (doc.end !== "open") {
    const total = doc.minor + (doc.minor * BigInt(doc.tax) + 5000n) / 10_000n;
    await applyPaymentCommand(db, ctx, { invoiceId: id, paymentId: `${id}-pay`, amount: usd(doc.end === "part" ? total / 2n : total), paymentDate: laterDate, cashAccountId: doc.via });
    if (doc.end === "reversed") {
      await reversePaymentCommand(db, ctx, { paymentId: `${id}-pay`, reversalDate: dayOf(doc.issued + doc.later * 2) });
    }
  }
}

const docArb: fc.Arbitrary<Doc> = fc.record(
  {
    direction: fc.constantFrom("customer_invoice" as const, "vendor_bill" as const),
    partyId: fc.constantFrom("p1", "p2", "p3", "P4"),
    minor: fc.oneof(fc.constantFrom(100n, 1000n), fc.bigInt({ min: 2n, max: 10n ** 12n })),
    tax: fc.constantFrom(0, 1000, 1100),
    issued: fc.integer({ min: -90, max: 3 }),
    due: fc.integer({ min: 0, max: 45 }),
    end: fc.constantFrom("draft" as const, "open" as const, "voided" as const, "part" as const, "paid" as const, "reversed" as const),
    via: fc.constantFrom("bank" as const, "till" as const),
    later: fc.integer({ min: 0, max: 40 }),
  },
  { requiredKeys: ["direction", "partyId", "minor", "tax", "issued", "end", "via", "later"] },
);

const entryArb = fc.record({
  debit: fc.constantFrom("bank", "till", "cogs", "ppv", "interim", "rent", "sales"),
  credit: fc.constantFrom("sales", "service", "equity", "interim", "bank", "ppv", "cogs"),
  minor: fc.bigInt({ min: 1n, max: 10n ** 12n }),
  day: fc.constantFrom(-61, -60, -59, -31, -30, -29, -1, 0, 1),
});

const dealArb = fc.record({
  minor: fc.bigInt({ min: 0n, max: 10n ** 10n }),
  probabilityBps: fc.integer({ min: 1, max: 9999 }),
  currency: fc.constantFrom("USD", "EUR"),
});

describe("I-PULSE-08: the SQL totals equal the totals over lists", () => {
  it("for random invoices, payments, entries and deals, on days around today", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(docArb, { minLength: 1, maxLength: 12 }), fc.array(entryArb, { maxLength: 10 }), fc.array(dealArb, { maxLength: 4 }), fc.boolean(), fc.boolean(), async (docs, entries, deals, cash, stock) => {
        const ctx = await freshCompany({ cash, stock });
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
        for (const today of [dayOf(-30), TODAY, dayOf(20)]) {
          await bothAgree(ctx, today);
        }
      }),
      { numRuns: 40 },
    );
  }, 240_000);

  it("for stock and purchase orders", async () => {
    const ctx = await freshCompany();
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
    const ctx = await freshCompany();
    await tx(test, ctx, async (db) => {
      for (const partyId of ["p1", "p2", "P4"]) {
        await addDocument(db, ctx, `doc-${partyId}`, { direction: "customer_invoice", partyId, minor: 500n, tax: 0, issued: -5, end: "open", via: "bank", later: 0 });
      }
    });
    expect((await bothAgree(ctx)).ledger!.largestDebtors.map(({ contact }) => contact.id)).toEqual(["P4", "p1"]);
  });

  it("for a company with nothing in it", async () => {
    const totals = await bothAgree(await freshCompany());
    expect(buildBrief(totals).findings).toEqual([]);
    expect(buildBrief(totals).figures.cash).toEqual([usd(0n)]);
  });
});

describe("what the SQL reads", () => {
  it("leaves out each part the reader may not see", async () => {
    const ctx = await freshCompany();
    const parts = (...permissions: Permission[]) =>
      tx(test, ctx, async (db) => Object.keys(await readBriefTotals(db, reader(ctx, permissions), TODAY)).filter((key) => !["days", "currency", "scale"].includes(key)).sort());
    expect(await parts("accounting:read")).toEqual(["ledger"]);
    expect(await parts("inventory:read")).toEqual([]);
    expect(await parts("accounting:read", "inventory:read")).toEqual(["ledger", "stockValue"]);
    expect(await parts("crm:read")).toEqual(["openDeals"]);
    expect(await parts("purchase:read")).toEqual(["openPurchaseOrders"]);
  });

  it("adds up one company only, also for a role that row-level security does not stop", async () => {
    const [mine, other] = [await freshCompany(), await freshCompany()];
    const sale: Doc = { direction: "customer_invoice", partyId: "p1", minor: 5000n, tax: 0, issued: -20, end: "part", via: "till", later: 1 };
    await tx(test, mine, (db) => addDocument(db, mine, "same-id", sale));
    await tx(test, other, async (db) => {
      await addDocument(db, other, "same-id", { ...sale, minor: 70000n });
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
