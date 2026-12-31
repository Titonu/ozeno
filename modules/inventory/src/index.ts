/**
 * @ozeno/inventory — P1 Zero-State Wedge: Inventory & FIFO Valuation (AGPLv3)
 *
 * Contract source of truth: specs/inventory.spec.md
 * Invariants: Double-entry stock conservation (source -> dest), exact DecimalString quantities
 * (NUMERIC(20, 6)), hierarchical StockLocation with cycle/depth guards, Product costingMethod hook
 * & mobile barcode lookup, overselling-proof reservations, FIFO perpetual GL valuation, SAVEPOINT staging.
 */

import {
  createMoney,
  CurrencyMismatchError,
  InvalidMoneyError,
  runInSavepointSandbox,
  toDecimalString,
  validateAndPostEntry,
  type CurrencyCode,
  type DecimalString,
  type ExecutionMode,
  type JournalEntry,
  type Money,
  type SandboxResult,
  type ZenblockDefinition,
} from "@ozeno/kernel";
import { PeriodClosedError, type FiscalPeriod } from "@ozeno/accounting";
import { Decimal } from "decimal.js";
import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Error Classes                                                              */
/* -------------------------------------------------------------------------- */

export class ProductError extends Error {
  constructor(message = "Invalid or duplicate product") {
    super(message);
    this.name = "ProductError";
  }
}

export class LocationError extends Error {
  constructor(message = "Invalid or duplicate stock location") {
    super(message);
    this.name = "LocationError";
  }
}

export class StockMoveError extends Error {
  constructor(message = "Invalid stock move") {
    super(message);
    this.name = "StockMoveError";
  }
}

export class InsufficientStockError extends Error {
  constructor(message = "Insufficient available stock") {
    super(message);
    this.name = "InsufficientStockError";
  }
}

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type TrackingMode = "none" | "lot" | "serial";

export type CostingMethod = "fifo" | "avco" | "standard";

export interface Product {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly sku: string;
  readonly name: string;
  readonly uom: string;
  readonly tracking: TrackingMode;
  readonly costingMethod: CostingMethod;
  readonly standardCost?: Money;
  readonly barcode?: string;
  readonly isActive: boolean;
}

export type LocationType =
  | "internal"
  | "vendor"
  | "customer"
  | "inventory_loss"
  | "production"
  | "transit";

export interface StockLocation {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly code: string;
  readonly name: string;
  readonly type: LocationType;
  readonly warehouseId?: string;
  readonly parentLocationId?: string;
  readonly isActive: boolean;
}

export interface StockMove {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly productId: string;
  readonly sourceLocationId: string;
  readonly destLocationId: string;
  readonly quantity: DecimalString;
  readonly moveDate: string;
  readonly lotNumber?: string;
  readonly reference?: string;
}

export type ReservationStatus = "active" | "released" | "consumed";

export interface StockReservation {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly productId: string;
  readonly locationId: string;
  readonly quantity: DecimalString;
  readonly referenceId: string;
  readonly status: ReservationStatus;
}

export interface StockAvailability {
  readonly onHand: DecimalString;
  readonly reserved: DecimalString;
  readonly available: DecimalString;
}

export interface ValuationLayer {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly productId: string;
  readonly moveId: string;
  readonly remainingQty: DecimalString;
  readonly unitCost: Money;
  readonly remainingValue?: Money;
  readonly receivedDate: string;
}

export interface InventoryValuationAccounts {
  readonly inventoryAssetAccountId: string;
  readonly stockInterimAccountId: string;
  readonly cogsAccountId: string;
  readonly inventoryLossAccountId: string;
}

export interface InventoryState {
  readonly products: readonly Product[];
  readonly locations: readonly StockLocation[];
  readonly moves: readonly StockMove[];
  readonly reservations: readonly StockReservation[];
  readonly valuationLayers: readonly ValuationLayer[];
}

export interface PostStockMoveOptions {
  readonly unitCost?: Money;
  readonly accounts?: InventoryValuationAccounts;
  readonly periods?: readonly FiscalPeriod[];
  readonly entryId?: string;
  readonly layerId?: string;
}

export interface PostStockMoveResult {
  readonly state: InventoryState;
  readonly move: StockMove;
  readonly valuationAmount?: Money;
  readonly entry?: JournalEntry;
}

export interface InventoryAdjustmentProposalState extends Record<string, unknown> {
  readonly productId: string;
  readonly locationId: string;
  readonly currentOnHand: DecimalString;
  readonly countedQty: DecimalString;
  readonly reason: string;
}

/* -------------------------------------------------------------------------- */
/* Internal Helpers                                                           */
/* -------------------------------------------------------------------------- */

