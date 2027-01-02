import { bigint, boolean, integer, date, numeric, text } from "drizzle-orm/pg-core";
import { ozeno } from "@ozeno/kernel/db";

/** Inventory tables (migrations/0003_operations.sql). */

const qty = (name: string) => numeric(name, { precision: 20, scale: 6, mode: "string" });

export const inventorySettings = ozeno.table("inventory_settings", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  inventoryAssetAccountId: text("inventory_asset_account_id").notNull(),
  stockInterimAccountId: text("stock_interim_account_id").notNull(),
  cogsAccountId: text("cogs_account_id").notNull(),
  inventoryLossAccountId: text("inventory_loss_account_id").notNull(),
  purchasePriceVarianceAccountId: text("purchase_price_variance_account_id"),
});

export const products = ozeno.table("products", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  sku: text("sku").notNull(),
  name: text("name").notNull(),
  uom: text("uom").notNull(),
  tracking: text("tracking").notNull(),
  costingMethod: text("costing_method").notNull(),
  standardCost: qty("standard_cost"),
  barcode: text("barcode"),
  isActive: boolean("is_active").notNull(),
});

export const locations = ozeno.table("locations", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  type: text("type").notNull(),
  warehouseId: text("warehouse_id"),
  parentLocationId: text("parent_location_id"),
  isActive: boolean("is_active").notNull(),
});

export const warehouses = ozeno.table("warehouses", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  rootLocationId: text("root_location_id").notNull(),
  stockLocationId: text("stock_location_id").notNull(),
  isActive: boolean("is_active").notNull(),
});

export const stockMoves = ozeno.table("stock_moves", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().notNull(),
  productId: text("product_id").notNull(),
  sourceLocationId: text("source_location_id").notNull(),
  destLocationId: text("dest_location_id").notNull(),
  quantity: qty("quantity").notNull(),
  moveDate: date("move_date", { mode: "string" }).notNull(),
  lotNumber: text("lot_number"),
  reference: text("reference"),
  entryId: text("entry_id"),
  purchaseOrderId: text("purchase_order_id"),
  purchaseLineId: text("purchase_line_id"),
  salesOrderId: text("sales_order_id"),
  salesLineNo: integer("sales_line_no"),
});

export const stockReservations = ozeno.table("stock_reservations", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  productId: text("product_id").notNull(),
  locationId: text("location_id").notNull(),
  quantity: qty("quantity").notNull(),
  referenceId: text("reference_id").notNull(),
  status: text("status").notNull(),
});

export const valuationLayers = ozeno.table("valuation_layers", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  seq: bigint("seq", { mode: "bigint" }).generatedAlwaysAsIdentity().notNull(),
  productId: text("product_id").notNull(),
  moveId: text("move_id").notNull(),
  remainingQty: qty("remaining_qty").notNull(),
  unitCost: qty("unit_cost").notNull(),
  remainingValue: qty("remaining_value").notNull(),
  receivedDate: date("received_date", { mode: "string" }).notNull(),
});

export const reorderRules = ozeno.table("reorder_rules", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  productId: text("product_id").notNull(),
  locationId: text("location_id").notNull(),
  minQty: qty("min_qty").notNull(),
  maxQty: qty("max_qty").notNull(),
  multipleQty: qty("multiple_qty"),
  preferredVendorPartyId: text("preferred_vendor_party_id"),
  isActive: boolean("is_active").notNull(),
});
