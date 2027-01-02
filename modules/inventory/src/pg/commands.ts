import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { toDecimalString, type JournalEntry, type Money, type SecurityContext } from "@ozeno/kernel";
import { appendAuditRow, postEntry, toDecimal, type EntryLineInput, type OzenoDb } from "@ozeno/kernel/db";
import { loadLedger, loadPeriods } from "@ozeno/accounting/pg";
import {
  createWarehouse,
  postStockMoveWithValuation,
  registerLocation,
  registerProduct,
  registerReorderRule,
  releaseReservation,
  reserveStock,
  revalueStandardCost,
  type InventoryState,
  type InventoryValuationAccounts,
  type PostStockMoveResult,
  type Product,
  type ReorderRule,
  type StockLocation,
  type StockMove,
  type StockReservation,
  type ValuationLayer,
  type Warehouse,
} from "../index.js";
import { FunctionalCurrencyOnlyError, SubledgerError } from "./errors.js";
import {
  canonicalQuantity,
  loadInventoryState,
  findDefaultLocation,
  loadedRule,
  loadProduct,
  loadValuationAccounts,
  requireValuationAccounts,
  type Scope,
} from "./load.js";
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
import { FieldConflictError, RecordNotFoundError } from "@ozeno/kernel/db";

type TenantColumn = AnyPgColumn;

export type Actor = Scope & Pick<SecurityContext, "actorId" | "actorType" | "agentId">;

function dec(money: Money): string {
  return toDecimal(money.minorUnits, money.scale);
}

function scoped(table: { readonly tenantId: TenantColumn; readonly companyId: TenantColumn }, ctx: Scope) {
  return and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId));
}

function entryLines(entry: JournalEntry): EntryLineInput[] {
  return entry.lines.map((line) => ({
    accountId: line.accountId,
    debit: line.debit,
    credit: line.credit,
    ...(line.memo === undefined ? {} : { memo: line.memo }),
  }));
}

function layerChanged(previous: ValuationLayer, next: ValuationLayer): boolean {
  return (
    previous.productId !== next.productId ||
    previous.moveId !== next.moveId ||
    previous.remainingQty !== next.remainingQty ||
    previous.unitCost.minorUnits !== next.unitCost.minorUnits ||
    previous.remainingValue?.minorUnits !== next.remainingValue?.minorUnits ||
    previous.receivedDate !== next.receivedDate
  );
}

/** Writes the difference between two layer lists: deletes by id, inserts new layers, updates changed ones in place (keeping seq). */
async function persistLayers(db: OzenoDb, ctx: Actor, before: InventoryState, after: InventoryState): Promise<void> {
  const previous = new Map(before.valuationLayers.map((layer) => [layer.id, layer] as const));
  const next = new Map(after.valuationLayers.map((layer) => [layer.id, layer] as const));
  for (const id of previous.keys()) {
    if (!next.has(id)) {
      await db.delete(valuationLayers).where(and(scoped(valuationLayers, ctx), eq(valuationLayers.id, id)));
    }
  }
  for (const layer of after.valuationLayers) {
    if (layer.remainingValue === undefined) {
      throw new SubledgerError(`Valuation layer "${layer.id}" has no remaining value`);
    }
    const values = {
      productId: layer.productId,
      moveId: layer.moveId,
      remainingQty: canonicalQuantity(layer.remainingQty),
      unitCost: dec(layer.unitCost),
      remainingValue: dec(layer.remainingValue),
      receivedDate: layer.receivedDate,
    };
    const old = previous.get(layer.id);
    if (old === undefined) {
      await db.insert(valuationLayers).values({ tenantId: ctx.tenantId, companyId: ctx.companyId, id: layer.id, ...values });
    } else if (layerChanged(old, layer)) {
      await db.update(valuationLayers).set(values).where(and(scoped(valuationLayers, ctx), eq(valuationLayers.id, layer.id)));
    }
  }
}

/** The order line a move receives or delivers. */
export type StockLink =
  | { readonly purchaseOrderId: string; readonly purchaseLineId: string }
  | { readonly salesOrderId: string; readonly salesLineNo: number };

/**
 * Persists one pure stock movement: the journal entry first (the move row's trigger requires it), then the
 * move, then the layer differences. Shared by inventory commands, purchase receipts and deliveries.
 */