const HighPrecisionDecimal = Decimal.clone({ precision: 40 });
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LOCATION_HIERARCHY_DEPTH = 64;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_REGEX.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function roundHalfUpToBigInt(value: Decimal): bigint {
  return BigInt(value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0));
}

function formatDecimalString(value: Decimal): DecimalString {
  const fixed = value.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6);
  let end = fixed.length;
  if (fixed.includes(".")) {
    while (end > 0 && fixed.charCodeAt(end - 1) === 48) {
      end -= 1;
    }
    if (end > 0 && fixed.charCodeAt(end - 1) === 46) {
      end -= 1;
    }
  }
  const trimmed = fixed.slice(0, end);
  const normalized = trimmed === "-0" || trimmed === "" ? "0" : trimmed;
  return toDecimalString(normalized);
}

function parsePositiveQuantity(
  qty: string,
  label: string,
  ErrorClass: new (msg: string) => Error,
): Decimal {
  let valid: DecimalString;
  try {
    valid = toDecimalString(qty);
  } catch (err) {
    if (err instanceof InvalidMoneyError) {
      throw new ErrorClass(`Invalid ${label} "${qty}": ${err.message}`);
    }
    throw err;
  }
  const dec = new HighPrecisionDecimal(valid);
  if (dec.lte(0)) {
    throw new ErrorClass(`${label} must be strictly positive, got "${qty}"`);
  }
  return dec;
}

function parseNonNegativeQuantity(
  qty: string,
  label: string,
  ErrorClass: new (msg: string) => Error,
): Decimal {
  let valid: DecimalString;
  try {
    valid = toDecimalString(qty);
  } catch (err) {
    if (err instanceof InvalidMoneyError) {
      throw new ErrorClass(`Invalid ${label} "${qty}": ${err.message}`);
    }
    throw err;
  }
  const dec = new HighPrecisionDecimal(valid);
  if (dec.lt(0)) {
    throw new ErrorClass(`${label} must be non-negative, got "${qty}"`);
  }
  return dec;
}

function assertOpenInventoryPeriod(
  postingDate: string,
  periods: readonly FiscalPeriod[],
): void {
  if (!isValidIsoDate(postingDate)) {
    throw new StockMoveError(`Invalid ISO moveDate "${postingDate}"`);
  }
  let matchedOpen = false;
  for (const period of periods) {
    if (postingDate >= period.startDate && postingDate <= period.endDate) {
      if (period.status === "closed") {
        throw new PeriodClosedError(
          `Fiscal period "${period.id}" (${period.startDate}..${period.endDate}) is closed`,
        );
      }
      matchedOpen = true;
    }
  }
  if (!matchedOpen) {
    throw new PeriodClosedError(
      `No open fiscal period covers posting date "${postingDate}"`,
    );
  }
}

function isManagedLocation(type: LocationType): boolean {
  return type === "internal" || type === "transit";
}

function assertValidValuationAccounts(accounts: InventoryValuationAccounts): void {
  if (
    accounts.inventoryAssetAccountId.trim().length === 0 ||
    accounts.stockInterimAccountId.trim().length === 0 ||
    accounts.cogsAccountId.trim().length === 0 ||
    accounts.inventoryLossAccountId.trim().length === 0
  ) {
    throw new StockMoveError("All InventoryValuationAccounts IDs must be non-empty");
  }
}

/* -------------------------------------------------------------------------- */
/* Product Catalog & Barcode Lookup                                           */
/* -------------------------------------------------------------------------- */

