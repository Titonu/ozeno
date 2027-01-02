import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Invoice } from "@ozeno/accounting";
import type { StockLocation } from "@ozeno/inventory";
import { createMoney, toDecimalString } from "@ozeno/kernel";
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
import { amountOf, dateOf, idWords, minorUnits, quantity } from "./inputs.js";

const nonEmpty = z.string().trim().min(1);
const recordOf = (what: string, from: string, more?: string) => nonEmpty.describe(idWords(what, from, more));

/** The posted entry, only for callers who can read the ledger. */
export async function entryOf(db: OzenoDb, ctx: AuthorizedContext, entryId: string | null | undefined) {
  if (!ctx.permissions.has("accounting:read") || entryId === undefined || entryId === null) {
    return {};
  }
  const entry = await loadJournalEntry(db, ctx, entryId);
  return entry === undefined ? {} : { entry };
}

/** True for an agent, and for a person approving what an agent proposed. */
export function proposedByAgent(ctx: AuthorizedContext): boolean {
  return ctx.actorType === "agent" || ctx.agentId !== undefined;
}

const advanceInput = z
  .object({
    opportunityId: recordOf("the deal", "crm.opportunity.list"),
    targetStageId: recordOf("the stage it moves to", "crm.stage.list"),
    probabilityBps: z.number().int().min(0).max(10_000).describe("Chance of winning, in hundredths of a percent: 2500 is 25%. Left out, the stage's own chance is used.").optional(),
    lostReason: nonEmpty.describe("Why the deal was lost. Needed when it moves to a lost stage.").optional(),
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
    orderId: recordOf("the confirmed sales order", "crm.order.list"),
    issueDate: dateOf("Date of the invoice, also the day it is posted"),
    dueDate: dateOf("When it has to be paid").optional(),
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
    orderId: recordOf("the confirmed purchase order", "purchase.order.list"),
    lineId: recordOf("the line of that order", "purchase.order.get"),
    quantity,
    receiveDate: dateOf("The day the goods arrived"),
    lotNumber: nonEmpty.describe("The supplier's lot number, if the goods have one.").optional(),
    vendorLocationId: recordOf("the supplier's place in Ozeno", "supplierPlaces in purchase.order.get", "Leave out to use the usual one.").optional(),
    destLocationId: recordOf("the place the goods go to", "inventory.stock.list", "Left out, they go to the warehouse's stock room.").optional(),
  })
  .strict();

export async function defaultLocation(db: OzenoDb, ctx: AuthorizedContext, type: StockLocation["type"]): Promise<string> {
  const id = await findDefaultLocation(db, ctx, type);
  if (id === undefined) {
    throw new SubledgerError(`No active ${type.replaceAll("_", " ")} location is configured`);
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
    orderId: recordOf("the purchase order the bill is for", "purchase.order.list"),
    issueDate: dateOf("Date on the supplier's bill, also the day it is posted"),
    dueDate: dateOf("When it has to be paid").optional(),
    lines: z
      .array(
        z
          .object({
            lineId: recordOf("the purchase order line being billed", "purchase.order.get"),
            billedQty: quantity,
            billedUnitPriceMinor: amountOf(minorUnits, "Price of one unit on the bill, before tax"),
          })
          .strict(),
      )
      .min(1)
      .describe("What the bill charges for. At least one line."),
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
        billedQty: toDecimalString(line.billedQty),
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
