import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { createMoney, trimDecimalZeros, type CurrencyCode, type SecurityContext } from "@ozeno/kernel";
import { toMinorUnits, type OzenoDb } from "@ozeno/kernel/db";
import { loadLedger, type Ledger } from "@ozeno/accounting/pg";
import type {
  InventoryState,
  InventoryValuationAccounts,
  Product,
  ReorderRule,
  StockLocation,
  StockMove,
  StockReservation,
  ValuationLayer,
  Warehouse,
} from "../index.js";
import { SubledgerError } from "./errors.js";
import {
  inventorySettings,
  locations,
  products,
  reorderRules,
  stockMoves,
  stockReservations,
  valuationLayers,
  warehouses,
} from "./tables.js";
import { InactiveRecordError, RecordNotFoundError } from "@ozeno/kernel/db";

type TenantColumn = AnyPgColumn;

export type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

export function canonicalQuantity(text: string): string {
  return trimDecimalZeros(text);
}

function scoped(table: { readonly tenantId: TenantColumn; readonly companyId: TenantColumn }, ctx: Scope) {
  return and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId));
}

export async function loadValuationAccounts(db: OzenoDb, ctx: Scope): Promise<InventoryValuationAccounts | undefined> {
  const [row] = await db.select().from(inventorySettings).where(scoped(inventorySettings, ctx));
  if (row === undefined) {
    return undefined;
  }
  return {
    inventoryAssetAccountId: row.inventoryAssetAccountId,
    stockInterimAccountId: row.stockInterimAccountId,
    cogsAccountId: row.cogsAccountId,
    inventoryLossAccountId: row.inventoryLossAccountId,
    ...(row.purchasePriceVarianceAccountId === null
      ? {}
      : { purchasePriceVarianceAccountId: row.purchasePriceVarianceAccountId }),
  };
}

export async function requireValuationAccounts(db: OzenoDb, ctx: Scope): Promise<InventoryValuationAccounts> {
  const accounts = await loadValuationAccounts(db, ctx);
  if (accounts === undefined) {
    throw new SubledgerError("Inventory settings have not been saved for this company");
  }
  return accounts;
}

function money(minorText: string, ledger: Ledger): ReturnType<typeof createMoney> {
  return createMoney(toMinorUnits(minorText, ledger.scale), ledger.functionalCurrency, ledger.scale);
}

export function loadedProduct(row: typeof products.$inferSelect, ledger: Ledger, ctx: Scope): Product {
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    sku: row.sku,
    name: row.name,
    uom: row.uom,
    tracking: row.tracking as Product["tracking"],
    costingMethod: row.costingMethod as Product["costingMethod"],
    ...(row.standardCost === null ? {} : { standardCost: money(row.standardCost, ledger) }),
    ...(row.barcode === null ? {} : { barcode: row.barcode }),
    isActive: row.isActive,
  };
}

export function loadedLocation(row: typeof locations.$inferSelect, ctx: Scope): StockLocation {
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    code: row.code,
    name: row.name,
    type: row.type as StockLocation["type"],
    ...(row.warehouseId === null ? {} : { warehouseId: row.warehouseId }),
    ...(row.parentLocationId === null ? {} : { parentLocationId: row.parentLocationId }),
    isActive: row.isActive,
  };
}

export function loadedWarehouse(row: typeof warehouses.$inferSelect, ctx: Scope): Warehouse {
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    code: row.code,
    name: row.name,
    rootLocationId: row.rootLocationId,
    stockLocationId: row.stockLocationId,
    isActive: row.isActive,
  };
}

export function loadedMove(row: typeof stockMoves.$inferSelect, ctx: Scope): StockMove {
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    productId: row.productId,
    sourceLocationId: row.sourceLocationId,
    destLocationId: row.destLocationId,
    quantity: canonicalQuantity(row.quantity) as StockMove["quantity"],
    moveDate: row.moveDate,
    ...(row.lotNumber === null ? {} : { lotNumber: row.lotNumber }),
    ...(row.reference === null ? {} : { reference: row.reference }),
  };
}

export function loadedLayer(row: typeof valuationLayers.$inferSelect, ledger: Ledger, ctx: Scope): ValuationLayer {
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    productId: row.productId,
    moveId: row.moveId,
    remainingQty: canonicalQuantity(row.remainingQty) as ValuationLayer["remainingQty"],
    unitCost: money(row.unitCost, ledger),
    remainingValue: money(row.remainingValue, ledger),
    receivedDate: row.receivedDate,
  };
}

export function loadedReservation(row: typeof stockReservations.$inferSelect, ctx: Scope): StockReservation {
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    productId: row.productId,
    locationId: row.locationId,
    quantity: canonicalQuantity(row.quantity) as StockReservation["quantity"],
    referenceId: row.referenceId,
    status: row.status as StockReservation["status"],
  };
}

