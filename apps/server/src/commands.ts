import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Invoice } from "@ozeno/accounting";
import { createMoney, toDecimalString, type DecimalString } from "@ozeno/kernel";
import {
  defineCommand,
  loadJournalEntry,
  type AuthorizedContext,
  type OzenoDb,
} from "@ozeno/kernel/db";
import { loadLedger, postInvoiceCommand, SubledgerError } from "@ozeno/accounting/pg";
import { advanceStage, invoiceSalesOrder } from "@ozeno/crm/pg";
import { findDefaultLocation } from "@ozeno/inventory/pg";
import { billPurchaseOrderCommand, receiveLineCommand, savePurchaseSettings } from "@ozeno/purchase/pg";
import { withoutPurchaseCost } from "./costs.js";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const quantity = z.string().regex(/^(?!0+(?:\.0+)?$)\d{1,14}(?:\.\d{1,6})?$/);
const nonEmpty = z.string().trim().min(1);

/** The posted entry, only for callers who can read the ledger. */
async function entryOf(db: OzenoDb, ctx: AuthorizedContext, entryId: string | null | undefined) {
  if (!ctx.permissions.has("accounting:read") || entryId === undefined || entryId === null) {
    return {};
  }
  const entry = await loadJournalEntry(db, ctx, entryId);
  return entry === undefined ? {} : { entry };
}

/** True for an agent, and for a person approving what an agent proposed. */
function proposedByAgent(ctx: AuthorizedContext): boolean {
  return ctx.actorType === "agent" || ctx.agentId !== undefined;
}

const advanceInput = z
  .object({
    opportunityId: nonEmpty,
    targetStageId: nonEmpty,
    probabilityBps: z.number().int().min(0).max(10_000).optional(),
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
      // Without a number the stage's default applies, and is labelled so.
      ...(input.probabilityBps === undefined
        ? {}
        : { probabilityBps: input.probabilityBps, probabilitySource: proposedByAgent(ctx) ? ("ai_predicted" as const) : ("manual" as const) }),
      ...(input.lostReason === undefined ? {} : { lostReason: input.lostReason }),
    });
    return { opportunity: result.opportunity, event: result.event };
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

async function defaultLocation(db: OzenoDb, ctx: AuthorizedContext, type: "vendor" | "internal"): Promise<string> {
  const id = await findDefaultLocation(db, ctx, type);
  if (id === undefined) {
    throw new SubledgerError(`No active ${type} location is configured`);
  }
  return id;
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
    };
  },
});

const billInput = z
  .object({
    orderId: nonEmpty,
    issueDate: isoDate,
    dueDate: isoDate.optional(),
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
    });
    const bill = await postInvoiceCommand(db, ctx, { invoiceId: billed.billId, postingDate: input.issueDate });
    return {
      order: billed.order,
      bill,
      match: billed.match,
      ...(await entryOf(db, ctx, bill.postedEntryId)),
    };
  },
});

/** Sets the limits vendor bills are checked against. Owners only, so whoever bills cannot loosen them. */
export const savePurchasingSettings = defineCommand({
  name: "purchase.settings.save",
  permissions: ["company:configure"],
  input: z
    .object({ maxPriceVarianceBps: z.number().int().min(0).max(10_000), allowUnreceivedBilling: z.boolean() })
    .strict(),
  run: (db, ctx, input) => savePurchaseSettings(db, ctx, input),
});
