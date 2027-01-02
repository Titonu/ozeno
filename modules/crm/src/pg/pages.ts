import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { trimDecimalZeros, type SecurityContext } from "@ozeno/kernel";
import { betweenDays, containsText, hasNumber, inCompany, paging, parties, partyNamed, partyNames, type OzenoDb, type Page, type PageRequest } from "@ozeno/kernel/db";
import { products } from "@ozeno/inventory/pg";
import type { Opportunity, PipelineStageDefinition, SalesOrder } from "../index.js";
import { loadSalesOrder, loadSalesOrders, opportunityOf, type DeliveryLine } from "./load.js";
import { opportunities, pipelineStages, salesOrderLines, salesOrders } from "./tables.js";

/** Paged lists (specs/mcp-server.spec.md §4). */

type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

export type ListedStage = Pick<PipelineStageDefinition, "id" | "name" | "category" | "defaultProbabilityBps">;

/** In the order of the pipeline. */
export async function pageStages(db: OzenoDb, ctx: Scope, filter: PageRequest): Promise<Page<ListedStage>> {
  const pages = paging("stage", [[pipelineStages.sequence, "integer"], [pipelineStages.id, "text"]], "asc", filter);
  const rows = await db
    .select({
      id: pipelineStages.id,
      name: pipelineStages.name,
      category: sql<ListedStage["category"]>`${pipelineStages.category}`,
      defaultProbabilityBps: pipelineStages.defaultProbabilityBps,
      position: pages.position,
    })
    .from(pipelineStages)
    .where(and(inCompany(pipelineStages, ctx), pages.after))
    .orderBy(...pages.orderBy)
    .limit(pages.limit);
  return pages.page(rows);
}

export interface ListedOpportunity {
  readonly opportunity: Opportunity;
  readonly contact: string;
  readonly stage: string;
}

/** By title. */
export async function pageOpportunities(
  db: OzenoDb,
  ctx: Scope,
  filter: PageRequest & { readonly search?: string | undefined; readonly stageId?: string | undefined; readonly partyId?: string | undefined; readonly notLost?: boolean | undefined },
): Promise<Page<ListedOpportunity>> {
  const pages = paging("opportunity", [[opportunities.title, "text"], [opportunities.id, "text"]], "asc", filter);
  const rows = await db
    .select({ row: opportunities, contact: parties.name, stage: pipelineStages.name, position: pages.position })
    .from(opportunities)
    .innerJoin(parties, and(inCompany(parties, ctx), eq(parties.id, opportunities.partyId)))
    .innerJoin(pipelineStages, and(inCompany(pipelineStages, ctx), eq(pipelineStages.id, opportunities.stageId)))
    .where(
      and(
        inCompany(opportunities, ctx),
        containsText([opportunities.title, parties.name], filter.search),
        filter.stageId === undefined ? undefined : eq(opportunities.stageId, filter.stageId),
        filter.partyId === undefined ? undefined : eq(opportunities.partyId, filter.partyId),
        filter.notLost === true ? sql`${pipelineStages.category} <> 'lost'` : undefined,
        pages.after,
      ),
    )
    .orderBy(...pages.orderBy)
    .limit(pages.limit);
  const { rows: shown, ...rest } = pages.page(rows);
  return { ...rest, rows: shown.map(({ row, contact, stage }) => ({ opportunity: opportunityOf(row, ctx), contact, stage })) };
}

/**
 * What the open deals are expected to bring in, each weighted by its chance, and how many there are.
 * Added up in PostgreSQL as `computeWeightedPipeline` does it: each deal rounded half up to the smallest unit.
 * Undefined when the company has no deal at all.
 */
export async function readPipelineTotal(db: OzenoDb, ctx: Scope): Promise<{ readonly totalWeightedMinor: bigint; readonly openCount: number } | undefined> {
  const open = sql`${pipelineStages.category} = 'open'`;
  const [row] = await db
    .select({
      deals: sql<number>`count(*)::int`,
      openCount: sql<number>`(count(*) FILTER (WHERE ${open}))::int`,
      // `* 0.0001`, not `/ 10000`: a division inside round() would round twice on very large amounts.
      weighted: sql<string>`COALESCE(sum(round(${opportunities.expectedRevenue} * power(10::numeric, ${opportunities.scale}) * ${opportunities.probabilityBps} * 0.0001)) FILTER (WHERE ${open}), 0)::text`,
    })
    .from(opportunities)
    .innerJoin(pipelineStages, and(inCompany(pipelineStages, ctx), eq(pipelineStages.id, opportunities.stageId)))
    .where(inCompany(opportunities, ctx));
  return row === undefined || row.deals === 0 ? undefined : { totalWeightedMinor: BigInt(row.weighted.replace(/\.0*$/, "")), openCount: row.openCount };
}