export function registerProduct(
  products: readonly Product[],
  product: Product,
): readonly Product[] {
  if (
    product.id.trim().length === 0 ||
    product.tenantId.trim().length === 0 ||
    product.companyId.trim().length === 0 ||
    product.sku.trim().length === 0 ||
    product.name.trim().length === 0 ||
    product.uom.trim().length === 0
  ) {
    throw new ProductError(
      "Product id, tenantId, companyId, sku, name, and uom must be non-empty",
    );
  }

  const normalizedSku = product.sku.trim();
  const scoped = products.filter(
    (p) => p.tenantId === product.tenantId && p.companyId === product.companyId,
  );

  if (scoped.some((p) => p.id === product.id)) {
    throw new ProductError(
      `Product id "${product.id}" already exists for ${product.tenantId}/${product.companyId}`,
    );
  }
  if (scoped.some((p) => p.sku.trim() === normalizedSku)) {
    throw new ProductError(
      `Product SKU "${normalizedSku}" already exists for ${product.tenantId}/${product.companyId}`,
    );
  }

  let normalizedBarcode: string | undefined;
  if (product.barcode !== undefined) {
    const trimmedBarcode = product.barcode.trim();
    if (trimmedBarcode.length === 0) {
      throw new ProductError("Product barcode must be non-empty when provided");
    }
    if (scoped.some((p) => p.barcode !== undefined && p.barcode.trim() === trimmedBarcode)) {
      throw new ProductError(
        `Product barcode "${trimmedBarcode}" already exists for ${product.tenantId}/${product.companyId}`,
      );
    }
    normalizedBarcode = trimmedBarcode;
  }

  if (product.standardCost !== undefined) {
    if (
      !Number.isInteger(product.standardCost.scale) ||
      product.standardCost.scale < 0 ||
      product.standardCost.scale > 6
    ) {
      throw new ProductError(`Invalid standardCost scale ${product.standardCost.scale}`);
    }
    if (product.standardCost.minorUnits < 0n) {
      throw new ProductError("Product standardCost must be non-negative");
    }
  }

  const normalized: Product = {
    id: product.id,
    tenantId: product.tenantId,
    companyId: product.companyId,
    sku: normalizedSku,
    name: product.name.trim(),
    uom: product.uom.trim(),
    tracking: product.tracking,
    costingMethod: product.costingMethod,
    isActive: product.isActive,
    ...(product.standardCost !== undefined ? { standardCost: product.standardCost } : {}),
    ...(normalizedBarcode !== undefined ? { barcode: normalizedBarcode } : {}),
  };

  return Object.freeze([...products, Object.freeze(normalized)]);
}

export function lookupProductByBarcode(
  products: readonly Product[],
  tenantId: string,
  companyId: string,
  barcode: string,
): Product | undefined {
  if (
    tenantId.trim().length === 0 ||
    companyId.trim().length === 0 ||
    barcode.trim().length === 0
  ) {
    throw new ProductError("tenantId, companyId, and barcode must be non-empty");
  }
  const target = barcode.trim();
  return products.find(
    (p) =>
      p.tenantId === tenantId &&
      p.companyId === companyId &&
      p.barcode !== undefined &&
      p.barcode.trim() === target,
  );
}

/* -------------------------------------------------------------------------- */
/* Hierarchical Stock Locations                                               */
/* -------------------------------------------------------------------------- */

export function registerLocation(
  locations: readonly StockLocation[],
  location: StockLocation,
): readonly StockLocation[] {
  if (
    location.id.trim().length === 0 ||
    location.tenantId.trim().length === 0 ||
    location.companyId.trim().length === 0 ||
    location.code.trim().length === 0 ||
    location.name.trim().length === 0
  ) {
    throw new LocationError(
      "Location id, tenantId, companyId, code, and name must be non-empty",
    );
  }

  const normalizedCode = location.code.trim();
  const scoped = locations.filter(
    (l) => l.tenantId === location.tenantId && l.companyId === location.companyId,
  );

  if (scoped.some((l) => l.id === location.id)) {
    throw new LocationError(
      `Location id "${location.id}" already exists for ${location.tenantId}/${location.companyId}`,
    );
  }
  if (scoped.some((l) => l.code.trim() === normalizedCode)) {
    throw new LocationError(
      `Location code "${normalizedCode}" already exists for ${location.tenantId}/${location.companyId}`,
    );
  }

  let normalizedWarehouseId: string | undefined;
  if (location.warehouseId !== undefined) {
    const trimmedWh = location.warehouseId.trim();
    if (trimmedWh.length === 0) {
      throw new LocationError("warehouseId must be non-empty when provided");
    }
    normalizedWarehouseId = trimmedWh;
  }

  if (location.parentLocationId !== undefined) {
    if (location.parentLocationId.trim().length === 0) {
      throw new LocationError("parentLocationId must be non-empty when provided");
    }
    if (location.parentLocationId === location.id) {
      throw new LocationError(`Location "${location.id}" cannot be its own parent`);
    }
    const parent = scoped.find((l) => l.id === location.parentLocationId);
    if (!parent) {
      throw new LocationError(
        `Parent location "${location.parentLocationId}" not found in ${location.tenantId}/${location.companyId}`,
      );
    }
    const parentChain = resolveLocationHierarchy(
      scoped,
      location.tenantId,
      location.companyId,
      parent.id,
    );
    if (parentChain.length >= MAX_LOCATION_HIERARCHY_DEPTH) {
      throw new LocationError(
        `Location hierarchy exceeds maximum depth of ${MAX_LOCATION_HIERARCHY_DEPTH}`,
      );
    }
  }

  const normalized: StockLocation = {
    id: location.id,
    tenantId: location.tenantId,
    companyId: location.companyId,
    code: normalizedCode,
    name: location.name.trim(),
    type: location.type,
    isActive: location.isActive,
    ...(normalizedWarehouseId !== undefined ? { warehouseId: normalizedWarehouseId } : {}),
    ...(location.parentLocationId !== undefined
      ? { parentLocationId: location.parentLocationId }
      : {}),
  };

  return Object.freeze([...locations, Object.freeze(normalized)]);
}

