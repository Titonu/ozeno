import { sql } from "drizzle-orm";
import { invoices } from "@ozeno/accounting/pg";
import { salesOrderLines, salesOrders } from "@ozeno/crm/pg";
import { LATE_AFTER_DAYS, type StockLevel, type StockLevelState } from "@ozeno/inventory";
import { findDefaultLocation, products, reorderRules, stockMoves, stockReservations } from "@ozeno/inventory/pg";
import { trimDecimalZeros, type DecimalString, type SecurityContext } from "@ozeno/kernel";
import { containsText, paging, type OzenoDb, type Page, type PageRequest } from "@ozeno/kernel/db";
import { purchaseOrderLines, purchaseOrders } from "@ozeno/purchase/pg";
import { companyOf, readWholeCompany } from "./sql.js";

/**
 * Where every stock rule stands, worked out by PostgreSQL (specs/reorder-rules.spec.md §4, §5).
 * `evaluateReorderRules` is the same over lists in memory; a test compares them. It holds no price or
 * cost, so reading it needs `inventory:read` only, which the caller checks.
 */

export interface ListedStockLevel extends StockLevel {
  readonly sku: string;
  readonly name: string;
  readonly unit: string;
}

export interface StockLevelFilter {
  readonly today: string;
  readonly search?: string | undefined;
  readonly productId?: string | undefined;
  readonly state?: StockLevelState | undefined;
  /** Every row, when left out. */
  readonly page?: PageRequest | undefined;
}

interface Row extends Record<string, unknown> {
  readonly rule_id: string;
  readonly product_id: string;
  readonly location_id: string;
  readonly sku: string;
  readonly name: string;
  readonly uom: string;
  readonly min_qty: string;
  readonly max_qty: string;
  readonly multiple_qty: string | null;
  readonly on_hand: string;
  readonly reserved: string;
  readonly on_order: string;
  readonly to_deliver: string;
  readonly expected: string;
  readonly state: StockLevelState;
  readonly late_since: string | null;
  readonly order_qty: string | null;
  readonly position: string[];
}

const quantity = (text: string) => trimDecimalZeros(text) as DecimalString;

function listed(row: Row): ListedStockLevel {
  return {
    ruleId: row.rule_id,
    productId: row.product_id,
    locationId: row.location_id,
    sku: row.sku,
    name: row.name,
    unit: row.uom,
    minQty: quantity(row.min_qty),
    maxQty: quantity(row.max_qty),
    ...(row.multiple_qty === null ? {} : { multipleQty: quantity(row.multiple_qty) }),
    onHandQty: quantity(row.on_hand),
    reservedQty: quantity(row.reserved),
    onOrderQty: quantity(row.on_order),
    toDeliverQty: quantity(row.to_deliver),
    expectedQty: quantity(row.expected),
    state: row.state,
    ...(row.late_since === null ? {} : { lateSince: row.late_since }),
    ...(row.order_qty === null ? {} : { orderQty: quantity(row.order_qty) }),
  };
}

