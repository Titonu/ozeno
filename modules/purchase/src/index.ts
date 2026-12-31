/**
 * @ozeno/purchase — P1 Zero-State Wedge: Purchase & 3-Way Match (AGPLv3)
 *
 * Contract source of truth: specs/purchase.spec.md
 * Invariants: Unified @ozeno/kernel Party (`vendorPartyId`), exact DecimalString quantities
 * (NUMERIC(20, 6)) & high-precision decimal.js pricing, @ozeno/inventory FIFO Goods Receipt bridge
 * with over-receipt guard, deterministic 3-Way Match (PO <-> Receipt <-> Vendor Bill) using exact
 * BigInt cross-multiplication, @ozeno/accounting draft vendor_bill bridge clearing Stock Interim.
 */

import {
  addMoney,
  createMoney,
  CurrencyMismatchError,
  InvalidMoneyError,
  runInSavepointSandbox,
  toDecimalString,
  type CurrencyCode,
  type DecimalString,
  type ExecutionMode,
  type JournalEntry,
  type Money,
  type SandboxResult,
  type ZenblockDefinition,
} from "@ozeno/kernel";
import type { FiscalPeriod, Invoice, InvoiceLine } from "@ozeno/accounting";
import {
  postStockMoveWithValuation,
  type InventoryState,
  type InventoryValuationAccounts,
  type StockMove,
} from "@ozeno/inventory";
import { Decimal } from "decimal.js";
import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Error Classes                                                              */
/* -------------------------------------------------------------------------- */

export class PurchaseOrderError extends Error {
  constructor(message = "Invalid purchase order or line item") {
    super(message);
    this.name = "PurchaseOrderError";
  }
}

export class InvalidPurchaseOrderStateError extends Error {
  constructor(message = "Invalid purchase order state transition") {
    super(message);
    this.name = "InvalidPurchaseOrderStateError";
  }
}

export class OverReceiptError extends Error {
  constructor(message = "Received quantity exceeds ordered quantity") {
    super(message);
    this.name = "OverReceiptError";
  }
}

export class ThreeWayMatchError extends Error {
  constructor(message = "Vendor bill failed 3-way match against PO and Goods Receipt") {
    super(message);
    this.name = "ThreeWayMatchError";
  }
}

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type PurchaseOrderStatus =
  | "rfq"
  | "sent"
  | "confirmed"
  | "partially_received"
  | "received"
  | "billed"
  | "cancelled";

export interface PurchaseOrderLine {
  readonly lineId: string;
  readonly productId: string;
  readonly description: string;
  readonly orderedQty: DecimalString;
  readonly receivedQty: DecimalString;
  readonly billedQty: DecimalString;
  readonly unitPrice: Money;
  /** Integer basis points (0..10_000). Example: 1100 = 11.00%. */
  readonly taxRateBps: number;
  readonly expenseOrInterimAccountId: string;
}

export interface PurchaseOrder {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  /** References `@ozeno/kernel` `Party.id`. */
  readonly vendorPartyId: string;
  readonly currency: CurrencyCode;
  readonly scale: number;
  readonly orderDate: string;
  readonly expectedDate?: string;
  readonly lines: readonly PurchaseOrderLine[];
  readonly status: PurchaseOrderStatus;
}

export interface PurchaseOrderTotals {
  readonly subtotal: Money;
  readonly taxTotal: Money;
  readonly grandTotal: Money;
  readonly lineSubtotals: readonly Money[];
  readonly lineTaxes: readonly Money[];
}

export interface ReceiveLineInput {
  readonly lineId: string;
  readonly quantity: DecimalString;
  readonly receiveDate: string;
  readonly moveId: string;
  readonly vendorLocationId: string;
  readonly destLocationId: string;
  readonly accounts: InventoryValuationAccounts;
  readonly periods: readonly FiscalPeriod[];
  readonly entryId: string;
  readonly layerId: string;
  readonly lotNumber?: string;
}

export interface ReceiveLineResult {
  readonly order: PurchaseOrder;
  readonly inventoryState: InventoryState;
  readonly move: StockMove;
  readonly entry: JournalEntry;
}

export interface VendorBillMatchLine {
  readonly lineId: string;
  readonly billedQty: DecimalString;
  readonly billedUnitPrice: Money;
}

export interface ThreeWayMatchTolerance {
  /** Maximum allowed unit price deviation in basis points (0..10_000). */
  readonly maxPriceVarianceBps: number;
  readonly allowOverReceiptBilling?: boolean;
}

