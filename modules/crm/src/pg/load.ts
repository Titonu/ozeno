import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { createMoney, trimDecimalZeros, type CurrencyCode, type SecurityContext } from "@ozeno/kernel";
import { parties, toMinorUnits, type OzenoDb } from "@ozeno/kernel/db";
import { products } from "@ozeno/inventory/pg";
import type { Opportunity, PipelineStageDefinition, SalesOrder, SalesOrderLine, StageTransitionEvent } from "../index.js";
import { opportunities, pipelineStages, salesOrderLines, salesOrders, stageEvents } from "./tables.js";
import { RecordNotFoundError } from "@ozeno/kernel/db";

type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

function scoped(table: { readonly tenantId: AnyPgColumn; readonly companyId: AnyPgColumn }, ctx: Scope) {
  return and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId));
}

export async function loadStages(db: OzenoDb, ctx: Scope): Promise<readonly PipelineStageDefinition[]> {
  const rows = await db.select().from(pipelineStages).where(scoped(pipelineStages, ctx)).orderBy(asc(pipelineStages.sequence));
  return rows.map((row) => ({
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    name: row.name,
    sequence: row.sequence,
    category: row.category as PipelineStageDefinition["category"],
    defaultProbabilityBps: row.defaultProbabilityBps,
  }));
}

export async function loadOpportunity(db: OzenoDb, ctx: Scope, id: string): Promise<Opportunity> {
  const [row] = await db.select().from(opportunities).where(and(scoped(opportunities, ctx), eq(opportunities.id, id)));
  if (row === undefined) {
    throw new RecordNotFoundError(`Opportunity "${id}" not found`);
  }
  return opportunityOf(row, ctx);
}

export function opportunityOf(row: typeof opportunities.$inferSelect, ctx: Scope): Opportunity {
  const currency = row.currency as CurrencyCode;
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    partyId: row.partyId,
    ownerId: row.ownerId,
    title: row.title,
    stageId: row.stageId,
    expectedRevenue: createMoney(toMinorUnits(row.expectedRevenue, row.scale), currency, row.scale),
    probabilityBps: row.probabilityBps,
    probabilitySource: row.probabilitySource as Opportunity["probabilitySource"],
    ...(row.expectedCloseDate === null ? {} : { expectedCloseDate: row.expectedCloseDate }),
    ...(row.lostReason === null ? {} : { lostReason: row.lostReason }),
  };
}

export async function loadSalesOrder(db: OzenoDb, ctx: Scope, id: string): Promise<SalesOrder> {
  const [order] = await loadSalesOrders(db, ctx, [id]);
  if (order === undefined) {
    throw new RecordNotFoundError(`Sales order "${id}" not found`);
  }
  return order;
}

/** The orders with these ids and their lines, newest first. Ids not found are left out. */
export async function loadSalesOrders(db: OzenoDb, ctx: Scope, ids: readonly string[]): Promise<readonly SalesOrder[]> {
  const headers = await db
    .select()
    .from(salesOrders)
    .where(and(scoped(salesOrders, ctx), inArray(salesOrders.id, [...ids])))
    .orderBy(desc(salesOrders.number));
  const lines = await db
    .select()
    .from(salesOrderLines)
    .where(and(scoped(salesOrderLines, ctx), inArray(salesOrderLines.orderId, [...ids])))
    .orderBy(asc(salesOrderLines.orderId), asc(salesOrderLines.lineNo));
  return headers.map((header) => salesOrderOf(header, lines.filter((line) => line.orderId === header.id), ctx));
}

