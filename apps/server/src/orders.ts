import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createMoney } from "@ozeno/kernel";
import { defineCommand, FieldConflictError, type AuthorizedContext } from "@ozeno/kernel/db";
import { loadLedger, loadPostingSettings, SubledgerError } from "@ozeno/accounting/pg";
import {
  cancelSalesOrderCommand,
  confirmSalesOrderCommand,
  createOpportunity,
  createSalesOrder,
  loadOpportunity,
  loadStages,
} from "@ozeno/crm/pg";
import { loadProduct, requireValuationAccounts } from "@ozeno/inventory/pg";
import type { PurchaseOrder } from "@ozeno/purchase";
import { cancelPurchaseOrderCommand, confirmPurchaseOrderCommand, createPurchaseOrder } from "@ozeno/purchase/pg";
import { proposedByAgent } from "./commands.js";
import { withoutPurchaseCost } from "./costs.js";
import { basisPoints, isoDate, linesOf, minorUnits, newId, quantity, recordId, text } from "./inputs.js";

/**
 * Deals and orders (specs/setup.spec.md §4). An order starts as a draft and its lines never change: a
 * mistake is cancelled and entered again. Everything is in the company's currency.
 */

export const addOpportunity = defineCommand({
  name: "crm.opportunity.create",
  permissions: ["crm:write"],
  input: z
    .object({
      id: newId,
      partyId: recordId,
      title: text(200),
      expectedRevenueMinor: minorUnits,
      stageId: recordId.optional(),
      probabilityBps: basisPoints.optional(),
      expectedCloseDate: isoDate.optional(),
    })
    .strict(),
  async run(db, ctx, input) {
    const ledger = await loadLedger(db, ctx);
    const stages = (await loadStages(db, ctx)).filter((stage) => stage.category === "open");
    // Won and lost are results: a deal gets there by moving, which also asks why it was lost.
    const stage = input.stageId === undefined ? stages[0] : stages.find((candidate) => candidate.id === input.stageId);
    if (stage === undefined) {
      throw input.stageId === undefined ? new SubledgerError("This company has no open deal stage") : new FieldConflictError("stageId", "A new deal starts in an open stage");
    }
    const opportunity = await createOpportunity(db, ctx, {
      id: input.id ?? randomUUID(),
      partyId: input.partyId,
      ownerId: ctx.actorId,
      title: input.title,
      stageId: stage.id,
      expectedRevenue: createMoney(BigInt(input.expectedRevenueMinor), ledger.functionalCurrency, ledger.scale),
      probabilityBps: input.probabilityBps ?? stage.defaultProbabilityBps,
      probabilitySource: input.probabilityBps === undefined ? "stage_default" : proposedByAgent(ctx) ? "ai_predicted" : "manual",
      ...(input.expectedCloseDate === undefined ? {} : { expectedCloseDate: input.expectedCloseDate }),
    });
    return { opportunity };
  },
});

/* ---- Sales orders ---- */

const orderIdInput = z.object({ orderId: recordId }).strict();
const confirmInput = z.object({ orderId: recordId, confirmedDate: isoDate }).strict();

