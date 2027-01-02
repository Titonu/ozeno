import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { toDecimalString, type CurrencyCode, type DecimalString, type Money, type SecurityContext } from "@ozeno/kernel";
import { appendAuditRow, requireActiveAccounts, requireActiveParty, toDecimal, type OzenoDb } from "@ozeno/kernel/db";
import { createDraftInvoice, loadLedger, loadPeriods, FunctionalCurrencyOnlyError } from "@ozeno/accounting/pg";
import { loadInventoryState, persistStockResult, requireActiveProducts, requireValuationAccounts, canonicalQuantity, type Scope } from "@ozeno/inventory/pg";
import {
  confirmPurchaseOrder,
  createMatchedVendorBill,
  receivePurchaseOrderLine,
  sendRfq,
  cancelPurchaseOrder,
  validatePurchaseOrder,
  type PurchaseOrder,
  type PurchaseOrderLine,
  type ReceiveLineResult,
  type ThreeWayMatchResult,
  type VendorBillMatchLine,
} from "../index.js";
import { purchaseBillLines, purchaseOrderLines, purchaseOrders } from "./tables.js";
import { loadPurchaseOrder, type LoadedPurchase } from "./load.js";
import { loadPurchaseSettings } from "./settings.js";

export type Actor = Scope & Pick<SecurityContext, "actorId" | "actorType" | "agentId">;

function dec(money: Money): string {
  return toDecimal(money.minorUnits, money.scale);
}

function scoped(table: { readonly tenantId: AnyPgColumn; readonly companyId: AnyPgColumn }, ctx: Scope) {
  return and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId));
}

/** Writes a purchase order's header status and each line's quantities (the pure result is the source of truth). */
async function persistOrder(db: OzenoDb, ctx: Actor, before: PurchaseOrder, after: PurchaseOrder): Promise<void> {
  if (before.status !== after.status) {
    await db
      .update(purchaseOrders)
      .set({ status: after.status })
      .where(and(scoped(purchaseOrders, ctx), eq(purchaseOrders.id, after.id), eq(purchaseOrders.status, before.status)));
  }
  for (const line of after.lines) {
    const old = before.lines.find((candidate) => candidate.lineId === line.lineId);
    if (old === undefined || (old.receivedQty === line.receivedQty && old.billedQty === line.billedQty)) {
      continue;
    }
    await db
      .update(purchaseOrderLines)
      .set({ receivedQty: canonicalQuantity(line.receivedQty), billedQty: canonicalQuantity(line.billedQty) })
      .where(
        and(
          scoped(purchaseOrderLines, ctx),
          eq(purchaseOrderLines.orderId, after.id),
          eq(purchaseOrderLines.lineId, line.lineId),
        ),
      );
  }
}

export async function createPurchaseOrder(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly id?: string;
    readonly vendorPartyId: string;
    readonly currency: CurrencyCode;
    readonly scale: number;
    readonly orderDate: string;
    readonly expectedDate?: string;
    readonly lines: readonly {
      readonly lineId?: string;
      readonly productId: string;
      readonly description: string;
      readonly orderedQty: string;
      readonly unitPrice: Money;
      readonly taxRateBps: number;
      readonly accountId: string;
    }[];
  },
): Promise<PurchaseOrder> {
  const id = input.id ?? randomUUID();
  const lines: PurchaseOrderLine[] = input.lines.map((line, index) => ({
    lineId: line.lineId ?? `${id}-L${index + 1}`,
    productId: line.productId,
    description: line.description,
    orderedQty: toDecimalString(canonicalQuantity(line.orderedQty)),
    receivedQty: "0" as DecimalString,
    billedQty: "0" as DecimalString,
    unitPrice: line.unitPrice,
    taxRateBps: line.taxRateBps,
    expenseOrInterimAccountId: line.accountId,
  }));
  const order: PurchaseOrder = {
    id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    vendorPartyId: input.vendorPartyId,
    currency: input.currency,
    scale: input.scale,
    orderDate: input.orderDate,
    ...(input.expectedDate === undefined ? {} : { expectedDate: input.expectedDate }),
    lines,
    status: "rfq",
  };
  validatePurchaseOrder(order);
  await requireActiveParty(db, ctx, input.vendorPartyId);
  await requireActiveProducts(db, ctx, lines.map((line) => line.productId));
  await requireActiveAccounts(db, ctx, lines.map((line) => line.expenseOrInterimAccountId));
  const [inserted] = await db.insert(purchaseOrders).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id,
    number: 0n,
    vendorPartyId: input.vendorPartyId,
    currency: input.currency,
    scale: input.scale,
    orderDate: input.orderDate,
    expectedDate: input.expectedDate ?? null,
    status: "rfq",
  }).returning({ number: purchaseOrders.number });
  if (inserted === undefined) {
    throw new Error("Purchase order insert returned no row");
  }
  await db.insert(purchaseOrderLines).values(
    lines.map((line, index) => ({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      orderId: id,
      lineId: line.lineId,
      lineNo: index + 1,
      productId: line.productId,
      description: line.description,
      orderedQty: canonicalQuantity(line.orderedQty),
      receivedQty: "0",
      billedQty: "0",
      unitPrice: dec(line.unitPrice),
      taxRateBps: line.taxRateBps,
      accountId: line.expenseOrInterimAccountId,
    })),
  );
  await appendAuditRow(db, ctx, { entity: "purchase_order", recordId: id, action: "create", payload: { vendorPartyId: input.vendorPartyId } });
  return { ...order, number: inserted.number.toString() };
}

