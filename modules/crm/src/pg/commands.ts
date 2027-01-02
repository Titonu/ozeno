import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { toDecimalString, trimDecimalZeros, type CurrencyCode, type Money, type SecurityContext } from "@ozeno/kernel";
import { appendAuditRow, requireActiveAccounts, requireActiveParty, toDecimal, type OzenoDb } from "@ozeno/kernel/db";
import { createDraftInvoice, loadPeriods } from "@ozeno/accounting/pg";
import { loadInventoryState, persistStockResult, requireActiveProducts, requireValuationAccounts } from "@ozeno/inventory/pg";
import type { StockMove } from "@ozeno/inventory";
import type { Invoice } from "@ozeno/accounting";
import {
  advanceOpportunityStage,
  confirmSalesOrder,
  convertOrderToDraftInvoice,
  cancelSalesOrder,
  createDefaultPipelineStages,
  deliverOrderLine,
  registerPipelineStage,
  sendSalesOrder,
  validateSalesOrder,
  type Opportunity,
  type PipelineStageDefinition,
  type ProbabilitySource,
  type SalesOrder,
  type SalesOrderLine,
  type StageTransitionEvent,
} from "../index.js";
import { loadOpportunity, loadSalesOrder, loadStages } from "./load.js";
import { opportunities, pipelineStages, salesOrderLines, salesOrders, stageEvents } from "./tables.js";

export type Actor = Pick<SecurityContext, "tenantId" | "companyId" | "actorId" | "actorType" | "agentId">;
type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

function scoped(table: { readonly tenantId: AnyPgColumn; readonly companyId: AnyPgColumn }, ctx: Scope) {
  return and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId));
}

function dec(money: Money): string {
  return toDecimal(money.minorUnits, money.scale);
}

export async function savePipelineStage(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly id?: string; readonly name: string; readonly sequence: number; readonly category: PipelineStageDefinition["category"]; readonly defaultProbabilityBps: number },
): Promise<PipelineStageDefinition> {
  const stage: PipelineStageDefinition = {
    id: input.id ?? randomUUID(),
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    name: input.name,
    sequence: input.sequence,
    category: input.category,
    defaultProbabilityBps: input.defaultProbabilityBps,
  };
  const existing = await loadStages(db, ctx);
  registerPipelineStage(existing, stage);
  await db.insert(pipelineStages).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: stage.id,
    name: stage.name,
    sequence: stage.sequence,
    category: stage.category,
    defaultProbabilityBps: stage.defaultProbabilityBps,
  });
  await appendAuditRow(db, ctx, { entity: "pipeline_stage", recordId: stage.id, action: "save", payload: { name: stage.name } });
  return stage;
}

export async function seedDefaultPipeline(db: OzenoDb, ctx: Actor): Promise<readonly PipelineStageDefinition[]> {
  const stages = createDefaultPipelineStages(ctx.tenantId, ctx.companyId);
  await db.insert(pipelineStages).values(
    stages.map((stage) => ({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      id: stage.id,
      name: stage.name,
      sequence: stage.sequence,
      category: stage.category,
      defaultProbabilityBps: stage.defaultProbabilityBps,
    })),
  );
  await appendAuditRow(db, ctx, { entity: "pipeline", recordId: "default", action: "create", payload: { stages: stages.map((stage) => stage.id) } });
  return stages;
}

export async function createOpportunity(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly id?: string;
    readonly partyId: string;
    readonly ownerId: string;
    readonly title: string;
    readonly stageId: string;
    readonly expectedRevenue: Money;
    readonly probabilityBps: number;
    readonly probabilitySource: ProbabilitySource;
    readonly expectedCloseDate?: string;
  },
): Promise<Opportunity> {
  const opportunity: Opportunity = {
    id: input.id ?? randomUUID(),
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    partyId: input.partyId,
    ownerId: input.ownerId,
    title: input.title,
    stageId: input.stageId,
    expectedRevenue: input.expectedRevenue,
    probabilityBps: input.probabilityBps,
    probabilitySource: input.probabilitySource,
    ...(input.expectedCloseDate === undefined ? {} : { expectedCloseDate: input.expectedCloseDate }),
  };
  await requireActiveParty(db, ctx, opportunity.partyId);
  await db.insert(opportunities).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: opportunity.id,
    partyId: opportunity.partyId,
    ownerId: opportunity.ownerId,
    title: opportunity.title,
    stageId: opportunity.stageId,
    expectedRevenue: dec(opportunity.expectedRevenue),
    currency: opportunity.expectedRevenue.currency,
    scale: opportunity.expectedRevenue.scale,
    probabilityBps: opportunity.probabilityBps,
    probabilitySource: opportunity.probabilitySource,
    expectedCloseDate: opportunity.expectedCloseDate ?? null,
  });
  await appendAuditRow(db, ctx, { entity: "opportunity", recordId: opportunity.id, action: "create", payload: { stageId: opportunity.stageId } });
  return opportunity;
}