export const addSalesOrder = defineCommand({
  name: "crm.order.create",
  permissions: ["crm:write"],
  input: z
    .object({
      id: newId,
      partyId: recordId,
      opportunityId: recordId.optional(),
      orderDate: isoDate,
      validUntil: isoDate.optional(),
      lines: linesOf(z.object({ productId: recordId.optional(), description: text(500), quantity, unitPriceMinor: minorUnits, discountBps: basisPoints.default(0), taxRateBps: basisPoints }).strict()),
    })
    .strict(),
  async run(db, ctx, input) {
    const ledger = await loadLedger(db, ctx);
    const { salesAccountId } = await loadPostingSettings(db, ctx);
    if (salesAccountId === undefined) {
      throw new SubledgerError("This company has no sales account yet. Someone with the accountant role can choose it in Settings, under Default accounts");
    }
    if (input.opportunityId !== undefined && (await loadOpportunity(db, ctx, input.opportunityId)).partyId !== input.partyId) {
      throw new FieldConflictError("opportunityId", "This deal is with another customer");
    }
    const order = await createSalesOrder(db, ctx, {
      id: input.id ?? randomUUID(),
      partyId: input.partyId,
      ...(input.opportunityId === undefined ? {} : { opportunityId: input.opportunityId }),
      currency: ledger.functionalCurrency,
      scale: ledger.scale,
      orderDate: input.orderDate,
      ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
      lines: input.lines.map((line) => ({
        ...(line.productId === undefined ? {} : { productId: line.productId }),
        description: line.description,
        quantity: line.quantity,
        unitPrice: createMoney(BigInt(line.unitPriceMinor), ledger.functionalCurrency, ledger.scale),
        discountBps: line.discountBps,
        taxRateBps: line.taxRateBps,
        revenueAccountId: salesAccountId,
      })),
    });
    return { order };
  },
});

export const confirmSale = defineCommand({
  name: "crm.order.confirm",
  permissions: ["crm:write"],
  input: confirmInput,
  run: async (db, ctx, input) => ({ order: await confirmSalesOrderCommand(db, ctx, input) }),
});

export const cancelSale = defineCommand({
  name: "crm.order.cancel",
  permissions: ["crm:write"],
  input: orderIdInput,
  run: async (db, ctx, input) => ({ order: await cancelSalesOrderCommand(db, ctx, input.orderId) }),
});

/* ---- Purchase orders ---- */

const visiblePurchase = (ctx: AuthorizedContext, order: PurchaseOrder) => ({ order: ctx.permissions.has("accounting:read") ? order : withoutPurchaseCost(order) });

export const addPurchaseOrder = defineCommand({
  name: "purchase.order.create",
  permissions: ["purchase:write"],
  input: z
    .object({
      id: newId,
      vendorPartyId: recordId,
      orderDate: isoDate,
      expectedDate: isoDate.optional(),
      /** The product's name is used when a line has no description of its own. */
      lines: linesOf(z.object({ productId: recordId, description: text(500).optional(), quantity, unitPriceMinor: minorUnits, taxRateBps: basisPoints }).strict()),
    })
    .strict(),
  async run(db, ctx, input) {
    const ledger = await loadLedger(db, ctx);
    const { stockInterimAccountId } = await requireValuationAccounts(db, ctx);
    const names = new Map<string, string>();
    for (const productId of new Set(input.lines.map((line) => line.productId))) {
      names.set(productId, (await loadProduct(db, ctx, productId)).name);
    }
    const order = await createPurchaseOrder(db, ctx, {
      id: input.id ?? randomUUID(),
      vendorPartyId: input.vendorPartyId,
      currency: ledger.functionalCurrency,
      scale: ledger.scale,
      orderDate: input.orderDate,
      ...(input.expectedDate === undefined ? {} : { expectedDate: input.expectedDate }),
      lines: input.lines.map((line) => ({
        productId: line.productId,
        description: line.description ?? names.get(line.productId)!,
        orderedQty: line.quantity,
        unitPrice: createMoney(BigInt(line.unitPriceMinor), ledger.functionalCurrency, ledger.scale),
        taxRateBps: line.taxRateBps,
        accountId: stockInterimAccountId,
      })),
    });
    return visiblePurchase(ctx, order);
  },
});

export const confirmPurchase = defineCommand({
  name: "purchase.order.confirm",
  permissions: ["purchase:write"],
  input: confirmInput,
  run: async (db, ctx, input) => visiblePurchase(ctx, await confirmPurchaseOrderCommand(db, ctx, input)),
});

export const cancelPurchase = defineCommand({
  name: "purchase.order.cancel",
  permissions: ["purchase:write"],
  input: orderIdInput,
  run: async (db, ctx, input) => visiblePurchase(ctx, await cancelPurchaseOrderCommand(db, ctx, input.orderId)),
});
