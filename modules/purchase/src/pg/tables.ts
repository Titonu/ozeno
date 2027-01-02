import { bigint, boolean, date, integer, numeric, smallint, text } from "drizzle-orm/pg-core";
import { ozeno } from "@ozeno/kernel/db";

/** Purchasing tables (migrations/0003_operations.sql, 0006_hardening.sql). */

const qty = (name: string) => numeric(name, { precision: 20, scale: 6, mode: "string" });
const money = (name: string) => numeric(name, { precision: 20, scale: 6, mode: "string" });

export const purchaseSettings = ozeno.table("purchase_settings", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  maxPriceVarianceBps: integer("max_price_variance_bps").notNull(),
  allowUnreceivedBilling: boolean("allow_unreceived_billing").notNull(),
});

export const purchaseOrders = ozeno.table("purchase_orders", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  number: bigint("number", { mode: "bigint" }).notNull(),
  vendorPartyId: text("vendor_party_id").notNull(),
  currency: text("currency").notNull(),
  scale: smallint("scale").notNull(),
  orderDate: date("order_date", { mode: "string" }).notNull(),
  expectedDate: date("expected_date", { mode: "string" }),
  status: text("status").notNull(),
});

export const purchaseOrderLines = ozeno.table("purchase_order_lines", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  orderId: text("order_id").notNull(),
  lineId: text("line_id").notNull(),
  lineNo: smallint("line_no").notNull(),
  productId: text("product_id").notNull(),
  description: text("description").notNull(),
  orderedQty: qty("ordered_qty").notNull(),
  receivedQty: qty("received_qty").notNull(),
  billedQty: qty("billed_qty").notNull(),
  unitPrice: money("unit_price").notNull(),
  taxRateBps: smallint("tax_rate_bps").notNull(),
  accountId: text("account_id").notNull(),
});

export const purchaseBillLines = ozeno.table("purchase_bill_lines", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  orderId: text("order_id").notNull(),
  lineId: text("line_id").notNull(),
  invoiceId: text("invoice_id").notNull(),
  quantity: qty("quantity").notNull(),
});
