import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { createMoney, type Money } from "@ozeno/kernel";
import { defineCommand, FieldConflictError, journalEntries, loadAccounts, type AuthorizedContext, type OzenoDb } from "@ozeno/kernel/db";
import {
  applyPaymentCommand,
  createDraftInvoice,
  loadLedger,
  loadPostingSettings,
  postInvoiceCommand,
  postJournalCommand,
  reversePaymentCommand,
  saveDefaultAccounts,
  SubledgerError,
  voidInvoiceCommand,
} from "@ozeno/accounting/pg";
import { loadValuationAccounts, postStockMove, requireActiveProducts, requireValuationAccounts, stockMoves } from "@ozeno/inventory/pg";
import { isMatchedBill } from "@ozeno/purchase/pg";
import { defaultLocation } from "./commands.js";
import { basisPoints, isoDate, linesOf, minorUnits, newId, positiveMinorUnits, quantity, recordId, text } from "./inputs.js";

/** Bills, payments, corrections and opening balances (specs/setup.spec.md §4). Posted entries are never edited. */

/** Turns minor units of the company's currency into money. */
async function companyMoney(db: OzenoDb, ctx: AuthorizedContext): Promise<(minor: string) => Money> {
  const ledger = await loadLedger(db, ctx);
  return (minor) => createMoney(BigInt(minor), ledger.functionalCurrency, ledger.scale);
}

/**
 * Receivable, payable, inventory and stock interim must agree with the documents behind them, so nobody
 * posts to them by hand.
 */
async function refuseDocumentAccounts(db: OzenoDb, ctx: AuthorizedContext, lines: readonly { readonly accountId: string }[]): Promise<void> {
  const { accounts } = await loadPostingSettings(db, ctx);
  const stock = await loadValuationAccounts(db, ctx);
  const kept = new Map([
    [accounts.arAccountId, "customer invoices"],
    [accounts.apAccountId, "supplier bills"],
    ...(stock === undefined ? [] : ([[stock.inventoryAssetAccountId, "stock movements"], [stock.stockInterimAccountId, "receipts and their bills"]] as const)),
  ]);
  lines.forEach((line, index) => {
    const source = kept.get(line.accountId);
    if (source !== undefined) {
      throw new FieldConflictError(`lines.${index}.accountId`, `This account is kept by ${source}, so nothing else can be posted to it`);
    }
  });
}

/** A second try of a request that was saved says so, whatever has changed since. */
export async function refuseRepeat(db: OzenoDb, ctx: AuthorizedContext, table: typeof journalEntries | typeof stockMoves, id: string | undefined): Promise<string> {
  if (id !== undefined && (await db.$count(table, and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId), eq(table.id, id)))) > 0) {
    throw new SubledgerError("This record already exists");
  }
  return id ?? randomUUID();
}

async function openingBalanceAccount(db: OzenoDb, ctx: AuthorizedContext): Promise<string> {
  const { openingBalanceAccountId } = await loadPostingSettings(db, ctx);
  if (openingBalanceAccountId === undefined) {
    throw new SubledgerError("This company has no opening balance account yet. Choose it in Settings, under Default accounts");
  }
  return openingBalanceAccountId;
}

/** An expense without a purchase order. Goods for stock go through a purchase order. */
export const postBill = defineCommand({
  name: "accounting.bill.post",
  permissions: ["accounting:write"],
  input: z
    .object({
      id: newId,
      partyId: recordId,
      issueDate: isoDate,
      dueDate: isoDate.optional(),
      lines: linesOf(z.object({ description: text(500), quantity, unitPriceMinor: minorUnits, taxRateBps: basisPoints, accountId: recordId }).strict()),
    })
    .strict(),
  async run(db, ctx, input) {
    const money = await companyMoney(db, ctx);
    const ledger = await loadLedger(db, ctx);
    await refuseDocumentAccounts(db, ctx, input.lines);
    const draft = await createDraftInvoice(db, ctx, {
      id: input.id ?? randomUUID(),
      direction: "vendor_bill",
      partyId: input.partyId,
      currency: ledger.functionalCurrency,
      scale: ledger.scale,
      issueDate: input.issueDate,
      ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
      lines: input.lines.map((line) => ({
        description: line.description,
        quantity: line.quantity,
        unitPrice: money(line.unitPriceMinor),
        taxRateBps: line.taxRateBps,
        revenueOrExpenseAccountId: line.accountId,
      })),
    });
    return { bill: await postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: input.issueDate }) };
  },
});

/* ---- Payments: they book money that already moved. Ozeno never moves money ---- */

async function requireMoneyAccount(db: OzenoDb, ctx: AuthorizedContext, accountId: string): Promise<void> {
  const { accounts } = await loadPostingSettings(db, ctx);
  const stock = await loadValuationAccounts(db, ctx);
  const account = (await loadAccounts(db, ctx)).find((candidate) => candidate.id === accountId);
  const others: readonly (string | undefined)[] = [accounts.arAccountId, accounts.taxReceivableAccountId, stock?.inventoryAssetAccountId];
  if (account === undefined || !account.isActive || account.type !== "asset" || others.includes(accountId)) {
    throw new FieldConflictError("accountId", "Choose an active bank or cash account");
  }
}

export const recordPayment = defineCommand({
  name: "accounting.payment.record",
  permissions: ["accounting:write"],
  input: z.object({ id: newId, invoiceId: recordId, amountMinor: positiveMinorUnits, paymentDate: isoDate, accountId: recordId }).strict(),
  async run(db, ctx, input) {
    const paymentId = await refuseRepeat(db, ctx, journalEntries, input.id);
    const money = await companyMoney(db, ctx);
    await requireMoneyAccount(db, ctx, input.accountId);
    const invoice = await applyPaymentCommand(db, ctx, {
      invoiceId: input.invoiceId,
      paymentId,
      amount: money(input.amountMinor),
      paymentDate: input.paymentDate,
      cashAccountId: input.accountId,
    });
    return { paymentId, invoice };
  },
});

