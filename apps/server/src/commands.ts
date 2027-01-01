import { randomUUID } from "node:crypto";
import { z } from "zod";
import { computeTrialBalance, type Invoice } from "@ozeno/accounting";
import { createMoney, toDecimalString, verifyAuditChain, type DecimalString } from "@ozeno/kernel";
import {
  defineCommand,
  loadAuditChain,
  loadJournalEntries,
  loadJournalEntry,
  type AuthorizedContext,
  type OzenoDb,
} from "@ozeno/kernel/db";
import { loadLedger, postInvoiceCommand, SubledgerError } from "@ozeno/accounting/pg";
import { advanceStage, invoiceSalesOrder } from "@ozeno/crm/pg";
import { loadInventoryState } from "@ozeno/inventory/pg";
import { billPurchaseOrderCommand, receiveLineCommand } from "@ozeno/purchase/pg";
import { withoutPurchaseCost } from "./costs.js";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const quantity = z.string().regex(/^(?!0+(?:\.0+)?$)\d{1,14}(?:\.\d{1,6})?$/);
const nonEmpty = z.string().trim().min(1);

/**
 * Ledger data a command may return. Sent only to callers who can read the ledger; otherwise the
 * response omits the fields entirely.
 */
async function ledgerFields(db: OzenoDb, ctx: AuthorizedContext) {
  if (!ctx.permissions.has("accounting:read")) {
    return {};
  }
  const entries = await loadJournalEntries(db, ctx);
  const auditChain = await loadAuditChain(db, ctx);
  return {
    trialBalance: computeTrialBalance(entries),
    auditChainValid: verifyAuditChain(auditChain),
  };
}

async function entryOf(db: OzenoDb, ctx: AuthorizedContext, entryId: string | null | undefined) {
  if (!ctx.permissions.has("accounting:read") || entryId === undefined || entryId === null) {
    return {};
  }
  const entry = await loadJournalEntry(db, ctx, entryId);
  return entry === undefined ? {} : { entry };
}

const advanceInput = z
  .object({
    opportunityId: nonEmpty,
    targetStageId: nonEmpty,
    probabilityBps: z.number().int().min(0).max(10_000).optional(),
    probabilitySource: z.enum(["stage_default", "manual", "ai_predicted"]).optional(),
    lostReason: nonEmpty.optional(),
  })
  .strict();

export const advanceOpportunity = defineCommand({
  name: "crm.opportunity.advance",
  permissions: ["crm:write"],
  input: advanceInput,
  async run(db, ctx, input) {
    const result = await advanceStage(db, ctx, {
      opportunityId: input.opportunityId,
      targetStageId: input.targetStageId,
      ...(input.probabilityBps === undefined ? {} : { probabilityBps: input.probabilityBps }),
      ...(input.probabilitySource === undefined ? {} : { probabilitySource: input.probabilitySource }),
      ...(input.lostReason === undefined ? {} : { lostReason: input.lostReason }),
    });
    return { opportunity: result.opportunity, event: result.event, ...(await ledgerFields(db, ctx)) };
  },
});

const invoiceInput = z
  .object({
    orderId: nonEmpty,
    issueDate: isoDate,
    dueDate: isoDate.optional(),
  })
  .strict();

/** Converts a confirmed sales order to an invoice and posts it, in one transaction. */
export const invoiceAndPostOrder = defineCommand({
  name: "crm.order.invoice_and_post",
  permissions: ["crm:invoice"],
  input: invoiceInput,
  async run(db, ctx, input) {
    const converted = await invoiceSalesOrder(db, ctx, {
      orderId: input.orderId,
      invoiceId: randomUUID(),
      issueDate: input.issueDate,
      ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
    });
    const invoice: Invoice = await postInvoiceCommand(db, ctx, {
      invoiceId: converted.draftInvoice.id,
      postingDate: input.issueDate,
    });
    return {
      order: converted.order,
      invoice,
      ...(await entryOf(db, ctx, invoice.postedEntryId)),
      ...(await ledgerFields(db, ctx)),
    };
  },
});

const receiveInput = z
  .object({
    orderId: nonEmpty,
    lineId: nonEmpty,
    quantity,
    receiveDate: isoDate,
    lotNumber: nonEmpty.optional(),
    vendorLocationId: nonEmpty.optional(),
    destLocationId: nonEmpty.optional(),
  })
  .strict();

/** Picks the first active location of `type`, in code order, when the caller names none. */
async function defaultLocation(db: OzenoDb, ctx: AuthorizedContext, type: "vendor" | "internal") {
  const state = await loadInventoryState(db, ctx);
  const candidate = state.locations
    .filter((location) => location.type === type && location.isActive)
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))[0];
  if (candidate === undefined) {
    throw new SubledgerError(`No active ${type} location is configured`);
  }
  return candidate.id;
}

/** Receives a purchase order line into stock and posts the valued receipt. */
export const receivePurchaseLine = defineCommand({
  name: "purchase.order.receive_line",
  permissions: ["purchase:receive"],
  input: receiveInput,
  async run(db, ctx, input) {
    const vendorLocationId = input.vendorLocationId ?? (await defaultLocation(db, ctx, "vendor"));
    const destLocationId = input.destLocationId ?? (await defaultLocation(db, ctx, "internal"));
    const received = await receiveLineCommand(db, ctx, {
      orderId: input.orderId,
      lineId: input.lineId,
      quantity: input.quantity,
      receiveDate: input.receiveDate,
      vendorLocationId,
      destLocationId,
      moveId: randomUUID(),
      ...(input.lotNumber === undefined ? {} : { lotNumber: input.lotNumber }),
    });
    return {
      order: ctx.permissions.has("accounting:read") ? received.order : withoutPurchaseCost(received.order),
      move: received.move,
      ...(await entryOf(db, ctx, received.entry.id)),
      ...(await ledgerFields(db, ctx)),
    };
  },
});

const billInput = z
  .object({
    orderId: nonEmpty,
    issueDate: isoDate,
    dueDate: isoDate.optional(),
    maxPriceVarianceBps: z.number().int().min(0).max(10_000),
    allowOverReceiptBilling: z.boolean().optional(),
    lines: z
      .array(
        z
          .object({
            lineId: nonEmpty,
            billedQty: quantity,
            billedUnitPriceMinor: z.string().regex(/^\d+$/),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

/** Three-way matches a vendor bill against a purchase order, then posts it, in one transaction. */
export const billAndPostOrder = defineCommand({
  name: "purchase.order.bill_and_post",
  permissions: ["purchase:write", "accounting:write"],
  input: billInput,
  async run(db, ctx, input) {
    const ledger = await loadLedger(db, ctx);
    const billed = await billPurchaseOrderCommand(db, ctx, input.orderId, {
      billId: randomUUID(),
      issueDate: input.issueDate,
      ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
      lines: input.lines.map((line) => ({
        lineId: line.lineId,
        billedQty: toDecimalString(line.billedQty) as DecimalString,
        billedUnitPrice: createMoney(BigInt(line.billedUnitPriceMinor), ledger.functionalCurrency, ledger.scale),
      })),
      tolerance: {
        maxPriceVarianceBps: input.maxPriceVarianceBps,
        ...(input.allowOverReceiptBilling === undefined ? {} : { allowOverReceiptBilling: input.allowOverReceiptBilling }),
      },
    });
    const bill = await postInvoiceCommand(db, ctx, { invoiceId: billed.billId, postingDate: input.issueDate });
    return {
      order: billed.order,
      bill,
      match: billed.match,
      ...(await entryOf(db, ctx, bill.postedEntryId)),
      ...(await ledgerFields(db, ctx)),
    };
  },
});