export async function persistStockResult(
  db: OzenoDb,
  ctx: Actor,
  before: InventoryState,
  result: PostStockMoveResult,
  link?: StockLink,
  /** What the journal entry is about. */
  memo?: string,
): Promise<void> {
  const move = result.move;
  if (result.entry !== undefined) {
    await postEntry(db, ctx, {
      id: result.entry.id,
      entryDate: move.moveDate,
      sourceType: "stock_move",
      sourceId: move.id,
      ...(memo === undefined ? {} : { memo }),
      lines: entryLines(result.entry),
    });
  }
  await db.insert(stockMoves).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: move.id,
    productId: move.productId,
    sourceLocationId: move.sourceLocationId,
    destLocationId: move.destLocationId,
    quantity: canonicalQuantity(move.quantity),
    moveDate: move.moveDate,
    lotNumber: move.lotNumber ?? null,
    reference: move.reference ?? null,
    entryId: result.entry?.id ?? null,
    ...link,
  });
  await persistLayers(db, ctx, before, result.state);
}

export async function saveInventorySettings(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly inventoryAssetAccountId: string;
    readonly stockInterimAccountId: string;
    readonly cogsAccountId: string;
    readonly inventoryLossAccountId: string;
    readonly purchasePriceVarianceAccountId?: string;
  },
): Promise<InventoryValuationAccounts> {
  const existing = await loadValuationAccounts(db, ctx);
  const values = {
    stockInterimAccountId: input.stockInterimAccountId,
    cogsAccountId: input.cogsAccountId,
    inventoryLossAccountId: input.inventoryLossAccountId,
    purchasePriceVarianceAccountId: input.purchasePriceVarianceAccountId ?? null,
  };
  if (existing === undefined) {
    await db.insert(inventorySettings).values({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      inventoryAssetAccountId: input.inventoryAssetAccountId,
      ...values,
    });
  } else {
    if (existing.inventoryAssetAccountId !== input.inventoryAssetAccountId) {
      throw new SubledgerError("The inventory asset account is fixed once set");
    }
    await db.update(inventorySettings).set(values).where(scoped(inventorySettings, ctx));
  }
  await appendAuditRow(db, ctx, { entity: "inventory_settings", recordId: ctx.companyId, action: "save", payload: input });
  const saved = await loadValuationAccounts(db, ctx);
  if (saved === undefined) {
    throw new SubledgerError("Inventory settings were not saved");
  }
  return saved;
}

async function requireFree(db: OzenoDb, ctx: Scope, field: "sku" | "barcode", value: string, productId: string): Promise<void> {
  const [taken] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(scoped(products, ctx), eq(products[field], value)));
  if (taken !== undefined && taken.id !== productId) {
    throw new FieldConflictError(field, `Another product already has the ${field === "sku" ? "SKU" : "barcode"} "${value}"`);
  }
}

/** Only these change after creation: past stock was counted in the unit and costed by the method. */
export async function updateProduct(
  db: OzenoDb,
  ctx: Actor,
  id: string,
  changes: { readonly name?: string | undefined; readonly barcode?: string | null | undefined; readonly isActive?: boolean | undefined },
): Promise<Product> {
  if (typeof changes.barcode === "string") {
    await requireFree(db, ctx, "barcode", changes.barcode, id);
  }
  const updated = await db
    .update(products)
    .set(changes)
    .where(and(scoped(products, ctx), eq(products.id, id)))
    .returning({ id: products.id });
  if (updated.length !== 1) {
    throw new RecordNotFoundError("Product not found");
  }
  await appendAuditRow(db, ctx, { entity: "product", recordId: id, action: "update", payload: changes });
  return loadProduct(db, ctx, id);
}