export async function advanceStage(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly opportunityId: string;
    readonly targetStageId: string;
    readonly probabilityBps?: number;
    readonly probabilitySource?: ProbabilitySource;
    readonly lostReason?: string;
    readonly occurredAt?: string;
  },
): Promise<{ readonly opportunity: Opportunity; readonly event: StageTransitionEvent }> {
  const current = await loadOpportunity(db, ctx, input.opportunityId);
  const stages = await loadStages(db, ctx);
  const result = advanceOpportunityStage(current, input.targetStageId, stages, {
    ...(input.probabilityBps === undefined ? {} : { probabilityBps: input.probabilityBps }),
    ...(input.probabilitySource === undefined ? {} : { probabilitySource: input.probabilitySource }),
    ...(input.lostReason === undefined ? {} : { lostReason: input.lostReason }),
    ...(input.occurredAt === undefined ? {} : { occurredAt: input.occurredAt }),
  });
  await db
    .update(opportunities)
    .set({
      stageId: result.opportunity.stageId,
      probabilityBps: result.opportunity.probabilityBps,
      probabilitySource: result.opportunity.probabilitySource,
      lostReason: result.opportunity.lostReason ?? null,
    })
    .where(and(scoped(opportunities, ctx), eq(opportunities.id, input.opportunityId)));
  await db.insert(stageEvents).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    opportunityId: result.event.opportunityId,
    partyId: result.event.partyId,
    fromStageId: result.event.fromStageId,
    toStageId: result.event.toStageId,
    fromCategory: result.event.fromCategory,
    toCategory: result.event.toCategory,
    occurredAt: result.event.occurredAt,
  });
  await appendAuditRow(db, ctx, { entity: "opportunity", recordId: input.opportunityId, action: "advance", payload: { to: result.event.toStageId } });
  return result;
}

export async function createSalesOrder(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly id?: string;
    readonly partyId: string;
    readonly opportunityId?: string;
    readonly currency: CurrencyCode;
    readonly scale: number;
    readonly orderDate: string;
    readonly validUntil?: string;
    readonly lines: readonly SalesOrderLine[];
  },
): Promise<SalesOrder> {
  const id = input.id ?? randomUUID();
  const order: SalesOrder = {
    id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    partyId: input.partyId,
    ...(input.opportunityId === undefined ? {} : { opportunityId: input.opportunityId }),
    currency: input.currency,
    scale: input.scale,
    orderDate: input.orderDate,
    ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
    lines: input.lines.map((line) => ({ ...line, quantity: toDecimalString(trimDecimalZeros(line.quantity)), ...(line.productId === undefined ? {} : { deliveredQty: "0" }) })),
    status: "draft",
  };
  validateSalesOrder(order);
  await requireActiveParty(db, ctx, input.partyId);
  await requireActiveAccounts(db, ctx, input.lines.map((line) => line.revenueAccountId));
  await requireActiveProducts(db, ctx, input.lines.flatMap((line) => line.productId ?? []));
  const [inserted] = await db.insert(salesOrders).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id,
    number: 0n,
    partyId: input.partyId,
    opportunityId: input.opportunityId ?? null,
    currency: input.currency,
    scale: input.scale,
    orderDate: input.orderDate,
    validUntil: input.validUntil ?? null,
    status: "draft",
  }).returning({ number: salesOrders.number });
  if (inserted === undefined) {
    throw new Error("Sales order insert returned no row");
  }
  await db.insert(salesOrderLines).values(
    order.lines.map((line, index) => ({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      orderId: id,
      lineNo: index + 1,
      description: line.description,
      quantity: line.quantity,
      unitPrice: dec(line.unitPrice),
      discountBps: line.discountBps,
      taxRateBps: line.taxRateBps,
      revenueAccountId: line.revenueAccountId,
      productId: line.productId ?? null,
      deliveredQty: "0",
    })),
  );
  await appendAuditRow(db, ctx, { entity: "sales_order", recordId: id, action: "create", payload: { partyId: input.partyId } });
  return { ...order, number: inserted.number.toString() };
}

async function moveOrder(db: OzenoDb, ctx: Actor, orderId: string, next: SalesOrder, action: string): Promise<SalesOrder> {
  await db
    .update(salesOrders)
    .set({ status: next.status })
    .where(and(scoped(salesOrders, ctx), eq(salesOrders.id, orderId)));
  await appendAuditRow(db, ctx, { entity: "sales_order", recordId: orderId, action, payload: { status: next.status } });
  return next;
}