function salesOrderOf(header: typeof salesOrders.$inferSelect, lines: readonly (typeof salesOrderLines.$inferSelect)[], ctx: Scope): SalesOrder {
  const currency = header.currency as CurrencyCode;
  const scale = header.scale;
  const mapped: SalesOrderLine[] = lines.map((line) => ({
    description: line.description,
    quantity: trimDecimalZeros(line.quantity),
    unitPrice: createMoney(toMinorUnits(line.unitPrice, scale), currency, scale),
    discountBps: line.discountBps,
    taxRateBps: line.taxRateBps,
    revenueAccountId: line.revenueAccountId,
    ...(line.productId === null ? {} : { productId: line.productId, deliveredQty: trimDecimalZeros(line.deliveredQty) }),
  }));
  return {
    id: header.id,
    number: header.number.toString(),
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    partyId: header.partyId,
    ...(header.opportunityId === null ? {} : { opportunityId: header.opportunityId }),
    currency,
    scale,
    orderDate: header.orderDate,
    ...(header.validUntil === null ? {} : { validUntil: header.validUntil }),
    lines: mapped,
    status: header.status as SalesOrder["status"],
    ...(header.invoiceId === null ? {} : { invoiceId: header.invoiceId }),
  };
}

export async function listOpportunities(db: OzenoDb, ctx: Scope): Promise<readonly Opportunity[]> {
  const rows = await db
    .select({ id: opportunities.id })
    .from(opportunities)
    .where(scoped(opportunities, ctx))
    .orderBy(asc(opportunities.id));
  const loaded: Opportunity[] = [];
  for (const row of rows) {
    loaded.push(await loadOpportunity(db, ctx, row.id));
  }
  return loaded;
}

/** Newest first. */
export async function listSalesOrders(db: OzenoDb, ctx: Scope): Promise<readonly SalesOrder[]> {
  const rows = await db
    .select({ id: salesOrders.id })
    .from(salesOrders)
    .where(scoped(salesOrders, ctx))
    .orderBy(desc(salesOrders.number));
  const orders: SalesOrder[] = [];
  for (const row of rows) {
    orders.push(await loadSalesOrder(db, ctx, row.id));
  }
  return orders;
}

export async function listStageEvents(db: OzenoDb, ctx: Scope): Promise<readonly StageTransitionEvent[]> {
  const rows = await db.select().from(stageEvents).where(scoped(stageEvents, ctx)).orderBy(asc(stageEvents.seq));
  return rows.map((row) => ({
    eventType: "crm.opportunity.stage_changed" as const,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    opportunityId: row.opportunityId,
    partyId: row.partyId,
    fromStageId: row.fromStageId,
    toStageId: row.toStageId,
    fromCategory: row.fromCategory as StageTransitionEvent["fromCategory"],
    toCategory: row.toCategory as StageTransitionEvent["toCategory"],
    occurredAt: row.occurredAt,
  }));
}

/** One sales line that still has goods to send. It says nothing about prices: warehouse staff read it. */
export interface DeliveryLine {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly lineNo: number;
  readonly orderDate: string;
  readonly customer: string;
  readonly productId: string;
  readonly sku: string;
  readonly product: string;
  readonly uom: string;
  readonly ordered: string;
  readonly delivered: string;
  readonly remaining: string;
}

/** What is left to deliver, oldest order first. */
export async function listDeliveries(db: OzenoDb, ctx: Scope): Promise<readonly DeliveryLine[]> {
  const line = salesOrderLines;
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
    })
    .from(line)
    .innerJoin(salesOrders, and(scoped(salesOrders, ctx), eq(salesOrders.id, line.orderId), inArray(salesOrders.status, ["confirmed", "invoiced"])))
    .innerJoin(parties, and(scoped(parties, ctx), eq(parties.id, salesOrders.partyId)))
    .innerJoin(products, and(scoped(products, ctx), eq(products.id, line.productId)))
    .where(and(scoped(line, ctx), lt(line.deliveredQty, line.quantity)))
    .orderBy(asc(salesOrders.number), asc(line.lineNo));
  return rows.map((row) => ({
    ...row,
    orderNumber: row.orderNumber.toString(),
    ordered: trimDecimalZeros(row.ordered),
    delivered: trimDecimalZeros(row.delivered),
    remaining: trimDecimalZeros(row.remaining),
  }));
}