export async function createProduct(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly id?: string;
    readonly sku: string;
    readonly name: string;
    readonly uom: string;
    readonly tracking: Product["tracking"];
    readonly costingMethod: Product["costingMethod"];
    readonly standardCost?: Money;
    readonly barcode?: string;
    readonly isActive?: boolean;
  },
): Promise<Product> {
  const ledger = await loadLedger(db, ctx);
  if (input.standardCost !== undefined && (input.standardCost.currency !== ledger.functionalCurrency || input.standardCost.scale !== ledger.scale)) {
    throw new FunctionalCurrencyOnlyError(`Standard cost must be in ${ledger.functionalCurrency} (scale ${ledger.scale})`);
  }
  const product: Product = {
    id: input.id ?? randomUUID(),
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    sku: input.sku,
    name: input.name,
    uom: input.uom,
    tracking: input.tracking,
    costingMethod: input.costingMethod,
    ...(input.standardCost === undefined ? {} : { standardCost: input.standardCost }),
    ...(input.barcode === undefined ? {} : { barcode: input.barcode }),
    isActive: input.isActive ?? true,
  };
  registerProduct([], product);
  await requireFree(db, ctx, "sku", product.sku, product.id);
  if (product.barcode !== undefined) {
    await requireFree(db, ctx, "barcode", product.barcode, product.id);
  }
  await db.insert(products).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: product.id,
    sku: product.sku,
    name: product.name,
    uom: product.uom,
    tracking: product.tracking,
    costingMethod: product.costingMethod,
    standardCost: product.standardCost === undefined ? null : dec(product.standardCost),
    barcode: product.barcode ?? null,
    isActive: product.isActive,
  });
  await appendAuditRow(db, ctx, { entity: "product", recordId: product.id, action: "create", payload: { sku: product.sku } });
  return loadProduct(db, ctx, product.id);
}

export async function createLocation(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly id?: string;
    readonly code: string;
    readonly name: string;
    readonly type: StockLocation["type"];
    readonly parentLocationId?: string;
    readonly warehouseId?: string;
    readonly isActive?: boolean;
  },
): Promise<StockLocation> {
  const location: StockLocation = {
    id: input.id ?? randomUUID(),
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    code: input.code,
    name: input.name,
    type: input.type,
    ...(input.parentLocationId === undefined ? {} : { parentLocationId: input.parentLocationId }),
    ...(input.warehouseId === undefined ? {} : { warehouseId: input.warehouseId }),
    isActive: input.isActive ?? true,
  };
  const existing = (await db.select().from(locations).where(scoped(locations, ctx))).map(
    (row): StockLocation => ({
      id: row.id,
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      code: row.code,
      name: row.name,
      type: row.type as StockLocation["type"],
      ...(row.warehouseId === null ? {} : { warehouseId: row.warehouseId }),
      ...(row.parentLocationId === null ? {} : { parentLocationId: row.parentLocationId }),
      isActive: row.isActive,
    }),
  );
  registerLocation(existing, location);
  await db.insert(locations).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: location.id,
    code: location.code,
    name: location.name,
    type: location.type,
    warehouseId: location.warehouseId ?? null,
    parentLocationId: location.parentLocationId ?? null,
    isActive: location.isActive,
  });
  await appendAuditRow(db, ctx, { entity: "location", recordId: location.id, action: "create", payload: { code: location.code } });
  return location;
}

export async function createWarehouseCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly id?: string; readonly code: string; readonly name: string },
): Promise<Warehouse> {
  const currentLocations = (await db.select().from(locations).where(scoped(locations, ctx))).map(
    (row): StockLocation => ({
      id: row.id,
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      code: row.code,
      name: row.name,
      type: row.type as StockLocation["type"],
      ...(row.warehouseId === null ? {} : { warehouseId: row.warehouseId }),
      ...(row.parentLocationId === null ? {} : { parentLocationId: row.parentLocationId }),
      isActive: row.isActive,
    }),
  );
  const currentWarehouses = (await db.select().from(warehouses).where(scoped(warehouses, ctx))).map(
    (row): Warehouse => ({
      id: row.id,
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      code: row.code,
      name: row.name,
      rootLocationId: row.rootLocationId,
      stockLocationId: row.stockLocationId,
      isActive: row.isActive,
    }),
  );
  const result = createWarehouse(currentLocations, currentWarehouses, {
    id: input.id ?? randomUUID(),
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    code: input.code,
    name: input.name,
  });
  const known = new Set(currentLocations.map((location) => location.id));
  for (const location of result.locations.filter((candidate) => !known.has(candidate.id))) {
    await db.insert(locations).values({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      id: location.id,
      code: location.code,
      name: location.name,
      type: location.type,
      warehouseId: location.warehouseId ?? null,
      parentLocationId: location.parentLocationId ?? null,
      isActive: location.isActive,
    });
  }
  await db.insert(warehouses).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: result.warehouse.id,
    code: result.warehouse.code,
    name: result.warehouse.name,
    rootLocationId: result.warehouse.rootLocationId,
    stockLocationId: result.warehouse.stockLocationId,
    isActive: result.warehouse.isActive,
  });
  await appendAuditRow(db, ctx, { entity: "warehouse", recordId: result.warehouse.id, action: "create", payload: { code: input.code } });
  return result.warehouse;
}