export async function sendSalesOrderCommand(db: OzenoDb, ctx: Actor, orderId: string): Promise<SalesOrder> {
  const current = await loadSalesOrder(db, ctx, orderId);
  return moveOrder(db, ctx, orderId, sendSalesOrder(current), "send");
}

export async function confirmSalesOrderCommand(db: OzenoDb, ctx: Actor, input: { readonly orderId: string; readonly confirmedDate: string }): Promise<SalesOrder> {
  const current = await loadSalesOrder(db, ctx, input.orderId);
  return moveOrder(db, ctx, input.orderId, confirmSalesOrder(current, input.confirmedDate), "confirm");
}

export async function cancelSalesOrderCommand(db: OzenoDb, ctx: Actor, orderId: string): Promise<SalesOrder> {
  const current = await loadSalesOrder(db, ctx, orderId);
  return moveOrder(db, ctx, orderId, cancelSalesOrder(current), "cancel");
}

export interface DeliveredLine {
  readonly order: SalesOrder;
  readonly move: StockMove;
  /** The entry that books the cost of what was sold. */
  readonly entryId: string | undefined;
}

export async function deliverLineCommand(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly orderId: string;
    readonly lineNo: number;
    readonly quantity: string;
    readonly deliveryDate: string;
    readonly moveId: string;
    readonly sourceLocationId: string;
    readonly customerLocationId: string;
  },
): Promise<DeliveredLine> {
  const order = await loadSalesOrder(db, ctx, input.orderId);
  const accounts = await requireValuationAccounts(db, ctx);
  const periods = await loadPeriods(db, ctx);
  // A line without a product is refused below, by deliverOrderLine.
  const inventory = await loadInventoryState(db, ctx, { productId: order.lines[input.lineNo - 1]?.productId ?? "", moveId: input.moveId });
  const { order: next, stock } = deliverOrderLine(order, inventory, {
    lineNo: input.lineNo,
    quantity: toDecimalString(trimDecimalZeros(input.quantity)),
    deliveryDate: input.deliveryDate,
    moveId: input.moveId,
    sourceLocationId: input.sourceLocationId,
    customerLocationId: input.customerLocationId,
    valuation: { accounts, periods, entryId: randomUUID() },
  });
  await persistStockResult(db, ctx, inventory, stock, { salesOrderId: order.id, salesLineNo: input.lineNo }, `Delivery of SO ${order.number}`);
  await db
    .update(salesOrderLines)
    .set({ deliveredQty: next.lines[input.lineNo - 1]!.deliveredQty! })
    .where(and(scoped(salesOrderLines, ctx), eq(salesOrderLines.orderId, order.id), eq(salesOrderLines.lineNo, input.lineNo)));
  await appendAuditRow(db, ctx, { entity: "sales_order", recordId: order.id, action: "deliver", payload: { lineNo: input.lineNo } });
  return { order: next, move: stock.move, entryId: stock.entry?.id };
}

/** Converts a confirmed order to a draft invoice (posting stays a separate accounting command). */
export async function invoiceSalesOrder(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly orderId: string; readonly invoiceId?: string; readonly issueDate: string; readonly dueDate?: string },
): Promise<{ readonly order: SalesOrder; readonly draftInvoice: Invoice }> {
  const current = await loadSalesOrder(db, ctx, input.orderId);
  const invoiceId = input.invoiceId ?? randomUUID();
  const result = convertOrderToDraftInvoice(current, invoiceId, input.issueDate, input.dueDate);
  await createDraftInvoice(db, ctx, {
    id: invoiceId,
    direction: "customer_invoice",
    partyId: result.draftInvoice.partyId,
    currency: result.draftInvoice.currency,
    scale: result.draftInvoice.scale,
    issueDate: result.draftInvoice.issueDate,
    ...(result.draftInvoice.dueDate === undefined ? {} : { dueDate: result.draftInvoice.dueDate }),
    lines: result.draftInvoice.lines.map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      taxRateBps: line.taxRateBps,
      revenueOrExpenseAccountId: line.revenueOrExpenseAccountId,
    })),
  });
  await db
    .update(salesOrders)
    .set({ status: "invoiced", invoiceId })
    .where(and(scoped(salesOrders, ctx), eq(salesOrders.id, input.orderId)));
  await appendAuditRow(db, ctx, { entity: "sales_order", recordId: input.orderId, action: "invoice", payload: { invoiceId } });
  return result;
}