export function loadedRule(row: typeof reorderRules.$inferSelect, ctx: Scope): ReorderRule {
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    productId: row.productId,
    locationId: row.locationId,
    minQty: canonicalQuantity(row.minQty) as ReorderRule["minQty"],
    maxQty: canonicalQuantity(row.maxQty) as ReorderRule["maxQty"],
    ...(row.multipleQty === null ? {} : { multipleQty: canonicalQuantity(row.multipleQty) as ReorderRule["minQty"] }),
    ...(row.preferredVendorPartyId === null ? {} : { preferredVendorPartyId: row.preferredVendorPartyId }),
    isActive: row.isActive,
  };
}

/**
 * Inventory of the company, in the shapes the pure module functions take. Layers keep FIFO order by seq.
 * With `only`, products, moves, reservations and layers are limited to the one product being moved, plus
 * any move that already has the new move's id, so a duplicate is still refused.
 */
export async function loadInventoryState(
  db: OzenoDb,
  ctx: Scope,
  only?: { readonly productId: string; readonly moveId: string },
): Promise<InventoryState> {
  const ledger = await loadLedger(db, ctx);
  const productRows = await db
    .select()
    .from(products)
    .where(and(scoped(products, ctx), only && eq(products.id, only.productId)))
    .orderBy(asc(products.id));
  const locationRows = await db.select().from(locations).where(scoped(locations, ctx)).orderBy(asc(locations.id));
  const moveRows = await db
    .select()
    .from(stockMoves)
    .where(and(scoped(stockMoves, ctx), only && or(eq(stockMoves.productId, only.productId), eq(stockMoves.id, only.moveId))))
    .orderBy(asc(stockMoves.seq));
  const reservationRows = await db
    .select()
    .from(stockReservations)
    .where(and(scoped(stockReservations, ctx), only && eq(stockReservations.productId, only.productId)))
    .orderBy(asc(stockReservations.id));
  const layerRows = await db
    .select()
    .from(valuationLayers)
    .where(and(scoped(valuationLayers, ctx), only && eq(valuationLayers.productId, only.productId)))
    .orderBy(asc(valuationLayers.seq));
  return {
    products: productRows.map((row) => loadedProduct(row, ledger, ctx)),
    locations: locationRows.map((row) => loadedLocation(row, ctx)),
    moves: moveRows.map((row) => loadedMove(row, ctx)),
    reservations: reservationRows.map((row) => loadedReservation(row, ctx)),
    valuationLayers: layerRows.map((row) => loadedLayer(row, ledger, ctx)),
  };
}

/**
 * Where stock goes when nobody says. Inside the company that is the stock room of its first warehouse, not
 * the warehouse's root. Otherwise, and without a warehouse record, the first active location by code.
 */
export async function findDefaultLocation(db: OzenoDb, ctx: Scope, type: StockLocation["type"]): Promise<string | undefined> {
  if (type === "internal") {
    const [room] = await db
      .select({ id: locations.id })
      .from(warehouses)
      .innerJoin(locations, and(scoped(locations, ctx), eq(locations.id, warehouses.stockLocationId), eq(locations.isActive, true)))
      .where(and(scoped(warehouses, ctx), eq(warehouses.isActive, true)))
      .orderBy(sql`${warehouses.code} COLLATE "C"`)
      .limit(1);
    if (room !== undefined) {
      return room.id;
    }
  }
  const [row] = await db
    .select({ id: locations.id })
    .from(locations)
    .where(and(scoped(locations, ctx), eq(locations.type, type), eq(locations.isActive, true)))
    .orderBy(sql`${locations.code} COLLATE "C"`)
    .limit(1);
  return row?.id;
}

export async function loadProduct(db: OzenoDb, ctx: Scope, id: string): Promise<Product> {
  const ledger = await loadLedger(db, ctx);
  const [row] = await db
    .select()
    .from(products)
    .where(and(scoped(products, ctx), eq(products.id, id)));
  if (row === undefined) {
    throw new RecordNotFoundError(`Product "${id}" not found`);
  }
  return loadedProduct(row, ledger, ctx);
}

/** For new documents. A stock move checks its own product. */
export async function requireActiveProducts(db: OzenoDb, ctx: Scope, ids: readonly string[]): Promise<void> {
  const [inactive] = await db
    .select({ sku: products.sku, name: products.name })
    .from(products)
    .where(and(scoped(products, ctx), inArray(products.id, [...ids]), eq(products.isActive, false)))
    .limit(1);
  if (inactive !== undefined) {
    throw new InactiveRecordError("product", `${inactive.sku} ${inactive.name}`);
  }
}

export async function loadReorderRules(db: OzenoDb, ctx: Scope): Promise<readonly ReorderRule[]> {
  const rows = await db.select().from(reorderRules).where(scoped(reorderRules, ctx)).orderBy(asc(reorderRules.id));
  return rows.map((row) => loadedRule(row, ctx));
}

export async function loadLedgerCurrency(db: OzenoDb, ctx: Scope): Promise<{ readonly currency: CurrencyCode; readonly scale: number }> {
  const ledger = await loadLedger(db, ctx);
  return { currency: ledger.functionalCurrency, scale: ledger.scale };
}
