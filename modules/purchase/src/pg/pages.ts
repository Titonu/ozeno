import { and, eq, or, sql } from "drizzle-orm";
import { betweenDays, hasNumber, inCompany, paging, parties, partyNamed, partyNames, type OzenoDb, type Page, type PageRequest } from "@ozeno/kernel/db";
import type { Scope } from "@ozeno/inventory/pg";
import type { PurchaseOrder } from "../index.js";
import { loadPurchaseOrder, loadPurchaseOrders } from "./load.js";
import { purchaseOrderLines, purchaseOrders } from "./tables.js";

/** Paged lists (specs/mcp-server.spec.md §4). They hold prices: the caller leaves those out without accounting:read. */

export interface ListedPurchaseOrder {
  readonly order: PurchaseOrder;
  readonly supplier: string;
}

export interface PurchaseOrderFilter {
  readonly search?: string | undefined;
  readonly status?: PurchaseOrder["status"] | undefined;
  readonly partyId?: string | undefined;
  readonly productId?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

/** Newest first. */
export async function pagePurchaseOrders(db: OzenoDb, ctx: Scope, filter: PageRequest & PurchaseOrderFilter): Promise<Page<ListedPurchaseOrder>> {
  const pages = paging("purchase_order", [[purchaseOrders.number, "bigint"]], "desc", filter);
  const named = await partyNamed(db, ctx, purchaseOrders.vendorPartyId, filter.search);
  const { rows, ...rest } = pages.page(
    await db
      .select({ id: purchaseOrders.id, partyId: purchaseOrders.vendorPartyId, position: pages.position })
      .from(purchaseOrders)
      .where(
        and(
          inCompany(purchaseOrders, ctx),
          named === undefined ? undefined : or(named, hasNumber(purchaseOrders.number, filter.search)),
          filter.status === undefined ? undefined : eq(purchaseOrders.status, filter.status),
          filter.partyId === undefined ? undefined : eq(purchaseOrders.vendorPartyId, filter.partyId),
          filter.productId === undefined
            ? undefined
            : sql`EXISTS (SELECT 1 FROM ${purchaseOrderLines} l WHERE l.tenant_id = ${ctx.tenantId} AND l.company_id = ${ctx.companyId} AND l.order_id = ${purchaseOrders.id} AND l.product_id = ${filter.productId})`,
          betweenDays(purchaseOrders.orderDate, filter.from, filter.to),
          pages.after,
        ),
      )
      .orderBy(...pages.orderBy)
      .limit(pages.limit),
  );
  const loaded = new Map((await loadPurchaseOrders(db, ctx, rows.map((row) => row.id))).map((order) => [order.id, order]));
  // Every order has its supplier.
  const names = await partyNames(db, ctx, rows.map((row) => row.partyId));
  return { ...rest, rows: rows.map((row) => ({ order: loaded.get(row.id)!, supplier: names.get(row.partyId) ?? "" })) };
}

export async function loadListedPurchaseOrder(db: OzenoDb, ctx: Scope, id: string): Promise<ListedPurchaseOrder> {
  const { order } = await loadPurchaseOrder(db, ctx, id);
  const [row] = await db.select({ name: parties.name }).from(parties).where(and(inCompany(parties, ctx), eq(parties.id, order.vendorPartyId)));
  return { order, supplier: row?.name ?? "" };
}