/** By product code. */
export async function readStockLevels(db: OzenoDb, ctx: SecurityContext, filter: StockLevelFilter): Promise<Page<ListedStockLevel>> {
  const locationId = await findDefaultLocation(db, ctx, "internal");
  if (locationId === undefined) {
    return { rows: [] };
  }
  await readWholeCompany(db);
  const company = companyOf(ctx);
  const pages = paging("reorder", [[products.sku, "text"]], "asc", filter.page ?? { limit: Number.MAX_SAFE_INTEGER - 1 });

  const onHand = sql`COALESCE(moved.qty, 0)`;
  const reserved = sql`COALESCE(held.qty, 0)`;
  const onOrder = sql`COALESCE(bought.qty, 0)`;
  const toDeliver = sql`COALESCE(sold.qty, 0)`;
  const free = sql`(${onHand} - ${reserved} - ${toDeliver})`;
  const expected = sql`(${free} + ${onOrder})`;
  const min = reorderRules.minQty;
  const state = sql`CASE WHEN ${expected} < ${min} THEN 'low' WHEN ${free} < ${min} THEN 'waiting' ELSE 'enough' END`;
  // Rounded up with a remainder, which is exact where a division is not.
  const gap = sql`(${reorderRules.maxQty} - ${expected})`;
  const multiple = reorderRules.multipleQty;
  const orderQty = sql`CASE WHEN ${expected} >= ${min} THEN NULL
    WHEN ${multiple} IS NULL OR mod(${gap}, ${multiple}) = 0 THEN ${gap}
    ELSE ${gap} - mod(${gap}, ${multiple}) + ${multiple} END`;

  const where = [
    sql`(${reorderRules.tenantId}, ${reorderRules.companyId}) = ${company}`,
    sql`${reorderRules.isActive} AND ${products.isActive}`,
    sql`${reorderRules.locationId} = ${locationId}`,
    containsText([products.sku, products.name], filter.search),
    filter.productId === undefined ? undefined : sql`${products.id} = ${filter.productId}`,
    filter.state === undefined ? undefined : sql`${state} = ${filter.state}`,
    pages.after,
  ].filter((part) => part !== undefined);

  const { rows } = await db.execute<Row>(sql`
    WITH moved AS (
      SELECT m.product_id, sum(CASE WHEN m.dest_location_id = ${locationId} THEN m.quantity ELSE -m.quantity END) AS qty
        FROM ${stockMoves} m
       WHERE (m.tenant_id, m.company_id) = ${company} AND ${locationId} IN (m.source_location_id, m.dest_location_id)
       GROUP BY m.product_id
    ), held AS (
      SELECT r.product_id, sum(r.quantity) AS qty FROM ${stockReservations} r
       WHERE (r.tenant_id, r.company_id) = ${company} AND r.location_id = ${locationId} AND r.status = 'active'
       GROUP BY r.product_id
    ), bought AS (
      SELECT l.product_id, sum(l.ordered_qty - l.received_qty) AS qty,
             min(COALESCE(o.expected_date, o.order_date + ${sql.raw(String(LATE_AFTER_DAYS))})) FILTER (WHERE COALESCE(o.expected_date, o.order_date + ${sql.raw(String(LATE_AFTER_DAYS))}) < ${filter.today}::date) AS late_since
        FROM ${purchaseOrderLines} l
        JOIN ${purchaseOrders} o ON o.tenant_id = l.tenant_id AND o.company_id = l.company_id AND o.id = l.order_id
       WHERE (l.tenant_id, l.company_id) = ${company} AND o.status IN ('confirmed', 'partially_received') AND l.ordered_qty > l.received_qty
       GROUP BY l.product_id
    ), sold AS (
      SELECT l.product_id, sum(l.quantity - l.delivered_qty) AS qty
        FROM ${salesOrderLines} l
        JOIN ${salesOrders} o ON o.tenant_id = l.tenant_id AND o.company_id = l.company_id AND o.id = l.order_id
        LEFT JOIN ${invoices} i ON i.tenant_id = o.tenant_id AND i.company_id = o.company_id AND i.id = o.invoice_id
       WHERE (l.tenant_id, l.company_id) = ${company} AND l.quantity > l.delivered_qty AND o.status IN ('confirmed', 'invoiced') AND i.status IS DISTINCT FROM 'voided'
         AND l.product_id IS NOT NULL
       GROUP BY l.product_id
    )
    SELECT ${reorderRules.id} AS rule_id, ${products.id} AS product_id, ${reorderRules.locationId} AS location_id,
           ${products.sku} AS sku, ${products.name} AS name, ${products.uom} AS uom,
           ${min}::text AS min_qty, ${reorderRules.maxQty}::text AS max_qty, ${multiple}::text AS multiple_qty,
           ${onHand}::text AS on_hand, ${reserved}::text AS reserved, ${onOrder}::text AS on_order, ${toDeliver}::text AS to_deliver,
           ${expected}::text AS expected, ${state} AS state,
           CASE WHEN ${state} = 'waiting' THEN bought.late_since::text END AS late_since,
           (${orderQty})::text AS order_qty,
           ${pages.position} AS position
      FROM ${reorderRules}
      JOIN ${products} ON ${products.tenantId} = ${reorderRules.tenantId} AND ${products.companyId} = ${reorderRules.companyId} AND ${products.id} = ${reorderRules.productId}
      LEFT JOIN moved ON moved.product_id = ${products.id}
      LEFT JOIN held ON held.product_id = ${products.id}
      LEFT JOIN bought ON bought.product_id = ${products.id}
      LEFT JOIN sold ON sold.product_id = ${products.id}
     WHERE ${sql.join(where, sql` AND `)}
     ORDER BY ${sql.join(pages.orderBy, sql`, `)}
     LIMIT ${pages.limit}`);

  const page = pages.page(rows);
  return { ...page, rows: page.rows.map((row) => listed(row as Row)) };
}