export type LineMatchStatus = "matched" | "qty_mismatch" | "price_variance_exceeded";

export interface LineMatchResult {
  readonly lineId: string;
  readonly status: LineMatchStatus;
  readonly priceVariancePerUnit: Money;
  readonly totalLineVariance: Money;
}

export interface ThreeWayMatchResult {
  readonly passed: boolean;
  readonly status: LineMatchStatus;
  readonly totalPriceVariance: Money;
  readonly lineResults: readonly LineMatchResult[];
}

export interface PurchaseOrderProposalState extends Record<string, unknown> {
  readonly poId: string;
  readonly status: PurchaseOrderStatus;
  readonly grandTotalMinor: string;
  readonly summary: string;
}

/* -------------------------------------------------------------------------- */
/* Internal Helpers                                                           */
/* -------------------------------------------------------------------------- */

const HighPrecisionDecimal = Decimal.clone({ precision: 40 });
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const BPS_DENOMINATOR = new HighPrecisionDecimal(10_000);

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

function parsePositiveQuantity(qty: string, label: string): Decimal {
  let valid: DecimalString;
  try {
    valid = toDecimalString(qty);
  } catch (err) {
    if (err instanceof InvalidMoneyError) {
      throw new PurchaseOrderError(`Invalid ${label} "${qty}": ${err.message}`);
    }
    throw err;
  }
  const dec = new HighPrecisionDecimal(valid);
  if (dec.lte(0)) {
    throw new PurchaseOrderError(`${label} must be strictly positive, got "${qty}"`);
  }
  return dec;
}

function parseNonNegativeQuantity(qty: string, label: string): Decimal {
  let valid: DecimalString;
  try {
    valid = toDecimalString(qty);
  } catch (err) {
    if (err instanceof InvalidMoneyError) {
      throw new PurchaseOrderError(`Invalid ${label} "${qty}": ${err.message}`);
    }
    throw err;
  }
  const dec = new HighPrecisionDecimal(valid);
  if (dec.lt(0)) {
    throw new PurchaseOrderError(`${label} must be non-negative, got "${qty}"`);
  }
  return dec;
}

function assertValidBps(bps: number, label: string): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new PurchaseOrderError(`${label} must be an integer between 0 and 10000, got ${bps}`);
  }
}

function assertValidScale(scale: number): void {
  if (!Number.isInteger(scale) || scale < 0 || scale > 6) {
    throw new PurchaseOrderError(`Scale must be an integer between 0 and 6, got ${scale}`);
  }
}