export interface ListedSalesOrder {
  readonly order: SalesOrder;
  readonly customer: string;
}

export interface SalesOrderFilter {
  readonly search?: string | undefined;
  readonly status?: SalesOrder["status"] | undefined;
  readonly partyId?: string | undefined;
  readonly productId?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

/** Newest first. */
export async function pageSalesOrders(db: OzenoDb, ctx: Scope, filter: PageRequest & SalesOrderFilter): Promise<Page<ListedSalesOrder>> {
  const pages = paging("sales_order", [[salesOrders.number, "bigint"]], "desc", filter);
  const named = await partyNamed(db, ctx, salesOrders.partyId, filter.search);
  const { rows, ...rest } = pages.page(
    await db
      .select({ id: salesOrders.id, partyId: salesOrders.partyId, position: pages.position })
      .from(salesOrders)
      .where(
        and(
          inCompany(salesOrders, ctx),
          named === undefined ? undefined : or(named, hasNumber(salesOrders.number, filter.search)),
          filter.status === undefined ? undefined : eq(salesOrders.status, filter.status),
          filter.partyId === undefined ? undefined : eq(salesOrders.partyId, filter.partyId),
          filter.productId === undefined
            ? undefined
            : sql`EXISTS (SELECT 1 FROM ${salesOrderLines} l WHERE l.tenant_id = ${ctx.tenantId} AND l.company_id = ${ctx.companyId} AND l.order_id = ${salesOrders.id} AND l.product_id = ${filter.productId})`,
          betweenDays(salesOrders.orderDate, filter.from, filter.to),
          pages.after,
        ),
      )
      .orderBy(...pages.orderBy)
      .limit(pages.limit),
  );
  const loaded = new Map((await loadSalesOrders(db, ctx, rows.map((row) => row.id))).map((order) => [order.id, order]));
  // Every order has its customer.
  const names = await partyNames(db, ctx, rows.map((row) => row.partyId));
  return { ...rest, rows: rows.map((row) => ({ order: loaded.get(row.id)!, customer: names.get(row.partyId) ?? "" })) };
}

export async function loadListedSalesOrder(db: OzenoDb, ctx: Scope, id: string): Promise<ListedSalesOrder> {
  const order = await loadSalesOrder(db, ctx, id);
  const [row] = await db.select({ name: parties.name }).from(parties).where(and(inCompany(parties, ctx), eq(parties.id, order.partyId)));
  return { order, customer: row?.name ?? "" };
}

/** What is left to deliver, oldest order first, without prices. */
export async function pageDeliveries(
  db: OzenoDb,
  ctx: Scope,
  filter: PageRequest & { readonly search?: string | undefined; readonly productId?: string | undefined; readonly orderId?: string | undefined },
): Promise<Page<DeliveryLine>> {
  const line = salesOrderLines;
  const pages = paging("delivery", [[salesOrders.number, "bigint"], [line.lineNo, "integer"]], "asc", filter);
  const rows = await db
    .select({
      orderId: line.orderId,
      orderNumber: salesOrders.number,
      lineNo: line.lineNo,
      orderDate: salesOrders.orderDate,
      customer: parties.name,
      productId: products.id,
      sku: products.sku,
      product: products.name,
      uom: products.uom,
      ordered: line.quantity,
      delivered: line.deliveredQty,
      remaining: sql<string>`(${line.quantity} - ${line.deliveredQty})::text`,
      position: pages.position,
    })
    .from(line)
    .innerJoin(salesOrders, and(inCompany(salesOrders, ctx), eq(salesOrders.id, line.orderId), inArray(salesOrders.status, ["confirmed", "invoiced"])))
    .innerJoin(parties, and(inCompany(parties, ctx), eq(parties.id, salesOrders.partyId)))
    .innerJoin(products, and(inCompany(products, ctx), eq(products.id, line.productId)))
    .where(
      and(
        inCompany(line, ctx),
        lt(line.deliveredQty, line.quantity),
        filter.search === undefined ? undefined : or(containsText([parties.name, products.sku, products.name], filter.search), hasNumber(salesOrders.number, filter.search)),
        filter.productId === undefined ? undefined : eq(products.id, filter.productId),
        filter.orderId === undefined ? undefined : eq(line.orderId, filter.orderId),
        pages.after,
      ),
    )
    .orderBy(...pages.orderBy)
    .limit(pages.limit);
  const { rows: shown, ...rest } = pages.page(rows);
  return {
    ...rest,
    rows: shown.map((row) => ({
      ...row,
      orderNumber: row.orderNumber.toString(),
      ordered: trimDecimalZeros(row.ordered),
      delivered: trimDecimalZeros(row.delivered),
      remaining: trimDecimalZeros(row.remaining),
    })),
  };
}
