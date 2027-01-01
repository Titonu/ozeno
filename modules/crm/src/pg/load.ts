import { and, asc, eq } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { createMoney, trimDecimalZeros, type CurrencyCode, type Money, type SecurityContext } from "@ozeno/kernel";
import { toMinorUnits, type OzenoDb } from "@ozeno/kernel/db";
import type { Opportunity, PipelineStageDefinition, SalesOrder, SalesOrderLine } from "../index.js";
import { opportunities, pipelineStages, salesOrderLines, salesOrders } from "./tables.js";
import { CrmStoreError } from "./errors.js";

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
    throw new CrmStoreError(`Opportunity "${id}" not found`);
  }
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
  const [header] = await db.select().from(salesOrders).where(and(scoped(salesOrders, ctx), eq(salesOrders.id, id)));
  if (header === undefined) {
    throw new CrmStoreError(`Sales order "${id}" not found`);
  }
  const currency = header.currency as CurrencyCode;
  const scale = header.scale;
  const lines = await db
    .select()
    .from(salesOrderLines)
    .where(and(scoped(salesOrderLines, ctx), eq(salesOrderLines.orderId, id)))
    .orderBy(asc(salesOrderLines.lineNo));
  const mapped: SalesOrderLine[] = lines.map((line) => ({
    description: line.description,
    quantity: trimDecimalZeros(line.quantity),
    unitPrice: createMoney(toMinorUnits(line.unitPrice, scale), currency, scale) as Money,
    discountBps: line.discountBps,
    taxRateBps: line.taxRateBps,
    revenueAccountId: line.revenueAccountId,
  }));
  return {
    id: header.id,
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