function validatePoMetadata(order: PurchaseOrder): void {
  if (
    order.id.trim().length === 0 ||
    order.tenantId.trim().length === 0 ||
    order.companyId.trim().length === 0 ||
    order.vendorPartyId.trim().length === 0
  ) {
    throw new PurchaseOrderError(
      "PurchaseOrder id, tenantId, companyId, and vendorPartyId must be non-empty",
    );
  }
  assertValidScale(order.scale);
  if (!isValidIsoDate(order.orderDate)) {
    throw new PurchaseOrderError(`Invalid ISO orderDate "${order.orderDate}"`);
  }
  if (order.expectedDate !== undefined) {
    if (!isValidIsoDate(order.expectedDate)) {
      throw new PurchaseOrderError(`Invalid ISO expectedDate "${order.expectedDate}"`);
    }
    if (order.expectedDate < order.orderDate) {
      throw new PurchaseOrderError(
        `expectedDate (${order.expectedDate}) cannot precede orderDate (${order.orderDate})`,
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Pricing & RFQ -> PO Lifecycle                                              */
/* -------------------------------------------------------------------------- */

export function computePurchaseOrderTotals(
  lines: readonly PurchaseOrderLine[],
  currency: CurrencyCode,
  scale: number,
): PurchaseOrderTotals {
  assertValidScale(scale);
  if (lines.length === 0) {
    throw new PurchaseOrderError("Purchase order must contain at least one line");
  }

  const seenLineIds = new Set<string>();
  let subtotalMinor = 0n;
  let taxMinor = 0n;
  const lineSubtotals: Money[] = [];
  const lineTaxes: Money[] = [];

  for (const line of lines) {
    if (
      line.lineId.trim().length === 0 ||
      line.productId.trim().length === 0 ||
      line.description.trim().length === 0 ||
      line.expenseOrInterimAccountId.trim().length === 0
    ) {
      throw new PurchaseOrderError(
        "PurchaseOrderLine lineId, productId, description, and expenseOrInterimAccountId must be non-empty",
      );
    }
    if (seenLineIds.has(line.lineId)) {
      throw new PurchaseOrderError(`Duplicate PO lineId "${line.lineId}"`);
    }
    seenLineIds.add(line.lineId);

    if (line.unitPrice.currency !== currency || line.unitPrice.scale !== scale) {
      throw new CurrencyMismatchError(
        `Line unitPrice (${line.unitPrice.currency}, scale ${line.unitPrice.scale}) does not match PO (${currency}, scale ${scale})`,
      );
    }
    if (line.unitPrice.minorUnits < 0n) {
      throw new PurchaseOrderError("PO line unitPrice must be non-negative");
    }

    const orderedDec = parsePositiveQuantity(line.orderedQty, "orderedQty");
    const receivedDec = parseNonNegativeQuantity(line.receivedQty, "receivedQty");
    const billedDec = parseNonNegativeQuantity(line.billedQty, "billedQty");
    if (receivedDec.gt(orderedDec)) {
      throw new PurchaseOrderError(
        `PO line "${line.lineId}" receivedQty (${line.receivedQty}) exceeds orderedQty (${line.orderedQty})`,
      );
    }
    if (billedDec.gt(orderedDec)) {
      throw new PurchaseOrderError(
        `PO line "${line.lineId}" billedQty (${line.billedQty}) exceeds orderedQty (${line.orderedQty})`,
      );
    }

    assertValidBps(line.taxRateBps, "taxRateBps");

    const lineSubMinor = roundHalfUpToBigInt(
      orderedDec.mul(new HighPrecisionDecimal(line.unitPrice.minorUnits.toString())),
    );
    const lineTaxMinor = roundHalfUpToBigInt(
      new HighPrecisionDecimal(lineSubMinor.toString())
        .mul(new HighPrecisionDecimal(line.taxRateBps))
        .div(BPS_DENOMINATOR),
    );

    subtotalMinor += lineSubMinor;
    taxMinor += lineTaxMinor;
    lineSubtotals.push(createMoney(lineSubMinor, currency, scale));
    lineTaxes.push(createMoney(lineTaxMinor, currency, scale));
  }

  const subtotal = createMoney(subtotalMinor, currency, scale);
  const taxTotal = createMoney(taxMinor, currency, scale);
  const grandTotal = addMoney(subtotal, taxTotal);

  return Object.freeze({
    subtotal,
    taxTotal,
    grandTotal,
    lineSubtotals: Object.freeze(lineSubtotals),
    lineTaxes: Object.freeze(lineTaxes),
  });
}

function assertZeroProgressLines(order: PurchaseOrder): void {
  for (const line of order.lines) {
    if (!parseNonNegativeQuantity(line.receivedQty, "receivedQty").eq(0)) {
      throw new PurchaseOrderError(
        `PO line "${line.lineId}" must have receivedQty = 0 before confirmation (got "${line.receivedQty}")`,
      );
    }
    if (!parseNonNegativeQuantity(line.billedQty, "billedQty").eq(0)) {
      throw new PurchaseOrderError(
        `PO line "${line.lineId}" must have billedQty = 0 before confirmation (got "${line.billedQty}")`,
      );
    }
  }
}

export function sendRfq(order: PurchaseOrder): PurchaseOrder {
  validatePoMetadata(order);
  if (order.status !== "rfq") {
    throw new InvalidPurchaseOrderStateError(
      `Only rfq orders can be sent (current status: "${order.status}")`,
    );
  }
  const totals = computePurchaseOrderTotals(order.lines, order.currency, order.scale);
  assertZeroProgressLines(order);
  if (totals.grandTotal.minorUnits <= 0n) {
    throw new PurchaseOrderError(`Purchase order "${order.id}" grand total must be strictly positive`);
  }
  return Object.freeze({
    ...order,
    status: "sent",
  });
}

export function confirmPurchaseOrder(
  order: PurchaseOrder,
  confirmedDate: string,
): PurchaseOrder {
  validatePoMetadata(order);
  if (order.status !== "rfq" && order.status !== "sent") {
    throw new InvalidPurchaseOrderStateError(
      `Only rfq or sent orders can be confirmed (current status: "${order.status}")`,
    );
  }
  if (!isValidIsoDate(confirmedDate)) {
    throw new PurchaseOrderError(`Invalid ISO confirmedDate "${confirmedDate}"`);
  }
  if (confirmedDate < order.orderDate) {
    throw new PurchaseOrderError(
      `confirmedDate (${confirmedDate}) cannot precede orderDate (${order.orderDate})`,
    );
  }
  const totals = computePurchaseOrderTotals(order.lines, order.currency, order.scale);
  assertZeroProgressLines(order);
  if (totals.grandTotal.minorUnits <= 0n) {
    throw new PurchaseOrderError(`Purchase order "${order.id}" grand total must be strictly positive`);
  }
  return Object.freeze({
    ...order,
    status: "confirmed",
  });
}

export function cancelPurchaseOrder(order: PurchaseOrder): PurchaseOrder {
  validatePoMetadata(order);
  if (order.status !== "rfq" && order.status !== "sent") {
    throw new InvalidPurchaseOrderStateError(
      `Only rfq or sent orders can be cancelled (current status: "${order.status}")`,
    );
  }
  return Object.freeze({
    ...order,
    status: "cancelled",
  });
}

/* -------------------------------------------------------------------------- */
/* Goods Receipt Bridge (@ozeno/inventory)                                    */
/* -------------------------------------------------------------------------- */

export function receivePurchaseOrderLine(
  order: PurchaseOrder,
  inventoryState: InventoryState,
  input: ReceiveLineInput,
): ReceiveLineResult {
  validatePoMetadata(order);
  if (order.status !== "confirmed" && order.status !== "partially_received") {
    throw new InvalidPurchaseOrderStateError(
      `Cannot receive goods on PO "${order.id}" in status "${order.status}"`,
    );
  }
  if (!isValidIsoDate(input.receiveDate)) {
    throw new PurchaseOrderError(`Invalid ISO receiveDate "${input.receiveDate}"`);
  }
  if (input.receiveDate < order.orderDate) {
    throw new PurchaseOrderError(
      `receiveDate (${input.receiveDate}) cannot precede orderDate (${order.orderDate})`,
    );
  }

  computePurchaseOrderTotals(order.lines, order.currency, order.scale);

  const lineIdx = order.lines.findIndex((l) => l.lineId === input.lineId);
  if (lineIdx === -1) {
    throw new PurchaseOrderError(`PO line "${input.lineId}" not found on PO "${order.id}"`);
  }
  const line = order.lines[lineIdx]!;

  const receiveQty = parsePositiveQuantity(input.quantity, "receive quantity");
  const orderedDec = parsePositiveQuantity(line.orderedQty, "orderedQty");
  const receivedDec = parseNonNegativeQuantity(line.receivedQty, "receivedQty");
  const nextReceivedDec = receivedDec.plus(receiveQty);

  if (nextReceivedDec.gt(orderedDec)) {
    throw new OverReceiptError(
      `Receiving ${input.quantity} on PO line "${line.lineId}" exceeds remaining ordered quantity (${formatDecimalString(orderedDec.minus(receivedDec))})`,
    );
  }

  const vendorLoc = inventoryState.locations.find(
    (l) =>
      l.tenantId === order.tenantId &&
      l.companyId === order.companyId &&
      l.id === input.vendorLocationId,
  );
  if (!vendorLoc || vendorLoc.type !== "vendor") {
    throw new PurchaseOrderError(
      `Goods receipt source location "${input.vendorLocationId}" must exist and have type "vendor"`,
    );
  }
  const destLoc = inventoryState.locations.find(
    (l) =>
      l.tenantId === order.tenantId &&
      l.companyId === order.companyId &&
      l.id === input.destLocationId,
  );
  if (!destLoc || destLoc.type !== "internal") {
    throw new PurchaseOrderError(
      `Goods receipt destination location "${input.destLocationId}" must exist and have type "internal"`,
    );
  }

  const invRes = postStockMoveWithValuation(
    inventoryState,
    {
      id: input.moveId,
      tenantId: order.tenantId,
      companyId: order.companyId,
      productId: line.productId,
      sourceLocationId: input.vendorLocationId,
      destLocationId: input.destLocationId,
      quantity: formatDecimalString(receiveQty),
      moveDate: input.receiveDate,
      reference: order.id,
      ...(input.lotNumber !== undefined ? { lotNumber: input.lotNumber } : {}),
    },
    {
      unitCost: line.unitPrice,
      accounts: input.accounts,
      periods: input.periods,
      entryId: input.entryId,
      layerId: input.layerId,
    },
  );

  if (!invRes.entry) {
    throw new PurchaseOrderError(
      `Goods receipt for PO "${order.id}" did not produce a valued GL journal entry`,
    );
  }

  const updatedLines = order.lines.map((l, idx) =>
    idx === lineIdx
      ? Object.freeze({ ...l, receivedQty: formatDecimalString(nextReceivedDec) })
      : l,
  );

  const allReceived = updatedLines.every((l) =>
    parseNonNegativeQuantity(l.receivedQty, "receivedQty").eq(
      parsePositiveQuantity(l.orderedQty, "orderedQty"),
    ),
  );
  const allBilled = updatedLines.every((l) =>
    parseNonNegativeQuantity(l.billedQty, "billedQty").eq(
      parsePositiveQuantity(l.orderedQty, "orderedQty"),
    ),
  );

  const updatedOrder: PurchaseOrder = Object.freeze({
    ...order,
    lines: Object.freeze(updatedLines),
    status: allReceived ? (allBilled ? "billed" : "received") : "partially_received",
  });

  return Object.freeze({
    order: updatedOrder,
    inventoryState: invRes.state,
    move: invRes.move,
    entry: invRes.entry,
  });
}

/* -------------------------------------------------------------------------- */
/* Deterministic 3-Way Match Engine (PO <-> Receipt <-> Vendor Bill)          */
/* -------------------------------------------------------------------------- */

export function evaluateThreeWayMatch(
  order: PurchaseOrder,
  billLines: readonly VendorBillMatchLine[],
  tolerance: ThreeWayMatchTolerance,
): ThreeWayMatchResult {
  validatePoMetadata(order);
  if (order.status === "cancelled") {
    throw new InvalidPurchaseOrderStateError(
      `Cannot evaluate 3-way match on cancelled PO "${order.id}"`,
    );
  }
  computePurchaseOrderTotals(order.lines, order.currency, order.scale);
  assertValidBps(tolerance.maxPriceVarianceBps, "maxPriceVarianceBps");

  if (billLines.length === 0) {
    throw new PurchaseOrderError("Vendor bill must contain at least one line to match");
  }

  const poLinesById = new Map<string, PurchaseOrderLine>();
  for (const l of order.lines) {
    poLinesById.set(l.lineId, l);
  }

  const seenBillLineIds = new Set<string>();
  const lineResults: LineMatchResult[] = [];
  let totalPriceVarianceMinor = 0n;
  let hasQtyMismatch = false;
  let hasPriceMismatch = false;

  for (const billLine of billLines) {
    if (seenBillLineIds.has(billLine.lineId)) {
      throw new PurchaseOrderError(`Duplicate vendor bill lineId "${billLine.lineId}"`);
    }
    seenBillLineIds.add(billLine.lineId);

    const poLine = poLinesById.get(billLine.lineId);
    if (!poLine) {
      throw new PurchaseOrderError(
        `Vendor bill lineId "${billLine.lineId}" does not exist on PO "${order.id}"`,
      );
    }

    if (
      billLine.billedUnitPrice.currency !== order.currency ||
      billLine.billedUnitPrice.scale !== order.scale
    ) {
      throw new CurrencyMismatchError(
        `Billed unitPrice (${billLine.billedUnitPrice.currency}, scale ${billLine.billedUnitPrice.scale}) does not match PO (${order.currency}, scale ${order.scale})`,
      );
    }
    if (billLine.billedUnitPrice.minorUnits < 0n) {
      throw new PurchaseOrderError("Billed unitPrice must be non-negative");
    }

    const billedQtyDec = parsePositiveQuantity(billLine.billedQty, "billedQty");
    const orderedDec = parsePositiveQuantity(poLine.orderedQty, "orderedQty");
    const receivedDec = parseNonNegativeQuantity(poLine.receivedQty, "receivedQty");
    const alreadyBilledDec = parseNonNegativeQuantity(poLine.billedQty, "billedQty");

    const nextBilledDec = alreadyBilledDec.plus(billedQtyDec);
    const maxAllowedDec =
      tolerance.allowOverReceiptBilling === true ? orderedDec : receivedDec;

    const qtyOk = nextBilledDec.lte(maxAllowedDec) && nextBilledDec.lte(orderedDec);

    const unitVarianceMinor =
      billLine.billedUnitPrice.minorUnits - poLine.unitPrice.minorUnits;
    const absUnitVar =
      unitVarianceMinor >= 0n ? unitVarianceMinor : -unitVarianceMinor;
    const priceOk =
      absUnitVar * 10_000n <=
      poLine.unitPrice.minorUnits * BigInt(tolerance.maxPriceVarianceBps);

    const totalLineVarMinor = roundHalfUpToBigInt(
      billedQtyDec.mul(new HighPrecisionDecimal(unitVarianceMinor.toString())),
    );
    totalPriceVarianceMinor += totalLineVarMinor;

    let status: LineMatchStatus = "matched";
    if (!qtyOk) {
      status = "qty_mismatch";
      hasQtyMismatch = true;
    } else if (!priceOk) {
      status = "price_variance_exceeded";
      hasPriceMismatch = true;
    }

    lineResults.push(
      Object.freeze({
        lineId: billLine.lineId,
        status,
        priceVariancePerUnit: createMoney(unitVarianceMinor, order.currency, order.scale),
        totalLineVariance: createMoney(totalLineVarMinor, order.currency, order.scale),
      }),
    );
  }

  const overallStatus: LineMatchStatus = hasQtyMismatch
    ? "qty_mismatch"
    : hasPriceMismatch
      ? "price_variance_exceeded"
      : "matched";

  return Object.freeze({
    passed: overallStatus === "matched",
    status: overallStatus,
    totalPriceVariance: createMoney(totalPriceVarianceMinor, order.currency, order.scale),
    lineResults: Object.freeze(lineResults),
  });
}

/* -------------------------------------------------------------------------- */
/* 3-Way Matched Vendor Bill Bridge (@ozeno/accounting)                       */
/* -------------------------------------------------------------------------- */

export function createMatchedVendorBill(
  order: PurchaseOrder,
  billId: string,
  issueDate: string,
  billLines: readonly VendorBillMatchLine[],
  tolerance: ThreeWayMatchTolerance,
  dueDate?: string,
): {
  readonly order: PurchaseOrder;
  readonly draftBill: Invoice;
  readonly match: ThreeWayMatchResult;
} {
  validatePoMetadata(order);
  if (order.status !== "partially_received" && order.status !== "received") {
    throw new InvalidPurchaseOrderStateError(
      `Cannot create matched vendor bill on PO "${order.id}" in status "${order.status}"`,
    );
  }
  const trimmedBillId = billId.trim();
  if (trimmedBillId.length === 0) {
    throw new PurchaseOrderError("billId must be non-empty");
  }
  if (!isValidIsoDate(issueDate)) {
    throw new PurchaseOrderError(`Invalid ISO issueDate "${issueDate}"`);
  }
  if (issueDate < order.orderDate) {
    throw new PurchaseOrderError(
      `Vendor bill issueDate (${issueDate}) cannot precede orderDate (${order.orderDate})`,
    );
  }
  if (dueDate !== undefined) {
    if (!isValidIsoDate(dueDate)) {
      throw new PurchaseOrderError(`Invalid ISO dueDate "${dueDate}"`);
    }
    if (dueDate < issueDate) {
      throw new PurchaseOrderError(
        `Vendor bill dueDate (${dueDate}) cannot precede issueDate (${issueDate})`,
      );
    }
  }

  const match = evaluateThreeWayMatch(order, billLines, tolerance);
  if (!match.passed) {
    throw new ThreeWayMatchError(
      `Vendor bill "${trimmedBillId}" failed 3-way match on PO "${order.id}" (${match.status})`,
    );
  }

  const billedByLineId = new Map<string, { qty: Decimal; unitPrice: Money }>();
  for (const bl of billLines) {
    billedByLineId.set(bl.lineId, {
      qty: parsePositiveQuantity(bl.billedQty, "billedQty"),
      unitPrice: bl.billedUnitPrice,
    });
  }

  const invoiceLines: InvoiceLine[] = [];
  let billGrandTotalMinor = 0n;

  const updatedPoLines = order.lines.map((poLine) => {
    const billed = billedByLineId.get(poLine.lineId);
    if (!billed) {
      return poLine;
    }

    const lineSubMinor = roundHalfUpToBigInt(
      billed.qty.mul(new HighPrecisionDecimal(billed.unitPrice.minorUnits.toString())),
    );
    const lineTaxMinor = roundHalfUpToBigInt(
      new HighPrecisionDecimal(lineSubMinor.toString())
        .mul(new HighPrecisionDecimal(poLine.taxRateBps))
        .div(BPS_DENOMINATOR),
    );
    billGrandTotalMinor += lineSubMinor + lineTaxMinor;

    invoiceLines.push(
      Object.freeze({
        description: poLine.description,
        quantity: formatDecimalString(billed.qty),
        unitPrice: billed.unitPrice,
        taxRateBps: poLine.taxRateBps,
        revenueOrExpenseAccountId: poLine.expenseOrInterimAccountId,
      }),
    );

    const nextBilled = parseNonNegativeQuantity(poLine.billedQty, "billedQty").plus(
      billed.qty,
    );
    return Object.freeze({
      ...poLine,
      billedQty: formatDecimalString(nextBilled),
    });
  });

  if (billGrandTotalMinor <= 0n) {
    throw new PurchaseOrderError(
      `Matched vendor bill "${trimmedBillId}" grand total must be strictly positive`,
    );
  }

  const allReceived = updatedPoLines.every((l) =>
    parseNonNegativeQuantity(l.receivedQty, "receivedQty").eq(
      parsePositiveQuantity(l.orderedQty, "orderedQty"),
    ),
  );
  const allBilled = updatedPoLines.every((l) =>
    parseNonNegativeQuantity(l.billedQty, "billedQty").eq(
      parsePositiveQuantity(l.orderedQty, "orderedQty"),
    ),
  );

  const updatedOrder: PurchaseOrder = Object.freeze({
    ...order,
    lines: Object.freeze(updatedPoLines),
    status: allReceived && allBilled ? "billed" : order.status,
  });

  const draftBill: Invoice = Object.freeze({
    id: trimmedBillId,
    tenantId: order.tenantId,
    companyId: order.companyId,
    direction: "vendor_bill",
    partyId: order.vendorPartyId,
    currency: order.currency,
    scale: order.scale,
    issueDate,
    ...(dueDate !== undefined ? { dueDate } : {}),
    lines: Object.freeze(invoiceLines),
    status: "draft",
    amountPaid: createMoney(0n, order.currency, order.scale),
  });

  return Object.freeze({
    order: updatedOrder,
    draftBill,
    match,
  });
}

/* -------------------------------------------------------------------------- */
/* AI Co-Pilot / Shadow PO Staging (SAVEPOINT Contract)                       */
/* -------------------------------------------------------------------------- */

export function stagePurchaseOrderProposal(
  order: PurchaseOrder,
  mode: ExecutionMode,
  actorId: string,
  summary: string,
): SandboxResult<PurchaseOrderProposalState> {
  validatePoMetadata(order);
  if (order.status !== "rfq" && order.status !== "sent") {
    throw new InvalidPurchaseOrderStateError(
      `Only rfq or sent orders can be staged (current status: "${order.status}")`,
    );
  }
  if (actorId.trim().length === 0 || summary.trim().length === 0) {
    throw new PurchaseOrderError("actorId and summary must be non-empty");
  }

  const totals = computePurchaseOrderTotals(order.lines, order.currency, order.scale);
  if (totals.grandTotal.minorUnits <= 0n) {
    throw new PurchaseOrderError(`Purchase order "${order.id}" grand total must be strictly positive`);
  }

  const currentState: PurchaseOrderProposalState = {
    poId: order.id,
    status: order.status,
    grandTotalMinor: totals.grandTotal.minorUnits.toString(),
    summary: "",
  };

  return runInSavepointSandbox(currentState, mode, actorId, (draft) => ({
    ...draft,
    status: order.status === "rfq" ? "sent" : "confirmed",
    summary: summary.trim(),
  }));
}

/* -------------------------------------------------------------------------- */
/* Declarative Zenblock Definition                                            */
/* -------------------------------------------------------------------------- */

export const PURCHASE_ZENBLOCK: ZenblockDefinition = {
  name: "purchase",
  version: "1.0.0",
  schema: z.object({
    poId: z.string().min(1),
    vendorPartyId: z.string().min(1),
    currency: z.string().regex(/^[A-Z]{3}$/),
    orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    grandTotalMinor: z.string().regex(/^(?!0+$)\d+$/),
  }),
  permissions: ["read", "simulate", "propose", "audit"],
};