export interface PostStockMoveInput {
  readonly id?: string;
  readonly productId: string;
  readonly sourceLocationId: string;
  readonly destLocationId: string;
  readonly quantity: string;
  readonly moveDate: string;
  readonly lotNumber?: string;
  readonly reference?: string;
  /** Required for valued inbound moves (external to stock). */
  readonly unitCost?: Money;
  readonly layerId?: string;
  /** What the journal entry is about. */
  readonly memo?: string;
}

export async function postStockMove(db: OzenoDb, ctx: Actor, input: PostStockMoveInput): Promise<PostStockMoveResult> {
  const ledger = await loadLedger(db, ctx);
  if (input.unitCost !== undefined && (input.unitCost.currency !== ledger.functionalCurrency || input.unitCost.scale !== ledger.scale)) {
    throw new FunctionalCurrencyOnlyError(`Valued stock moves post in ${ledger.functionalCurrency} (scale ${ledger.scale}) only`);
  }
  const accounts = await requireValuationAccounts(db, ctx);
  const periods = await loadPeriods(db, ctx);
  const moveId = input.id ?? randomUUID();
  const before = await loadInventoryState(db, ctx, { productId: input.productId, moveId });
  const move: StockMove = {
    id: moveId,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    productId: input.productId,
    sourceLocationId: input.sourceLocationId,
    destLocationId: input.destLocationId,
    quantity: toDecimalString(canonicalQuantity(input.quantity)),
    moveDate: input.moveDate,
    ...(input.lotNumber === undefined ? {} : { lotNumber: input.lotNumber }),
    ...(input.reference === undefined ? {} : { reference: input.reference }),
  };
  const result = postStockMoveWithValuation(before, move, {
    accounts,
    periods,
    entryId: randomUUID(),
    layerId: input.layerId ?? randomUUID(),
    ...(input.unitCost === undefined ? {} : { unitCost: input.unitCost }),
  });
  await persistStockResult(db, ctx, before, result, undefined, input.memo);
  await appendAuditRow(db, ctx, { entity: "stock_move", recordId: move.id, action: "post", payload: { productId: move.productId } });
  return result;
}

export async function revalueStandardCostCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly productId: string; readonly newStandardCost: Money; readonly revaluationDate: string; readonly layerId?: string },
): Promise<{ readonly product: Product; readonly deltaMinorUnits: bigint }> {
  const ledger = await loadLedger(db, ctx);
  if (input.newStandardCost.currency !== ledger.functionalCurrency || input.newStandardCost.scale !== ledger.scale) {
    throw new FunctionalCurrencyOnlyError(`Standard cost revaluations post in ${ledger.functionalCurrency} only`);
  }
  const accounts = await requireValuationAccounts(db, ctx);
  const periods = await loadPeriods(db, ctx);
  const before = await loadInventoryState(db, ctx);
  const entryId = randomUUID();
  const result = revalueStandardCost(before, ctx.tenantId, ctx.companyId, input.productId, {
    newStandardCost: input.newStandardCost,
    revaluationDate: input.revaluationDate,
    accounts,
    periods,
    entryId,
    layerId: input.layerId ?? randomUUID(),
  });
  if (result.entry !== undefined) {
    await postEntry(db, ctx, {
      id: entryId,
      entryDate: input.revaluationDate,
      sourceType: "revaluation",
      sourceId: input.productId,
      lines: entryLines(result.entry),
    });
  }
  await db
    .update(products)
    .set({ standardCost: dec(input.newStandardCost) })
    .where(and(scoped(products, ctx), eq(products.id, input.productId)));
  await persistLayers(db, ctx, before, result.state);
  await appendAuditRow(db, ctx, { entity: "product", recordId: input.productId, action: "revalue", payload: { delta: result.deltaMinorUnits.toString() } });
  return { product: await loadProduct(db, ctx, input.productId), deltaMinorUnits: result.deltaMinorUnits };
}

