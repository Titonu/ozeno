import { bigint, date, integer, numeric, smallint, text } from "drizzle-orm/pg-core";
import { ozeno } from "@ozeno/kernel/db";

/** CRM tables (migrations/0003_operations.sql). */

const money = (name: string) => numeric(name, { precision: 20, scale: 6, mode: "string" });
const qty = (name: string) => numeric(name, { precision: 20, scale: 6, mode: "string" });

export const pipelineStages = ozeno.table("pipeline_stages", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  name: text("name").notNull(),
  sequence: integer("sequence").notNull(),
  category: text("category").notNull(),
  defaultProbabilityBps: integer("default_probability_bps").notNull(),
});

export const opportunities = ozeno.table("opportunities", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  partyId: text("party_id").notNull(),
  ownerId: text("owner_id").notNull(),
  title: text("title").notNull(),
  stageId: text("stage_id").notNull(),
  expectedRevenue: money("expected_revenue").notNull(),
  currency: text("currency").notNull(),
  scale: smallint("scale").notNull(),
  probabilityBps: integer("probability_bps").notNull(),
  probabilitySource: text("probability_source").notNull(),
  expectedCloseDate: date("expected_close_date", { mode: "string" }),
  lostReason: text("lost_reason"),
});

export const stageEvents = ozeno.table("stage_events", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().notNull(),
  opportunityId: text("opportunity_id").notNull(),
  partyId: text("party_id").notNull(),
  fromStageId: text("from_stage_id").notNull(),
  toStageId: text("to_stage_id").notNull(),
  fromCategory: text("from_category").notNull(),
  toCategory: text("to_category").notNull(),
  occurredAt: text("occurred_at").notNull(),
});

export const salesOrders = ozeno.table("sales_orders", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  number: bigint("number", { mode: "bigint" }).notNull(),
  partyId: text("party_id").notNull(),
  opportunityId: text("opportunity_id"),
  currency: text("currency").notNull(),
  scale: smallint("scale").notNull(),
  orderDate: date("order_date", { mode: "string" }).notNull(),
  validUntil: date("valid_until", { mode: "string" }),
  status: text("status").notNull(),
  invoiceId: text("invoice_id"),
});

export const salesOrderLines = ozeno.table("sales_order_lines", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  orderId: text("order_id").notNull(),
  lineNo: integer("line_no").notNull(),
  description: text("description").notNull(),
  quantity: qty("quantity").notNull(),
  unitPrice: money("unit_price").notNull(),
  discountBps: integer("discount_bps").notNull(),
  taxRateBps: integer("tax_rate_bps").notNull(),
  revenueAccountId: text("revenue_account_id").notNull(),
  productId: text("product_id"),
  deliveredQty: qty("delivered_qty").notNull(),
});