export function resolveLocationHierarchy(
  locations: readonly StockLocation[],
  tenantId: string,
  companyId: string,
  locationId: string,
): readonly StockLocation[] {
  if (
    tenantId.trim().length === 0 ||
    companyId.trim().length === 0 ||
    locationId.trim().length === 0
  ) {
    throw new LocationError("tenantId, companyId, and locationId must be non-empty");
  }

  const byId = new Map<string, StockLocation>();
  for (const loc of locations) {
    if (loc.tenantId === tenantId && loc.companyId === companyId) {
      byId.set(loc.id, loc);
    }
  }

  const chain: StockLocation[] = [];
  const visited = new Set<string>();
  let currentId: string | undefined = locationId;

  while (currentId !== undefined) {
    if (visited.has(currentId)) {
      throw new LocationError(`Cycle detected in location hierarchy at "${currentId}"`);
    }
    if (chain.length >= MAX_LOCATION_HIERARCHY_DEPTH) {
      throw new LocationError(
        `Location hierarchy exceeds maximum depth of ${MAX_LOCATION_HIERARCHY_DEPTH}`,
      );
    }
    const node = byId.get(currentId);
    if (!node) {
      throw new LocationError(
        `Location "${currentId}" not found in ${tenantId}/${companyId}`,
      );
    }
    visited.add(currentId);
    chain.push(node);
    currentId = node.parentLocationId;
  }

  return Object.freeze(chain);
}

/* -------------------------------------------------------------------------- */
/* Stock On-Hand, Availability & Reservations                                 */
/* -------------------------------------------------------------------------- */

export function computeOnHandQuantity(
  moves: readonly StockMove[],
  tenantId: string,
  companyId: string,
  productId: string,
  locationId: string,
): DecimalString {
  if (
    tenantId.trim().length === 0 ||
    companyId.trim().length === 0 ||
    productId.trim().length === 0 ||
    locationId.trim().length === 0
  ) {
    throw new StockMoveError(
      "tenantId, companyId, productId, and locationId must be non-empty",
    );
  }

  let total = new HighPrecisionDecimal(0);
  for (const move of moves) {
    if (
      move.tenantId !== tenantId ||
      move.companyId !== companyId ||
      move.productId !== productId
    ) {
      continue;
    }
    const qty = parsePositiveQuantity(move.quantity, "move.quantity", StockMoveError);
    if (move.destLocationId === locationId) {
      total = total.plus(qty);
    }
    if (move.sourceLocationId === locationId) {
      total = total.minus(qty);
    }
  }

  return formatDecimalString(total);
}

export function computeStockAvailability(
  moves: readonly StockMove[],
  reservations: readonly StockReservation[],
  tenantId: string,
  companyId: string,
  productId: string,
  locationId: string,
): StockAvailability {
  const onHandStr = computeOnHandQuantity(
    moves,
    tenantId,
    companyId,
    productId,
    locationId,
  );
  const onHandDec = new HighPrecisionDecimal(onHandStr);

  let reservedDec = new HighPrecisionDecimal(0);
  for (const res of reservations) {
    if (
      res.tenantId === tenantId &&
      res.companyId === companyId &&
      res.productId === productId &&
      res.locationId === locationId &&
      res.status === "active"
    ) {
      reservedDec = reservedDec.plus(
        parsePositiveQuantity(res.quantity, "reservation.quantity", StockMoveError),
      );
    }
  }

  const availableDec = onHandDec.minus(reservedDec);
  return Object.freeze({
    onHand: onHandStr,
    reserved: formatDecimalString(reservedDec),
    available: formatDecimalString(availableDec),
  });
}