export async function reserveCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly id?: string; readonly productId: string; readonly locationId: string; readonly quantity: string; readonly referenceId: string },
): Promise<StockReservation> {
  const state = await loadInventoryState(db, ctx);
  const id = input.id ?? randomUUID();
  const next = reserveStock(state.moves, state.reservations, {
    id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    productId: input.productId,
    locationId: input.locationId,
    quantity: toDecimalString(canonicalQuantity(input.quantity)),
    referenceId: input.referenceId,
  });
  const created = next.find((reservation) => reservation.id === id);
  if (created === undefined) {
    throw new SubledgerError("Reservation was not created");
  }
  await db.insert(stockReservations).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id,
    productId: created.productId,
    locationId: created.locationId,
    quantity: canonicalQuantity(created.quantity),
    referenceId: created.referenceId,
    status: "active",
  });
  await appendAuditRow(db, ctx, { entity: "reservation", recordId: id, action: "reserve", payload: { referenceId: input.referenceId } });
  return { ...created, status: "active" };
}

export async function releaseReservationCommand(db: OzenoDb, ctx: Actor, reservationId: string): Promise<StockReservation> {
  const state = await loadInventoryState(db, ctx);
  const next = releaseReservation(state.reservations, ctx.tenantId, ctx.companyId, reservationId);
  const released = next.find((reservation) => reservation.id === reservationId);
  if (released === undefined) {
    throw new RecordNotFoundError(`Reservation "${reservationId}" not found`);
  }
  await db
    .update(stockReservations)
    .set({ status: released.status })
    .where(and(scoped(stockReservations, ctx), eq(stockReservations.id, reservationId)));
  await appendAuditRow(db, ctx, { entity: "reservation", recordId: reservationId, action: "release", payload: {} });
  return released;
}

/**
 * One rule per product, at the default stock location (specs/reorder-rules.spec.md §2, §3). It creates
 * the rule, changes it or brings a removed one back. The product and location of a rule never change.
 */
export async function setReorderRule(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly productId: string; readonly minQty: string; readonly targetQty: string; readonly multipleQty?: string | undefined },
): Promise<ReorderRule> {
  const { locationId, existing } = await findReorderRule(db, ctx, input.productId);
  const rule: ReorderRule = {
    id: existing?.id ?? randomUUID(),
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    productId: input.productId,
    locationId,
    minQty: toDecimalString(canonicalQuantity(input.minQty)),
    maxQty: toDecimalString(canonicalQuantity(input.targetQty)),
    ...(input.multipleQty === undefined ? {} : { multipleQty: toDecimalString(canonicalQuantity(input.multipleQty)) }),
    isActive: true,
  };
  registerReorderRule(await loadInventoryState(db, ctx, { productId: input.productId, moveId: "" }), [], rule);
  const levels = { minQty: rule.minQty, maxQty: rule.maxQty, multipleQty: rule.multipleQty ?? null, isActive: true };
  if (existing === undefined) {
    await db.insert(reorderRules).values({ tenantId: ctx.tenantId, companyId: ctx.companyId, id: rule.id, productId: rule.productId, locationId, preferredVendorPartyId: null, ...levels });
  } else {
    await db.update(reorderRules).set(levels).where(and(scoped(reorderRules, ctx), eq(reorderRules.id, rule.id)));
  }
  await appendAuditRow(db, ctx, {
    entity: "reorder_rule",
    recordId: rule.id,
    action: "set",
    payload: { productId: rule.productId, locationId, minQty: rule.minQty, targetQty: rule.maxQty, ...(rule.multipleQty === undefined ? {} : { multipleQty: rule.multipleQty }) },
  });
  return rule;
}

/** The row is kept, switched off. */
export async function removeReorderRule(db: OzenoDb, ctx: Actor, productId: string): Promise<ReorderRule> {
  const { existing } = await findReorderRule(db, ctx, productId);
  if (existing === undefined || !existing.isActive) {
    throw new RecordNotFoundError("This product has no stock level to remove");
  }
  await db.update(reorderRules).set({ isActive: false }).where(and(scoped(reorderRules, ctx), eq(reorderRules.id, existing.id)));
  await appendAuditRow(db, ctx, { entity: "reorder_rule", recordId: existing.id, action: "remove", payload: { productId } });
  return loadedRule({ ...existing, isActive: false }, ctx);
}

async function findReorderRule(db: OzenoDb, ctx: Scope, productId: string) {
  const locationId = await findDefaultLocation(db, ctx, "internal");
  if (locationId === undefined) {
    throw new SubledgerError("No active internal location is configured");
  }
  const [existing] = await db
    .select()
    .from(reorderRules)
    .where(and(scoped(reorderRules, ctx), eq(reorderRules.productId, productId), eq(reorderRules.locationId, locationId)));
  return { locationId, existing };
}