export const reversePayment = defineCommand({
  name: "accounting.payment.reverse",
  permissions: ["accounting:write"],
  input: z.object({ paymentId: recordId, reversalDate: isoDate }).strict(),
  run: async (db, ctx, input) => ({ invoice: await reversePaymentCommand(db, ctx, input) }),
});

export const voidDocument = defineCommand({
  name: "accounting.invoice.void",
  permissions: ["accounting:write"],
  input: z.object({ invoiceId: recordId, voidDate: isoDate }).strict(),
  async run(db, ctx, input) {
    if (await isMatchedBill(db, ctx, input.invoiceId)) {
      throw new SubledgerError("This bill belongs to a purchase order, so it cannot be voided");
    }
    return { invoice: await voidInvoiceCommand(db, ctx, { invoiceId: input.invoiceId, reversalDate: input.voidDate }) };
  },
});

/* ---- Journal entries and opening balances ---- */

export const postJournal = defineCommand({
  name: "accounting.journal.post",
  permissions: ["accounting:write"],
  input: z
    .object({
      id: newId,
      entryDate: isoDate,
      memo: text(500),
      lines: linesOf(z.object({ accountId: recordId, side: z.enum(["debit", "credit"]), amountMinor: positiveMinorUnits }).strict(), 2),
    })
    .strict(),
  async run(db, ctx, input) {
    const id = await refuseRepeat(db, ctx, journalEntries, input.id);
    const money = await companyMoney(db, ctx);
    await refuseDocumentAccounts(db, ctx, input.lines);
    const entry = await postJournalCommand(db, ctx, {
      id,
      entryDate: input.entryDate,
      memo: input.memo,
      sourceType: "journal",
      sourceId: id,
      lines: input.lines.map(({ accountId, side, amountMinor }) => ({ accountId, side, amount: money(amountMinor) })),
    });
    return { entry };
  },
});

/** One unpaid invoice or bill from before the company used Ozeno, in full and without tax: that was booked then. */
export const postOpeningInvoice = defineCommand({
  name: "accounting.opening_invoice.post",
  permissions: ["accounting:write"],
  input: z
    .object({
      id: newId,
      direction: z.enum(["customer_invoice", "vendor_bill"]),
      partyId: recordId,
      /** What the document says, such as its old number. */
      description: text(500),
      issueDate: isoDate,
      dueDate: isoDate.optional(),
      postingDate: isoDate,
      amountMinor: positiveMinorUnits,
    })
    .strict(),
  async run(db, ctx, input) {
    if (input.postingDate < input.issueDate) {
      throw new FieldConflictError("postingDate", "The posting date cannot be before the date of the document");
    }
    const money = await companyMoney(db, ctx);
    const ledger = await loadLedger(db, ctx);
    const accountId = await openingBalanceAccount(db, ctx);
    const draft = await createDraftInvoice(db, ctx, {
      id: input.id ?? randomUUID(),
      direction: input.direction,
      partyId: input.partyId,
      currency: ledger.functionalCurrency,
      scale: ledger.scale,
      issueDate: input.issueDate,
      ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
      lines: [{ description: input.description, quantity: "1", unitPrice: money(input.amountMinor), taxRateBps: 0, revenueOrExpenseAccountId: accountId }],
    });
    return { invoice: await postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: input.postingDate }) };
  },
});

/** Stock the company already had. It arrives like a receipt, and a second entry moves the other side to opening balance. */
export const postOpeningStock = defineCommand({
  name: "inventory.opening_stock.post",
  permissions: ["inventory:write", "accounting:write"],
  input: z.object({ id: newId, productId: recordId, quantity, unitCostMinor: positiveMinorUnits, postingDate: isoDate }).strict(),
  async run(db, ctx, input) {
    const moveId = await refuseRepeat(db, ctx, stockMoves, input.id);
    const money = await companyMoney(db, ctx);
    const openingBalanceAccountId = await openingBalanceAccount(db, ctx);
    const { stockInterimAccountId } = await requireValuationAccounts(db, ctx);
    await requireActiveProducts(db, ctx, [input.productId]);
    const { entry } = await postStockMove(db, ctx, {
      id: moveId,
      productId: input.productId,
      sourceLocationId: await defaultLocation(db, ctx, "vendor"),
      destLocationId: await defaultLocation(db, ctx, "internal"),
      quantity: input.quantity,
      moveDate: input.postingDate,
      reference: "Opening stock",
      unitCost: money(input.unitCostMinor),
    });
    const received = entry?.lines.find((line) => line.accountId === stockInterimAccountId)?.credit;
    if (received === undefined) {
      throw new Error("Opening stock posted nothing to stock interim");
    }
    await postJournalCommand(db, ctx, {
      id: randomUUID(),
      entryDate: input.postingDate,
      memo: "Opening stock",
      sourceType: "opening_stock",
      sourceId: moveId,
      lines: [
        { accountId: stockInterimAccountId, side: "debit", amount: received },
        { accountId: openingBalanceAccountId, side: "credit", amount: received },
      ],
    });
    return { moveId };
  },
});

/** For companies from before these two existed. Setup chooses them for a new one. */
export const chooseDefaultAccounts = defineCommand({
  name: "accounting.default_accounts.save",
  permissions: ["accounting:write"],
  input: z.object({ salesAccountId: recordId, openingBalanceAccountId: recordId }).strict(),
  async run(db, ctx, input) {
    await saveDefaultAccounts(db, ctx, input);
    return { ok: true };
  },
});