export function reserveStock(
  moves: readonly StockMove[],
  reservations: readonly StockReservation[],
  reservation: Omit<StockReservation, "status">,
): readonly StockReservation[] {
  if (
    reservation.id.trim().length === 0 ||
    reservation.tenantId.trim().length === 0 ||
    reservation.companyId.trim().length === 0 ||
    reservation.productId.trim().length === 0 ||
    reservation.locationId.trim().length === 0 ||
    reservation.referenceId.trim().length === 0
  ) {
    throw new StockMoveError(
      "Reservation id, tenantId, companyId, productId, locationId, and referenceId must be non-empty",
    );
  }

  if (
    reservations.some(
      (r) =>
        r.tenantId === reservation.tenantId &&
        r.companyId === reservation.companyId &&
        r.id === reservation.id,
    )
  ) {
    throw new StockMoveError(
      `Reservation id "${reservation.id}" already exists for ${reservation.tenantId}/${reservation.companyId}`,
    );
  }

  const reqQty = parsePositiveQuantity(
    reservation.quantity,
    "reservation.quantity",
    StockMoveError,
  );
  const availability = computeStockAvailability(
    moves,
    reservations,
    reservation.tenantId,
    reservation.companyId,
    reservation.productId,
    reservation.locationId,
  );
  const availDec = new HighPrecisionDecimal(availability.available);
  if (reqQty.gt(availDec)) {
    throw new InsufficientStockError(
      `Cannot reserve ${reservation.quantity} of "${reservation.productId}" at "${reservation.locationId}" (available: ${availability.available})`,
    );
  }

  const created: StockReservation = Object.freeze({
    ...reservation,
    quantity: formatDecimalString(reqQty),
    status: "active",
  });

  return Object.freeze([...reservations, created]);
}

export function releaseReservation(
  reservations: readonly StockReservation[],
  tenantId: string,
  companyId: string,
  reservationId: string,
): readonly StockReservation[] {
  if (
    tenantId.trim().length === 0 ||
    companyId.trim().length === 0 ||
    reservationId.trim().length === 0
  ) {
    throw new StockMoveError("tenantId, companyId, and reservationId must be non-empty");
  }

  const idx = reservations.findIndex(
    (r) => r.tenantId === tenantId && r.companyId === companyId && r.id === reservationId,
  );
  if (idx === -1) {
    throw new StockMoveError(
      `Reservation "${reservationId}" not found in ${tenantId}/${companyId}`,
    );
  }
  const target = reservations[idx]!;
  if (target.status !== "active") {
    throw new StockMoveError(
      `Cannot release reservation "${reservationId}" in status "${target.status}"`,
    );
  }

  const updated = reservations.map((r, i) =>
    i === idx ? Object.freeze({ ...r, status: "released" as const }) : r,
  );
  return Object.freeze(updated);
}

/* -------------------------------------------------------------------------- */
/* Double-Entry Stock Move + FIFO Perpetual Valuation                         */
/* -------------------------------------------------------------------------- */

