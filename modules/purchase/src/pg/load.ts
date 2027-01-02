import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { createMoney, type CurrencyCode, type DecimalString } from "@ozeno/kernel";
import { toMinorUnits, type OzenoDb } from "@ozeno/kernel/db";
import { canonicalQuantity, type Scope } from "@ozeno/inventory/pg";
import type { PurchaseOrder, PurchaseOrderLine } from "../index.js";
import { purchaseBillLines, purchaseOrderLines, purchaseOrders } from "./tables.js";
import { RecordNotFoundError } from "@ozeno/kernel/db";

export interface LoadedPurchase {
  readonly order: PurchaseOrder;
}

function scoped(table: { readonly tenantId: AnyPgColumn; readonly companyId: AnyPgColumn }, ctx: Scope) {
  return and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId));
}

export async function loadPurchaseOrder(db: OzenoDb, ctx: Scope, id: string): Promise<LoadedPurchase> {
  const [order] = await loadPurchaseOrders(db, ctx, [id]);
  if (order === undefined) {
    throw new RecordNotFoundError(`Purchase order "${id}" not found`);
  }
  return { order };
}

/** The orders with these ids and their lines, newest first. Ids not found are left out. */
export async function loadPurchaseOrders(db: OzenoDb, ctx: Scope, ids: readonly string[]): Promise<readonly PurchaseOrder[]> {
  const headers = await db
    .select()
    .from(purchaseOrders)
    .where(and(scoped(purchaseOrders, ctx), inArray(purchaseOrders.id, [...ids])))
    .orderBy(desc(purchaseOrders.number));
  const lines = await db
    .select()
    .from(purchaseOrderLines)
    .where(and(scoped(purchaseOrderLines, ctx), inArray(purchaseOrderLines.orderId, [...ids])))
    .orderBy(asc(purchaseOrderLines.orderId), asc(purchaseOrderLines.lineNo));
  return headers.map((header) => purchaseOrderOf(header, lines.filter((line) => line.orderId === header.id), ctx));
}

function purchaseOrderOf(header: typeof purchaseOrders.$inferSelect, lines: readonly (typeof purchaseOrderLines.$inferSelect)[], ctx: Scope): PurchaseOrder {
  const currency = header.currency as CurrencyCode;
  const scale = header.scale;
  const mapped: PurchaseOrderLine[] = lines.map((line) => ({
    lineId: line.lineId,
    productId: line.productId,
    description: line.description,
    orderedQty: canonicalQuantity(line.orderedQty) as DecimalString,
    receivedQty: canonicalQuantity(line.receivedQty) as DecimalString,
    billedQty: canonicalQuantity(line.billedQty) as DecimalString,
    unitPrice: createMoney(toMinorUnits(line.unitPrice, scale), currency, scale),
    taxRateBps: line.taxRateBps,
    expenseOrInterimAccountId: line.accountId,
  }));
  return {
    id: header.id,
    number: header.number.toString(),
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    vendorPartyId: header.vendorPartyId,
    currency,
    scale,
    orderDate: header.orderDate,
    ...(header.expectedDate === null ? {} : { expectedDate: header.expectedDate }),
    lines: mapped,
    status: header.status as PurchaseOrder["status"],
  };
}

/** True when the bill was matched to a purchase order. Such a bill cannot be voided. */
export async function isMatchedBill(db: OzenoDb, ctx: Scope, billId: string): Promise<boolean> {
  return (await loadBillLines(db, ctx, [billId])).length > 0;
}

/** The ids of every bill that was matched to a purchase order. */
export async function listMatchedBills(db: OzenoDb, ctx: Scope): Promise<ReadonlySet<string>> {
  const rows = await db.selectDistinct({ id: purchaseBillLines.invoiceId }).from(purchaseBillLines).where(scoped(purchaseBillLines, ctx));
  return new Set(rows.map((row) => row.id));
}

/** Bill lines linked to a bill id, in line order (what billed quantities are made of). */
export async function loadBillLines(db: OzenoDb, ctx: Scope, billIds: readonly string[]) {
  if (billIds.length === 0) {
    return [];
  }
  return db
    .select()
    .from(purchaseBillLines)
    .where(and(scoped(purchaseBillLines, ctx), inArray(purchaseBillLines.invoiceId, [...billIds])))
    .orderBy(asc(purchaseBillLines.invoiceId), asc(purchaseBillLines.lineId));
}

/** Newest first. */
export async function listPurchaseOrders(db: OzenoDb, ctx: Scope): Promise<readonly PurchaseOrder[]> {
  const rows = await db
    .select({ id: purchaseOrders.id })
    .from(purchaseOrders)
    .where(and(scoped(purchaseOrders, ctx)))
    .orderBy(desc(purchaseOrders.number));
  // Sequential: one transaction client cannot run queries in parallel.
  const orders: PurchaseOrder[] = [];
  for (const row of rows) {
    orders.push((await loadPurchaseOrder(db, ctx, row.id)).order);
  }
  return orders;
}