async function transition(
  db: OzenoDb,
  ctx: Actor,
  orderId: string,
  step: (order: PurchaseOrder) => PurchaseOrder,
  action: string,
): Promise<PurchaseOrder> {
  const loaded = await loadPurchaseOrder(db, ctx, orderId);
  const next = step(loaded.order);
  await persistOrder(db, ctx, loaded.order, next);
  await appendAuditRow(db, ctx, { entity: "purchase_order", recordId: orderId, action, payload: { status: next.status } });
  return next;
}

export function sendRfqCommand(db: OzenoDb, ctx: Actor, orderId: string): Promise<PurchaseOrder> {
  return transition(db, ctx, orderId, sendRfq, "send_rfq");
}

export function confirmPurchaseOrderCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly orderId: string; readonly confirmedDate: string },
): Promise<PurchaseOrder> {
  return transition(db, ctx, input.orderId, (order) => confirmPurchaseOrder(order, input.confirmedDate), "confirm");
}

export function cancelPurchaseOrderCommand(db: OzenoDb, ctx: Actor, orderId: string): Promise<PurchaseOrder> {
  return transition(db, ctx, orderId, cancelPurchaseOrder, "cancel");
}

export async function receiveLineCommand(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly orderId: string;
    readonly lineId: string;
    readonly quantity: string;
    readonly receiveDate: string;
    readonly vendorLocationId: string;
    readonly destLocationId: string;
    readonly moveId?: string;
    readonly lotNumber?: string;
  },
): Promise<ReceiveLineResult> {
  const ledger = await loadLedger(db, ctx);
  const loaded: LoadedPurchase = await loadPurchaseOrder(db, ctx, input.orderId);
  if (loaded.order.currency !== ledger.functionalCurrency || loaded.order.scale !== ledger.scale) {
    throw new FunctionalCurrencyOnlyError(
      `Receipts post to the functional ledger: PO "${input.orderId}" is in ${loaded.order.currency} (scale ${loaded.order.scale})`,
    );
  }
  const accounts = await requireValuationAccounts(db, ctx);
  const periods = await loadPeriods(db, ctx);
  const moveId = input.moveId ?? randomUUID();
  // An unknown line is refused below, by receivePurchaseOrderLine.
  const productId = loaded.order.lines.find((line) => line.lineId === input.lineId)?.productId ?? "";
  const inventory = await loadInventoryState(db, ctx, { productId, moveId });
  const result = receivePurchaseOrderLine(loaded.order, inventory, {
    lineId: input.lineId,
    quantity: toDecimalString(canonicalQuantity(input.quantity)),
    receiveDate: input.receiveDate,
    moveId,
    vendorLocationId: input.vendorLocationId,
    destLocationId: input.destLocationId,
    accounts,
    periods,
    entryId: randomUUID(),
    layerId: randomUUID(),
    ...(input.lotNumber === undefined ? {} : { lotNumber: input.lotNumber }),
  });
  await persistStockResult(db, ctx, inventory, { state: result.inventoryState, move: result.move, entry: result.entry }, {
    purchaseOrderId: input.orderId,
    purchaseLineId: input.lineId,
  });
  await persistOrder(db, ctx, loaded.order, result.order);
  await appendAuditRow(db, ctx, { entity: "purchase_order", recordId: input.orderId, action: "receive", payload: { lineId: input.lineId, moveId } });
  return result;
}

export interface BillInput {
  readonly billId: string;
  readonly issueDate: string;
  readonly dueDate?: string;
  readonly lines: readonly VendorBillMatchLine[];
}

/** Matches a bill within the company's own limits. The caller cannot supply or loosen them. */
export async function billPurchaseOrderCommand(
  db: OzenoDb,
  ctx: Actor,
  orderId: string,
  input: BillInput,
): Promise<{ readonly order: PurchaseOrder; readonly billId: string; readonly match: ThreeWayMatchResult }> {
  const loaded = await loadPurchaseOrder(db, ctx, orderId);
  const limits = await loadPurchaseSettings(db, ctx);
  const result = createMatchedVendorBill(
    loaded.order,
    input.billId,
    input.issueDate,
    input.lines,
    { maxPriceVarianceBps: limits.maxPriceVarianceBps, allowOverReceiptBilling: limits.allowUnreceivedBilling },
    input.dueDate,
  );
  await createDraftInvoice(db, ctx, {
    id: input.billId,
    direction: "vendor_bill",
    partyId: result.draftBill.partyId,
    currency: result.draftBill.currency,
    scale: result.draftBill.scale,
    issueDate: result.draftBill.issueDate,
    ...(result.draftBill.dueDate === undefined ? {} : { dueDate: result.draftBill.dueDate }),
    lines: result.draftBill.lines.map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      taxRateBps: line.taxRateBps,
      revenueOrExpenseAccountId: line.revenueOrExpenseAccountId,
    })),
  });
  await db.insert(purchaseBillLines).values(
    input.lines.map((billLine) => ({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      orderId,
      lineId: billLine.lineId,
      invoiceId: input.billId,
      quantity: canonicalQuantity(billLine.billedQty),
    })),
  );
  await persistOrder(db, ctx, loaded.order, result.order);
  await appendAuditRow(db, ctx, { entity: "purchase_order", recordId: orderId, action: "bill", payload: { billId: input.billId } });
  return { order: result.order, billId: input.billId, match: result.match };
}