export function postStockMoveWithValuation(
  state: InventoryState,
  move: StockMove,
  options?: PostStockMoveOptions,
): PostStockMoveResult {
  if (
    move.id.trim().length === 0 ||
    move.tenantId.trim().length === 0 ||
    move.companyId.trim().length === 0 ||
    move.productId.trim().length === 0 ||
    move.sourceLocationId.trim().length === 0 ||
    move.destLocationId.trim().length === 0
  ) {
    throw new StockMoveError(
      "StockMove id, tenantId, companyId, productId, sourceLocationId, and destLocationId must be non-empty",
    );
  }
  if (!isValidIsoDate(move.moveDate)) {
    throw new StockMoveError(`Invalid ISO moveDate "${move.moveDate}"`);
  }
  if (move.sourceLocationId === move.destLocationId) {
    throw new StockMoveError("sourceLocationId and destLocationId must be different");
  }
  if (
    state.moves.some(
      (m) =>
        m.tenantId === move.tenantId &&
        m.companyId === move.companyId &&
        m.id === move.id,
    )
  ) {
    throw new StockMoveError(
      `StockMove id "${move.id}" already exists for ${move.tenantId}/${move.companyId}`,
    );
  }

  const qtyDec = parsePositiveQuantity(move.quantity, "move.quantity", StockMoveError);

  const product = state.products.find(
    (p) =>
      p.tenantId === move.tenantId &&
      p.companyId === move.companyId &&
      p.id === move.productId,
  );
  if (!product) {
    throw new ProductError(
      `Product "${move.productId}" not found in ${move.tenantId}/${move.companyId}`,
    );
  }
  if (!product.isActive) {
    throw new ProductError(`Product "${product.id}" is inactive`);
  }

  const sourceLoc = state.locations.find(
    (l) =>
      l.tenantId === move.tenantId &&
      l.companyId === move.companyId &&
      l.id === move.sourceLocationId,
  );
  if (!sourceLoc) {
    throw new LocationError(
      `Source location "${move.sourceLocationId}" not found in ${move.tenantId}/${move.companyId}`,
    );
  }
  if (!sourceLoc.isActive) {
    throw new LocationError(`Source location "${sourceLoc.id}" is inactive`);
  }
  const destLoc = state.locations.find(
    (l) =>
      l.tenantId === move.tenantId &&
      l.companyId === move.companyId &&
      l.id === move.destLocationId,
  );
  if (!destLoc) {
    throw new LocationError(
      `Destination location "${move.destLocationId}" not found in ${move.tenantId}/${move.companyId}`,
    );
  }
  if (!destLoc.isActive) {
    throw new LocationError(`Destination location "${destLoc.id}" is inactive`);
  }

  if (move.lotNumber !== undefined && move.lotNumber.trim().length === 0) {
    throw new StockMoveError("lotNumber must be non-empty when provided");
  }
  if (move.reference !== undefined && move.reference.trim().length === 0) {
    throw new StockMoveError("reference must be non-empty when provided");
  }

  if (product.tracking === "lot" || product.tracking === "serial") {
    if (!move.lotNumber || move.lotNumber.trim().length === 0) {
      throw new StockMoveError(
        `Product "${product.id}" (${product.tracking} tracking) requires a non-empty lotNumber`,
      );
    }
    if (product.tracking === "serial" && !qtyDec.eq(1)) {
      throw new StockMoveError(
        `Serialized product "${product.id}" requires quantity === "1", got "${move.quantity}"`,
      );
    }
  }

  if (isManagedLocation(sourceLoc.type)) {
    const availability = computeStockAvailability(
      state.moves,
      state.reservations,
      move.tenantId,
      move.companyId,
      move.productId,
      move.sourceLocationId,
    );
    const availDec = new HighPrecisionDecimal(availability.available);
    if (qtyDec.gt(availDec)) {
      throw new InsufficientStockError(
        `Insufficient available stock for "${move.productId}" at "${move.sourceLocationId}" (requested: ${move.quantity}, available: ${availability.available})`,
      );
    }
  }

  const frozenMove: StockMove = Object.freeze({
    ...move,
    quantity: formatDecimalString(qtyDec),
    ...(move.lotNumber !== undefined ? { lotNumber: move.lotNumber.trim() } : {}),
    ...(move.reference !== undefined ? { reference: move.reference.trim() } : {}),
  });

  const sourceManaged = isManagedLocation(sourceLoc.type);
  const destManaged = isManagedLocation(destLoc.type);

  if (!sourceManaged && !destManaged) {
    throw new StockMoveError(
      "StockMove must involve at least one internal or transit location",
    );
  }

  // Internal or transit transfer: physical quantity move only, zero GL/P&L impact
  if (sourceManaged && destManaged) {
    const nextState: InventoryState = Object.freeze({
      ...state,
      moves: Object.freeze([...state.moves, frozenMove]),
    });
    return Object.freeze({ state: nextState, move: frozenMove });
  }

  // Valued move (Inbound or Outbound)
  if (product.costingMethod !== "fifo") {
    throw new StockMoveError(
      `Costing method "${product.costingMethod}" is not yet implemented in Slice 1 (only "fifo" is active)`,
    );
  }
  if (!options?.accounts || !options.periods || !options.entryId || options.entryId.trim().length === 0) {
    throw new StockMoveError(
      "Valued stock move requires accounts, periods, and non-empty entryId",
    );
  }
  assertValidValuationAccounts(options.accounts);
  assertOpenInventoryPeriod(move.moveDate, options.periods);

  // Inbound (external -> internal/transit)
  if (!sourceManaged && destManaged) {
    if (!options.unitCost) {
      throw new StockMoveError("Inbound valued stock move requires unitCost");
    }
    if (!options.layerId || options.layerId.trim().length === 0) {
      throw new StockMoveError("Inbound valued stock move requires non-empty layerId");
    }
    const normalizedLayerId = options.layerId.trim();
    if (
      state.valuationLayers.some(
        (l) =>
          l.tenantId === move.tenantId &&
          l.companyId === move.companyId &&
          l.id === normalizedLayerId,
      )
    ) {
      throw new StockMoveError(
        `ValuationLayer id "${normalizedLayerId}" already exists for ${move.tenantId}/${move.companyId}`,
      );
    }
    if (
      !Number.isInteger(options.unitCost.scale) ||
      options.unitCost.scale < 0 ||
      options.unitCost.scale > 6
    ) {
      throw new StockMoveError(`Invalid unitCost scale ${options.unitCost.scale}`);
    }
    if (options.unitCost.minorUnits <= 0n) {
      throw new StockMoveError("Inbound unitCost must be strictly positive");
    }

    const totalMinor = roundHalfUpToBigInt(
      qtyDec.mul(new HighPrecisionDecimal(options.unitCost.minorUnits.toString())),
    );
    if (totalMinor <= 0n) {
      throw new StockMoveError("Inbound valuation amount must be strictly positive");
    }

    const valuationAmount = createMoney(
      totalMinor,
      options.unitCost.currency,
      options.unitCost.scale,
    );
    const zero = createMoney(0n, options.unitCost.currency, options.unitCost.scale);

    const entry = validateAndPostEntry({
      id: options.entryId.trim(),
      tenantId: move.tenantId,
      companyId: move.companyId,
      currency: options.unitCost.currency,
      lines: [
        {
          accountId: options.accounts.inventoryAssetAccountId,
          debit: valuationAmount,
          credit: zero,
          memo: `Inventory Receipt ${frozenMove.id}`,
        },
        {
          accountId: options.accounts.stockInterimAccountId,
          debit: zero,
          credit: valuationAmount,
          memo: `Stock Interim ${frozenMove.id}`,
        },
      ],
    });

    const newLayer: ValuationLayer = Object.freeze({
      id: normalizedLayerId,
      tenantId: move.tenantId,
      companyId: move.companyId,
      productId: move.productId,
      moveId: frozenMove.id,
      remainingQty: frozenMove.quantity,
      unitCost: options.unitCost,
      remainingValue: valuationAmount,
      receivedDate: move.moveDate,
    });

    const nextState: InventoryState = Object.freeze({
      ...state,
      moves: Object.freeze([...state.moves, frozenMove]),
      valuationLayers: Object.freeze([...state.valuationLayers, newLayer]),
    });

    return Object.freeze({
      state: nextState,
      move: frozenMove,
      valuationAmount,
      entry,
    });
  }

  // Outbound (internal/transit -> external): chronological FIFO consumption with zero-drift remainingValue
  let remainingToConsume = qtyDec;
  let totalValuationMinor = 0n;
  let valuationCurrency: CurrencyCode | undefined;
  let valuationScale: number | undefined;

  const matchingIndices: number[] = [];
  for (let i = 0; i < state.valuationLayers.length; i++) {
    const layer = state.valuationLayers[i]!;
    if (
      layer.tenantId === move.tenantId &&
      layer.companyId === move.companyId &&
      layer.productId === move.productId
    ) {
      matchingIndices.push(i);
    }
  }
  matchingIndices.sort((a, b) => {
    const dateA = state.valuationLayers[a]!.receivedDate;
    const dateB = state.valuationLayers[b]!.receivedDate;
    if (dateA !== dateB) {
      return dateA < dateB ? -1 : 1;
    }
    return a - b;
  });

  const updatedByIndex = new Map<number, ValuationLayer | null>();

  for (const idx of matchingIndices) {
    if (remainingToConsume.lte(0)) {
      break;
    }
    const layer = state.valuationLayers[idx]!;
    const layerRemaining = parsePositiveQuantity(
      layer.remainingQty,
      "layer.remainingQty",
      StockMoveError,
    );

    if (layer.remainingValue !== undefined) {
      if (
        layer.remainingValue.currency !== layer.unitCost.currency ||
        layer.remainingValue.scale !== layer.unitCost.scale
      ) {
        throw new CurrencyMismatchError(
          `FIFO layer "${layer.id}" remainingValue (${layer.remainingValue.currency}/${layer.remainingValue.scale}) does not match unitCost (${layer.unitCost.currency}/${layer.unitCost.scale})`,
        );
      }
    }

    if (valuationCurrency === undefined) {
      valuationCurrency = layer.unitCost.currency;
      valuationScale = layer.unitCost.scale;
    } else if (
      layer.unitCost.currency !== valuationCurrency ||
      layer.unitCost.scale !== valuationScale
    ) {
      throw new CurrencyMismatchError(
        `FIFO layers cannot mix currencies/scales (${valuationCurrency}/${valuationScale} vs ${layer.unitCost.currency}/${layer.unitCost.scale})`,
      );
    }

    const layerRemainingValMinor =
      layer.remainingValue !== undefined
        ? layer.remainingValue.minorUnits
        : roundHalfUpToBigInt(
            layerRemaining.mul(new HighPrecisionDecimal(layer.unitCost.minorUnits.toString())),
          );

    const consume = remainingToConsume.lte(layerRemaining)
      ? remainingToConsume
      : layerRemaining;
    const leftover = layerRemaining.minus(consume);

    let consumedValueMinor: bigint;
    if (leftover.eq(0)) {
      consumedValueMinor = layerRemainingValMinor;
    } else {
      consumedValueMinor = roundHalfUpToBigInt(
        consume.mul(new HighPrecisionDecimal(layer.unitCost.minorUnits.toString())),
      );
      if (layerRemainingValMinor > 1n && consumedValueMinor >= layerRemainingValMinor) {
        consumedValueMinor = layerRemainingValMinor - 1n;
      }
    }

    totalValuationMinor += consumedValueMinor;
    remainingToConsume = remainingToConsume.minus(consume);

    if (leftover.gt(0)) {
      updatedByIndex.set(
        idx,
        Object.freeze({
          ...layer,
          remainingQty: formatDecimalString(leftover),
          remainingValue: createMoney(
            layerRemainingValMinor - consumedValueMinor,
            valuationCurrency,
            valuationScale!,
          ),
        }),
      );
    } else {
      updatedByIndex.set(idx, null);
    }
  }

  const nextLayers: ValuationLayer[] = [];
  for (let i = 0; i < state.valuationLayers.length; i++) {
    if (updatedByIndex.has(i)) {
      const replacement = updatedByIndex.get(i);
      if (replacement !== null && replacement !== undefined) {
        nextLayers.push(replacement);
      }
    } else {
      nextLayers.push(state.valuationLayers[i]!);
    }
  }

  if (remainingToConsume.gt(0) || valuationCurrency === undefined || valuationScale === undefined) {
    throw new InsufficientStockError(
      `Insufficient FIFO valuation layers for "${move.productId}" (short by ${formatDecimalString(remainingToConsume)})`,
    );
  }
  if (totalValuationMinor <= 0n) {
    throw new StockMoveError("Outbound FIFO valuation amount must be strictly positive");
  }

  const valuationAmount = createMoney(
    totalValuationMinor,
    valuationCurrency,
    valuationScale,
  );
  const zero = createMoney(0n, valuationCurrency, valuationScale);
  const debitAccountId =
    destLoc.type === "inventory_loss"
      ? options.accounts.inventoryLossAccountId
      : options.accounts.cogsAccountId;

  const entry = validateAndPostEntry({
    id: options.entryId.trim(),
    tenantId: move.tenantId,
    companyId: move.companyId,
    currency: valuationCurrency,
    lines: [
      {
        accountId: debitAccountId,
        debit: valuationAmount,
        credit: zero,
        memo:
          destLoc.type === "inventory_loss"
            ? `Inventory Loss ${frozenMove.id}`
            : `FIFO COGS ${frozenMove.id}`,
      },
      {
        accountId: options.accounts.inventoryAssetAccountId,
        debit: zero,
        credit: valuationAmount,
        memo: `Inventory Issue ${frozenMove.id}`,
      },
    ],
  });

  const nextState: InventoryState = Object.freeze({
    ...state,
    moves: Object.freeze([...state.moves, frozenMove]),
    valuationLayers: Object.freeze(nextLayers),
  });

  return Object.freeze({
    state: nextState,
    move: frozenMove,
    valuationAmount,
    entry,
  });
}

