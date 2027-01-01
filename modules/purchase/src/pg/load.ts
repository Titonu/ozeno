import { and, asc, eq, inArray } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { createMoney, type CurrencyCode, type DecimalString } from "@ozeno/kernel";
import { toMinorUnits, type OzenoDb } from "@ozeno/kernel/db";
import { canonicalQuantity, type Scope } from "@ozeno/inventory/pg";
import type { PurchaseOrder, PurchaseOrderLine } from "../index.js";
import { purchaseBillLines, purchaseOrderLines, purchaseOrders } from "./tables.js";
import { SubledgerError } from "./errors.js";
import { RecordNotFoundError } from "@ozeno/kernel/db";

export interface LoadedPurchase {
  readonly order: PurchaseOrder;
}

function scoped(table: { readonly tenantId: AnyPgColumn; readonly companyId: AnyPgColumn }, ctx: Scope) {
  return and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId));
}

export async function loadPurchaseOrder(db: OzenoDb, ctx: Scope, id: string): Promise<LoadedPurchase> {
  const [header] = await db.select().from(purchaseOrders).where(and(scoped(purchaseOrders, ctx), eq(purchaseOrders.id, id)));
  if (header === undefined) {
    throw new RecordNotFoundError(`Purchase order "${id}" not found`);
  }
  const lines = await db
    .select()
    .from(purchaseOrderLines)
    .where(and(scoped(purchaseOrderLines, ctx), eq(purchaseOrderLines.orderId, id)))
    .orderBy(asc(purchaseOrderLines.lineNo));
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
    order: {
      id: header.id,
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      vendorPartyId: header.vendorPartyId,
      currency,
      scale,
      orderDate: header.orderDate,
      ...(header.expectedDate === null ? {} : { expectedDate: header.expectedDate }),
      lines: mapped,
      status: header.status as PurchaseOrder["status"],
    },
  };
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

export async function listPurchaseOrders(db: OzenoDb, ctx: Scope): Promise<readonly PurchaseOrder[]> {
  const rows = await db
    .select({ id: purchaseOrders.id })
    .from(purchaseOrders)
    .where(and(scoped(purchaseOrders, ctx)))
    .orderBy(asc(purchaseOrders.id));
  // Sequential: one transaction client cannot run queries in parallel.
  const orders: PurchaseOrder[] = [];
  for (const row of rows) {
    orders.push((await loadPurchaseOrder(db, ctx, row.id)).order);
  }
  return orders;
}
