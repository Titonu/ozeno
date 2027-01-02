import { findDefaultLocation, loadReorderRules } from "@ozeno/inventory/pg";
import { listSalesOrders } from "@ozeno/crm/pg";
import type { DecimalString } from "@ozeno/kernel";
import { randomBytes } from "node:crypto";
import fc from "fast-check";
import { computeInvoiceTotals, type Account } from "@ozeno/accounting";
import { createMoney, type CurrencyCode, type SecurityContext } from "@ozeno/kernel";
import { createAccount, createCompany, createFiscalPeriod, createParty, loadAccounts, loadJournalEntries, loadParties, type AuthorizedContext, type OzenoDb, type Permission } from "@ozeno/kernel/db";
import { scopeOf, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { applyPaymentCommand, createDraftInvoice, findPostingSettings, listInvoices, postInvoiceCommand, reversePaymentCommand, savePostingSettings, voidInvoiceCommand } from "@ozeno/accounting/pg";
import { listOpportunities, loadStages, seedDefaultPipeline } from "@ozeno/crm/pg";
import { loadInventoryState, loadValuationAccounts, saveInventorySettings } from "@ozeno/inventory/pg";
import { listPurchaseOrders } from "@ozeno/purchase/pg";
import type { PulseConfig, PulseSource } from "../../src/index.js";

/** Companies with random records, for comparing what PostgreSQL adds up with the lists in memory. */

export const TODAY = "2026-04-30";
export const usd = (minor: bigint) => createMoney(minor, "USD", 2);
export const dayOf = (offset: number) => new Date(Date.parse(TODAY) + offset * 86_400_000).toISOString().slice(0, 10);
const READS: readonly Permission[] = ["accounting:read", "crm:read", "inventory:read", "purchase:read"];
export const reader = (ctx: SecurityContext, permissions = READS): AuthorizedContext => ({ ...ctx, permissions: new Set(permissions) });

const ACCOUNTS = [
  ["bank", "1000", "asset"],
  ["till", "1050", "asset"],
  ["safe", "1060", "asset"],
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

/** Two, as setup marks two. The till holds money as well, and nobody marked it. */
export const MARKED: readonly string[] = ["bank", "safe"];

export async function freshCompany(test: TestDatabase, options: { readonly cash?: boolean; readonly stock?: boolean } = {}): Promise<SecurityContext> {
  const hex = randomBytes(6).toString("hex");
  const ctx: SecurityContext = { tenantId: `t-${hex}`, companyId: `c-${hex}`, actorType: "human", actorId: `actor-${hex}` };
  await tx(test, ctx, async (db) => {
    await createCompany(db, ctx, { name: "Pulse Co", functionalCurrency: "USD", scale: 2 });
    for (const [id, code, type] of ACCOUNTS) {
      await createAccount(db, ctx, { id, code, name: `Account ${id}`, type, ...(MARKED.includes(id) && options.cash !== false ? { isCash: true } : {}) });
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

/** What the stock level calculation needs beyond the lists above. */
async function loadReorder(db: OzenoDb, ctx: SecurityContext): Promise<NonNullable<PulseSource["reorder"]> | undefined> {
  const locationId = await findDefaultLocation(db, ctx, "internal");
  if (locationId === undefined) {
    return undefined;
  }
  const voided = new Set((await listInvoices(db, ctx)).filter((invoice) => invoice.status === "voided").map((invoice) => invoice.id));
  const sales = (await listSalesOrders(db, ctx)).flatMap((order) =>
    order.lines.flatMap((line) =>
      line.productId === undefined
        ? []
        : [{ productId: line.productId, quantity: line.quantity as DecimalString, deliveredQty: (line.deliveredQty ?? "0") as DecimalString, orderStatus: order.status, invoiceVoided: order.invoiceId !== undefined && voided.has(order.invoiceId) }],
    ),
  );
  return { rules: await loadReorderRules(db, ctx), sales, locationId };
}

/** The whole company as lists, which the server never loads. */
export async function loadSource(db: OzenoDb, ctx: SecurityContext): Promise<{ readonly source: PulseSource; readonly config: PulseConfig }> {
  const posting = await findPostingSettings(db, ctx);
  const stock = await loadValuationAccounts(db, ctx);
  const accounts = await loadAccounts(db, ctx);
  const reorder = await loadReorder(db, ctx);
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
      ...(reorder === undefined ? {} : { reorder }),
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

export interface Doc {
  /** One, when left out. */
  readonly quantity?: string;
  readonly direction: "customer_invoice" | "vendor_bill";
  readonly partyId: string;
  readonly minor: bigint;
  readonly tax: number;
  /** Basis points. None, when left out. */
  readonly discount?: number;
  readonly issued: number;
  readonly due?: number;
  readonly end: "draft" | "open" | "voided" | "part" | "paid" | "reversed";
  readonly via: "bank" | "till";
  readonly later: number;
}

export async function addDocument(db: OzenoDb, ctx: SecurityContext, id: string, doc: Doc): Promise<void> {
  const issueDate = dayOf(doc.issued);
  const invoice = await createDraftInvoice(db, ctx, {
    id,
    direction: doc.direction,
    partyId: doc.partyId,
    currency: "USD" as CurrencyCode,
    scale: 2,
    issueDate,
    ...(doc.due === undefined ? {} : { dueDate: dayOf(doc.issued + doc.due) }),
    lines: [{ description: "Work", quantity: doc.quantity ?? "1", unitPrice: usd(doc.minor), discountBps: doc.discount ?? 0, taxRateBps: doc.tax, revenueOrExpenseAccountId: doc.direction === "customer_invoice" ? "sales" : "rent" }],
  });
  if (doc.end === "draft") {
    return;
  }
  await postInvoiceCommand(db, ctx, { invoiceId: invoice.id, postingDate: issueDate });
  const laterDate = dayOf(doc.issued + doc.later);
  if (doc.end === "voided") {
    await voidInvoiceCommand(db, ctx, { invoiceId: id, reversalDate: laterDate });
  } else if (doc.end !== "open") {
    const total = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale).grandTotal.minorUnits;
    await applyPaymentCommand(db, ctx, { invoiceId: id, paymentId: `${id}-pay`, amount: usd(doc.end === "part" ? total / 2n : total), paymentDate: laterDate, cashAccountId: doc.via });
    if (doc.end === "reversed") {
      await reversePaymentCommand(db, ctx, { paymentId: `${id}-pay`, reversalDate: dayOf(doc.issued + doc.later * 2) });
    }
  }
}

export const docArb: fc.Arbitrary<Doc> = fc.record(
  {
    direction: fc.constantFrom("customer_invoice" as const, "vendor_bill" as const),
    partyId: fc.constantFrom("p1", "p2", "p3", "P4"),
    quantity: fc.constantFrom("1", "2.5", "0.333333"),
    minor: fc.oneof(fc.constantFrom(100n, 1000n), fc.bigInt({ min: 10n, max: 10n ** 12n })),
    tax: fc.constantFrom(0, 1000, 1100),
    discount: fc.constantFrom(0, 1000, 3333),
    issued: fc.integer({ min: -90, max: 3 }),
    due: fc.integer({ min: 0, max: 45 }),
    end: fc.constantFrom("draft" as const, "open" as const, "voided" as const, "part" as const, "paid" as const, "reversed" as const),
    via: fc.constantFrom("bank" as const, "till" as const),
    later: fc.integer({ min: 0, max: 40 }),
  },
  { requiredKeys: ["direction", "quantity", "partyId", "minor", "tax", "issued", "end", "via", "later"] },
);

export const entryArb = fc.record({
  debit: fc.constantFrom("bank", "safe", "till", "cogs", "ppv", "interim", "rent", "sales"),
  credit: fc.constantFrom("sales", "service", "equity", "interim", "bank", "safe", "ppv", "cogs"),
  minor: fc.bigInt({ min: 1n, max: 10n ** 12n }),
  day: fc.constantFrom(-61, -60, -59, -31, -30, -29, -1, 0, 1),
});

export const dealArb = fc.record({
  minor: fc.bigInt({ min: 0n, max: 10n ** 10n }),
  probabilityBps: fc.integer({ min: 1, max: 9999 }),
  currency: fc.constantFrom("USD", "EUR"),
});