/* -------------------------------------------------------------------------- */
/* AI Co-Pilot / Shadow Cycle-Count Staging (SAVEPOINT Contract)              */
/* -------------------------------------------------------------------------- */

export function stageInventoryAdjustmentProposal(
  currentState: InventoryAdjustmentProposalState,
  countedQty: DecimalString,
  reason: string,
  mode: ExecutionMode,
  actorId: string,
): SandboxResult<InventoryAdjustmentProposalState> {
  if (
    currentState.productId.trim().length === 0 ||
    currentState.locationId.trim().length === 0 ||
    actorId.trim().length === 0 ||
    reason.trim().length === 0
  ) {
    throw new StockMoveError(
      "productId, locationId, actorId, and reason must be non-empty",
    );
  }
  const normalizedOnHand = formatDecimalString(
    parseNonNegativeQuantity(currentState.currentOnHand, "currentOnHand", StockMoveError),
  );
  const normalizedCounted = formatDecimalString(
    parseNonNegativeQuantity(countedQty, "countedQty", StockMoveError),
  );

  const before: InventoryAdjustmentProposalState = {
    productId: currentState.productId,
    locationId: currentState.locationId,
    currentOnHand: normalizedOnHand,
    countedQty: normalizedOnHand,
    reason: "",
  };

  return runInSavepointSandbox(before, mode, actorId, (draft) => ({
    ...draft,
    countedQty: normalizedCounted,
    reason: reason.trim(),
  }));
}

/* -------------------------------------------------------------------------- */
/* Declarative Zenblock Definition                                            */
/* -------------------------------------------------------------------------- */

export const INVENTORY_ZENBLOCK: ZenblockDefinition = {
  name: "inventory",
  version: "1.0.0",
  schema: z.object({
    productId: z.string().min(1),
    sourceLocationId: z.string().min(1),
    destLocationId: z.string().min(1),
    quantity: z.string().regex(/^(?!0+(?:\.0+)?$)\d{1,14}(?:\.\d{1,6})?$/),
    moveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  permissions: ["read", "simulate", "propose", "audit"],
};
