/**
 * @ozeno/crm — P1 Zero-State Wedge: CRM & Sales (AGPLv3)
 *
 * Contract source of truth: specs/crm.spec.md
 * Invariants: Unified @ozeno/kernel Party composition (`partyId`), dynamic pipeline stage definitions
 * with transition event hooks & predictive-ready integer bps probabilities, zero-float Sales Order pricing,
 * zero-drift Order-to-Invoice bridge into @ozeno/accounting, SAVEPOINT proposal staging.
 */

import {
  addMoney,
  createMoney,
  CurrencyMismatchError,
  subtractMoney,
  type CurrencyCode,
  type DecimalString,
  type Money,
  type ZenblockDefinition,
} from "@ozeno/kernel";
import type { Invoice, InvoiceLine } from "@ozeno/accounting";
import { lineAmounts } from "@ozeno/accounting/line-amounts";
import { postStockMoveWithValuation, type InventoryState, type PostStockMoveOptions, type PostStockMoveResult } from "@ozeno/inventory";
import { Decimal } from "decimal.js";
import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Error Classes                                                              */
/* -------------------------------------------------------------------------- */

export class OpportunityError extends Error {
  constructor(message = "Invalid opportunity or stage transition") {
    super(message);
    this.name = "OpportunityError";
  }
}

export class SalesOrderError extends Error {
  constructor(message = "Invalid sales order or line item") {
    super(message);
    this.name = "SalesOrderError";
  }
}

export class InvalidSalesOrderStateError extends Error {
  constructor(message = "Invalid sales order state transition") {
    super(message);
    this.name = "InvalidSalesOrderStateError";
  }
}

export class OverDeliveryError extends Error {
  constructor(message = "More than the order asks for") {
    super(message);
    this.name = "OverDeliveryError";
  }
}

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type PipelineStageCategory = "open" | "won" | "lost";

export type ProbabilitySource = "stage_default" | "manual" | "ai_predicted";

export interface PipelineStageDefinition {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly name: string;
  readonly sequence: number;
  readonly category: PipelineStageCategory;
  /** Integer basis points (0..10_000). Must be 10_000 for "won" and 0 for "lost". */
  readonly defaultProbabilityBps: number;
}

export interface Opportunity {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  /** References `@ozeno/kernel` `Party.id`. */
  readonly partyId: string;
  readonly ownerId: string;
  readonly title: string;
  /** References `PipelineStageDefinition.id` within `(tenantId, companyId)`. */
  readonly stageId: string;
  readonly expectedRevenue: Money;
  /** Integer basis points (0..10_000). Example: 5000 = 50.00%. */
  readonly probabilityBps: number;
  readonly probabilitySource: ProbabilitySource;
  readonly expectedCloseDate?: string;
  readonly lostReason?: string;
}

export interface AdvanceStageOptions {
  readonly probabilityBps?: number;
  readonly probabilitySource?: ProbabilitySource;
  readonly lostReason?: string;
  readonly occurredAt?: string;
}

export interface StageTransitionEvent {
  readonly eventType: "crm.opportunity.stage_changed";
  readonly tenantId: string;
  readonly companyId: string;
  readonly opportunityId: string;
  readonly partyId: string;
  readonly fromStageId: string;
  readonly toStageId: string;
  readonly fromCategory: PipelineStageCategory;
  readonly toCategory: PipelineStageCategory;
  readonly occurredAt: string;
}

export interface WeightedPipelineSummary {
  readonly currency: CurrencyCode;
  readonly scale: number;
  readonly totalExpected: Money;
  readonly totalWeighted: Money;
  readonly openCount: number;
  readonly wonTotal: Money;
}

export type SalesOrderStatus =
  | "draft"
  | "sent"
  | "confirmed"
  | "invoiced"
  | "cancelled";

export interface SalesOrderLine {
  readonly description: string;
  readonly quantity: string;
  readonly unitPrice: Money;
  /** Integer basis points (0..10_000). Example: 1000 = 10.00% discount. */
  readonly discountBps: number;
  /** Integer basis points (0..10_000). Example: 1100 = 11.00% tax. */
  readonly taxRateBps: number;
  readonly revenueAccountId: string;
  /** What leaves the stock. A line without a product, such as a service, needs no delivery. */
  readonly productId?: string;
  /** How much of the product has left. Nothing when absent. */
  readonly deliveredQty?: string;
}

export interface SalesOrder {
  readonly id: string;
  /** What people call it. Assigned by the database. */
  readonly number?: string;
  readonly tenantId: string;
  readonly companyId: string;
  /** References `@ozeno/kernel` `Party.id`. */
  readonly partyId: string;
  readonly opportunityId?: string;
  readonly currency: CurrencyCode;
  readonly scale: number;
  readonly orderDate: string;
  readonly validUntil?: string;
  readonly lines: readonly SalesOrderLine[];
  readonly status: SalesOrderStatus;
  readonly invoiceId?: string;
}

export interface SalesOrderTotals {
  readonly grossSubtotal: Money;
  readonly discountTotal: Money;
  readonly netSubtotal: Money;
  readonly taxTotal: Money;
  readonly grandTotal: Money;
  readonly lineNetSubtotals: readonly Money[];
  readonly lineDiscounts: readonly Money[];
  readonly lineTaxes: readonly Money[];
}

/* -------------------------------------------------------------------------- */
/* Internal Helpers                                                           */
/* -------------------------------------------------------------------------- */

const HighPrecisionDecimal = Decimal.clone({ precision: 40 });
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_QTY_REGEX = /^\d{1,14}(?:\.\d{1,6})?$/;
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

function assertValidBps(bps: number, label: string, ErrorClass: new (msg: string) => Error): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new ErrorClass(`${label} must be an integer between 0 and 10000, got ${bps}`);
  }
}

function assertValidScale(scale: number, ErrorClass: new (msg: string) => Error): void {
  if (!Number.isInteger(scale) || scale < 0 || scale > 6) {
    throw new ErrorClass(`Scale must be an integer between 0 and 6, got ${scale}`);
  }
}

function findStage(
  stages: readonly PipelineStageDefinition[],
  tenantId: string,
  companyId: string,
  stageId: string,
): PipelineStageDefinition {
  const found = stages.find(
    (s) => s.tenantId === tenantId && s.companyId === companyId && s.id === stageId,
  );
  if (!found) {
    throw new OpportunityError(
      `Pipeline stage "${stageId}" not found for ${tenantId}/${companyId}`,
    );
  }
  return found;
}

function validateOrderMetadata(order: SalesOrder): void {
  if (
    order.id.trim().length === 0 ||
    order.tenantId.trim().length === 0 ||
    order.companyId.trim().length === 0 ||
    order.partyId.trim().length === 0
  ) {
    throw new SalesOrderError(
      "Sales order id, tenantId, companyId, and partyId must be non-empty",
    );
  }
  assertValidScale(order.scale, SalesOrderError);
  if (!isValidIsoDate(order.orderDate)) {
    throw new SalesOrderError(`Invalid ISO orderDate "${order.orderDate}"`);
  }
  if (order.validUntil !== undefined) {
    if (!isValidIsoDate(order.validUntil)) {
      throw new SalesOrderError(`Invalid ISO validUntil "${order.validUntil}"`);
    }
    if (order.validUntil < order.orderDate) {
      throw new SalesOrderError(
        `The quote cannot end on ${order.validUntil}, before the order date ${order.orderDate}`,
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Pipeline Stage & Opportunity Operations                                    */
/* -------------------------------------------------------------------------- */

export function createDefaultPipelineStages(
  tenantId: string,
  companyId: string,
): readonly PipelineStageDefinition[] {
  if (tenantId.trim().length === 0 || companyId.trim().length === 0) {
    throw new OpportunityError("tenantId and companyId must be non-empty");
  }

  return Object.freeze([
    Object.freeze({
      id: "lead",
      tenantId,
      companyId,
      name: "Lead",
      sequence: 10,
      category: "open" as const,
      defaultProbabilityBps: 1000,
    }),
    Object.freeze({
      id: "qualified",
      tenantId,
      companyId,
      name: "Qualified",
      sequence: 20,
      category: "open" as const,
      defaultProbabilityBps: 2500,
    }),
    Object.freeze({
      id: "proposal",
      tenantId,
      companyId,
      name: "Proposal",
      sequence: 30,
      category: "open" as const,
      defaultProbabilityBps: 5000,
    }),
    Object.freeze({
      id: "negotiation",
      tenantId,
      companyId,
      name: "Negotiation",
      sequence: 40,
      category: "open" as const,
      defaultProbabilityBps: 7500,
    }),
    Object.freeze({
      id: "won",
      tenantId,
      companyId,
      name: "Won",
      sequence: 50,
      category: "won" as const,
      defaultProbabilityBps: 10_000,
    }),
    Object.freeze({
      id: "lost",
      tenantId,
      companyId,
      name: "Lost",
      sequence: 60,
      category: "lost" as const,
      defaultProbabilityBps: 0,
    }),
  ]);
}

export function registerPipelineStage(
  stages: readonly PipelineStageDefinition[],
  stage: PipelineStageDefinition,
): readonly PipelineStageDefinition[] {
  if (
    stage.id.trim().length === 0 ||
    stage.tenantId.trim().length === 0 ||
    stage.companyId.trim().length === 0 ||
    stage.name.trim().length === 0
  ) {
    throw new OpportunityError(
      "Pipeline stage id, tenantId, companyId, and name must be non-empty",
    );
  }
  if (!Number.isInteger(stage.sequence) || stage.sequence < 0) {
    throw new OpportunityError(
      `Pipeline stage sequence must be a non-negative integer, got ${stage.sequence}`,
    );
  }
  assertValidBps(stage.defaultProbabilityBps, "defaultProbabilityBps", OpportunityError);

  if (stage.category === "won" && stage.defaultProbabilityBps !== 10_000) {
    throw new OpportunityError('Pipeline stage with category "won" must have defaultProbabilityBps = 10000');
  }
  if (stage.category === "lost" && stage.defaultProbabilityBps !== 0) {
    throw new OpportunityError('Pipeline stage with category "lost" must have defaultProbabilityBps = 0');
  }

  const duplicate = stages.some(
    (s) =>
      s.tenantId === stage.tenantId &&
      s.companyId === stage.companyId &&
      s.id === stage.id,
  );
  if (duplicate) {
    throw new OpportunityError(
      `Pipeline stage "${stage.id}" already exists for ${stage.tenantId}/${stage.companyId}`,
    );
  }

  const normalized: PipelineStageDefinition = Object.freeze({
    id: stage.id,
    tenantId: stage.tenantId,
    companyId: stage.companyId,
    name: stage.name.trim(),
    sequence: stage.sequence,
    category: stage.category,
    defaultProbabilityBps: stage.defaultProbabilityBps,
  });

  const sorted = [...stages, normalized].sort((a, b) => {
    if (a.sequence !== b.sequence) {
      return a.sequence - b.sequence;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return Object.freeze(sorted);
}

export function advanceOpportunityStage(
  opportunity: Opportunity,
  targetStageId: string,
  stages: readonly PipelineStageDefinition[],
  options?: AdvanceStageOptions,
): { readonly opportunity: Opportunity; readonly event: StageTransitionEvent } {
  if (
    opportunity.id.trim().length === 0 ||
    opportunity.tenantId.trim().length === 0 ||
    opportunity.companyId.trim().length === 0 ||
    opportunity.partyId.trim().length === 0 ||
    opportunity.ownerId.trim().length === 0 ||
    opportunity.title.trim().length === 0
  ) {
    throw new OpportunityError(
      "Opportunity id, tenantId, companyId, partyId, ownerId, and title must be non-empty",
    );
  }
  assertValidScale(opportunity.expectedRevenue.scale, OpportunityError);
  if (opportunity.expectedRevenue.minorUnits < 0n) {
    throw new OpportunityError("Opportunity expectedRevenue must be non-negative");
  }
  if (
    opportunity.expectedCloseDate !== undefined &&
    !isValidIsoDate(opportunity.expectedCloseDate)
  ) {
    throw new OpportunityError(
      `Invalid ISO expectedCloseDate "${opportunity.expectedCloseDate}"`,
    );
  }

  const currentStage = findStage(
    stages,
    opportunity.tenantId,
    opportunity.companyId,
    opportunity.stageId,
  );
  const targetStage = findStage(
    stages,
    opportunity.tenantId,
    opportunity.companyId,
    targetStageId,
  );

  if (currentStage.category === "won") {
    throw new OpportunityError(
      `Cannot transition won opportunity "${opportunity.id}" out of terminal stage "${currentStage.id}"`,
    );
  }
  if (currentStage.id === targetStage.id) {
    throw new OpportunityError(
      `Opportunity "${opportunity.id}" is already in stage "${targetStage.id}"`,
    );
  }

  let nextProbabilityBps: number;
  let nextProbabilitySource: ProbabilitySource;
  let nextLostReason: string | undefined;

  if (targetStage.category === "won") {
    nextProbabilityBps = 10_000;
    nextProbabilitySource = "stage_default";
  } else if (targetStage.category === "lost") {
    const reason = options?.lostReason?.trim();
    if (!reason || reason.length === 0) {
      throw new OpportunityError(
        `Moving opportunity "${opportunity.id}" to lost stage "${targetStage.id}" requires a non-empty lostReason`,
      );
    }
    nextProbabilityBps = 0;
    nextProbabilitySource = "stage_default";
    nextLostReason = reason;
  } else {
    if (options?.probabilityBps !== undefined) {
      assertValidBps(options.probabilityBps, "probabilityBps", OpportunityError);
      nextProbabilityBps = options.probabilityBps;
      nextProbabilitySource = options.probabilitySource ?? "manual";
    } else {
      nextProbabilityBps = targetStage.defaultProbabilityBps;
      nextProbabilitySource = "stage_default";
    }
  }

  const updatedOpportunity: Opportunity = Object.freeze({
    id: opportunity.id,
    tenantId: opportunity.tenantId,
    companyId: opportunity.companyId,
    partyId: opportunity.partyId,
    ownerId: opportunity.ownerId,
    title: opportunity.title,
    stageId: targetStage.id,
    expectedRevenue: opportunity.expectedRevenue,
    probabilityBps: nextProbabilityBps,
    probabilitySource: nextProbabilitySource,
    ...(opportunity.expectedCloseDate !== undefined
      ? { expectedCloseDate: opportunity.expectedCloseDate }
      : {}),
    ...(nextLostReason !== undefined ? { lostReason: nextLostReason } : {}),
  });

  let occurredAt: string;
  if (options?.occurredAt !== undefined) {
    const trimmed = options.occurredAt.trim();
    if (trimmed.length === 0 || Number.isNaN(Date.parse(trimmed))) {
      throw new OpportunityError(`Invalid ISO occurredAt "${options.occurredAt}"`);
    }
    occurredAt = trimmed;
  } else {
    occurredAt = new Date().toISOString();
  }

  const event: StageTransitionEvent = Object.freeze({
    eventType: "crm.opportunity.stage_changed",
    tenantId: opportunity.tenantId,
    companyId: opportunity.companyId,
    opportunityId: opportunity.id,
    partyId: opportunity.partyId,
    fromStageId: currentStage.id,
    toStageId: targetStage.id,
    fromCategory: currentStage.category,
    toCategory: targetStage.category,
    occurredAt,
  });

  return Object.freeze({ opportunity: updatedOpportunity, event });
}

export function computeWeightedPipeline(
  opportunities: readonly Opportunity[],
  stages: readonly PipelineStageDefinition[],
): WeightedPipelineSummary {
  const first = opportunities[0];
  if (!first) {
    throw new OpportunityError("Cannot compute weighted pipeline for empty opportunities list");
  }

  const currency = first.expectedRevenue.currency;
  const scale = first.expectedRevenue.scale;
  assertValidScale(scale, OpportunityError);

  let totalExpectedMinor = 0n;
  let totalWeightedMinor = 0n;
  let wonTotalMinor = 0n;
  let openCount = 0;

  for (const opp of opportunities) {
    if (opp.tenantId !== first.tenantId || opp.companyId !== first.companyId) {
      throw new OpportunityError(
        `Pipeline cannot mix tenants/companies (${first.tenantId}/${first.companyId} vs ${opp.tenantId}/${opp.companyId})`,
      );
    }
    if (opp.expectedRevenue.currency !== currency || opp.expectedRevenue.scale !== scale) {
      throw new CurrencyMismatchError(
        `Pipeline cannot mix currencies/scales (${currency}/${scale} vs ${opp.expectedRevenue.currency}/${opp.expectedRevenue.scale})`,
      );
    }
    if (opp.expectedRevenue.minorUnits < 0n) {
      throw new OpportunityError(
        `Opportunity "${opp.id}" expectedRevenue must be non-negative`,
      );
    }
    assertValidBps(opp.probabilityBps, "probabilityBps", OpportunityError);

    const stage = findStage(stages, opp.tenantId, opp.companyId, opp.stageId);
    if (stage.category === "open") {
      openCount += 1;
      totalExpectedMinor += opp.expectedRevenue.minorUnits;
      const weighted = new HighPrecisionDecimal(opp.expectedRevenue.minorUnits.toString())
        .mul(new HighPrecisionDecimal(opp.probabilityBps))
        .div(BPS_DENOMINATOR);
      totalWeightedMinor += roundHalfUpToBigInt(weighted);
    } else if (stage.category === "won") {
      wonTotalMinor += opp.expectedRevenue.minorUnits;
    }
  }

  return Object.freeze({
    currency,
    scale,
    totalExpected: createMoney(totalExpectedMinor, currency, scale),
    totalWeighted: createMoney(totalWeightedMinor, currency, scale),
    openCount,
    wonTotal: createMoney(wonTotalMinor, currency, scale),
  });
}

/* -------------------------------------------------------------------------- */
/* Sales Order Pricing & Lifecycle Operations                                 */
/* -------------------------------------------------------------------------- */

export function computeSalesOrderTotals(
  lines: readonly SalesOrderLine[],
  currency: CurrencyCode,
  scale: number,
): SalesOrderTotals {
  assertValidScale(scale, SalesOrderError);
  if (lines.length === 0) {
    throw new SalesOrderError("Sales order must contain at least one line");
  }

  let grossMinor = 0n;
  let discountMinor = 0n;
  let taxMinor = 0n;

  const lineNetSubtotals: Money[] = [];
  const lineDiscounts: Money[] = [];
  const lineTaxes: Money[] = [];

  for (const line of lines) {
    if (line.description.trim().length === 0 || line.revenueAccountId.trim().length === 0) {
      throw new SalesOrderError(
        "Sales order line description and revenueAccountId must be non-empty",
      );
    }
    if (line.unitPrice.currency !== currency || line.unitPrice.scale !== scale) {
      throw new CurrencyMismatchError(
        `Line unitPrice (${line.unitPrice.currency}, scale ${line.unitPrice.scale}) does not match order (${currency}, scale ${scale})`,
      );
    }
    if (line.unitPrice.minorUnits < 0n) {
      throw new SalesOrderError("Sales order line unitPrice must be non-negative");
    }
    if (!POSITIVE_QTY_REGEX.test(line.quantity)) {
      throw new SalesOrderError(`Invalid sales order line quantity "${line.quantity}"`);
    }
    const qtyDec = new HighPrecisionDecimal(line.quantity);
    if (qtyDec.lte(0)) {
      throw new SalesOrderError("Sales order line quantity must be strictly positive");
    }
    assertValidBps(line.discountBps, "discountBps", SalesOrderError);
    assertValidBps(line.taxRateBps, "taxRateBps", SalesOrderError);

    const amounts = lineAmounts({
      quantity: line.quantity,
      unitPriceMinor: line.unitPrice.minorUnits,
      discountBps: line.discountBps,
      taxRateBps: line.taxRateBps,
    });
    grossMinor += amounts.gross;
    discountMinor += amounts.discount;
    taxMinor += amounts.tax;

    lineDiscounts.push(createMoney(amounts.discount, currency, scale));
    lineNetSubtotals.push(createMoney(amounts.net, currency, scale));
    lineTaxes.push(createMoney(amounts.tax, currency, scale));
  }

  const grossSubtotal = createMoney(grossMinor, currency, scale);
  const discountTotal = createMoney(discountMinor, currency, scale);
  const netSubtotal = subtractMoney(grossSubtotal, discountTotal);
  const taxTotal = createMoney(taxMinor, currency, scale);
  const grandTotal = addMoney(netSubtotal, taxTotal);

  return Object.freeze({
    grossSubtotal,
    discountTotal,
    netSubtotal,
    taxTotal,
    grandTotal,
    lineNetSubtotals: Object.freeze(lineNetSubtotals),
    lineDiscounts: Object.freeze(lineDiscounts),
    lineTaxes: Object.freeze(lineTaxes),
  });
}

function requirePositiveTotal(order: SalesOrder): SalesOrderTotals {
  const totals = computeSalesOrderTotals(order.lines, order.currency, order.scale);
  if (totals.grandTotal.minorUnits <= 0n) {
    throw new SalesOrderError("The total of the order must be more than zero");
  }
  return totals;
}

/** Every new order passes this. One that fails could never be confirmed. */
export function validateSalesOrder(order: SalesOrder): void {
  validateOrderMetadata(order);
  requirePositiveTotal(order);
}

export function sendSalesOrder(order: SalesOrder): SalesOrder {
  validateOrderMetadata(order);
  if (order.status !== "draft") {
    throw new InvalidSalesOrderStateError(
      `Only draft orders can be sent (current status: "${order.status}")`,
    );
  }
  requirePositiveTotal(order);
  return Object.freeze({
    ...order,
    status: "sent",
  });
}

export function confirmSalesOrder(
  order: SalesOrder,
  confirmedDate: string,
): SalesOrder {
  validateOrderMetadata(order);
  if (order.status !== "draft" && order.status !== "sent") {
    throw new InvalidSalesOrderStateError(
      `Only draft or sent orders can be confirmed (current status: "${order.status}")`,
    );
  }
  if (!isValidIsoDate(confirmedDate)) {
    throw new SalesOrderError(`Invalid ISO confirmedDate "${confirmedDate}"`);
  }
  if (confirmedDate < order.orderDate) {
    throw new SalesOrderError(
      `The order is dated ${order.orderDate}, so it cannot be confirmed on ${confirmedDate}`,
    );
  }
  if (order.validUntil !== undefined && confirmedDate > order.validUntil) {
    throw new SalesOrderError(
      `The quote was valid until ${order.validUntil}, so it cannot be confirmed on ${confirmedDate}`,
    );
  }
  requirePositiveTotal(order);
  return Object.freeze({
    ...order,
    status: "confirmed",
  });
}

/** Possible until the order is invoiced. */
export function cancelSalesOrder(order: SalesOrder): SalesOrder {
  validateOrderMetadata(order);
  if (order.status !== "draft" && order.status !== "sent" && order.status !== "confirmed") {
    throw new InvalidSalesOrderStateError(
      order.status === "cancelled" ? "This order is already cancelled" : "An invoiced order cannot be cancelled",
    );
  }
  if (order.lines.some((line) => new HighPrecisionDecimal(line.deliveredQty ?? "0").gt(0))) {
    throw new InvalidSalesOrderStateError("Goods were delivered on this order, so it cannot be cancelled");
  }
  return Object.freeze({
    ...order,
    status: "cancelled",
  });
}
export interface DeliverLineInput {
  /** The line's place in the order, from 1. */
  readonly lineNo: number;
  readonly quantity: DecimalString;
  readonly deliveryDate: string;
  readonly moveId: string;
  readonly sourceLocationId: string;
  readonly customerLocationId: string;
  readonly valuation: Pick<PostStockMoveOptions, "accounts" | "periods" | "entryId">;
}

/** Moves a line's product out to the customer, in full or in part. The invoice may come before or after. */
export function deliverOrderLine(
  order: SalesOrder,
  inventory: InventoryState,
  input: DeliverLineInput,
): { readonly order: SalesOrder; readonly stock: PostStockMoveResult } {
  validateOrderMetadata(order);
  if (order.status !== "confirmed" && order.status !== "invoiced") {
    throw new InvalidSalesOrderStateError(
      order.status === "cancelled" ? "A cancelled order cannot be delivered" : "Confirm this order before you deliver it",
    );
  }
  if (!isValidIsoDate(input.deliveryDate) || input.deliveryDate < order.orderDate) {
    throw new SalesOrderError(`The order is dated ${order.orderDate}, so it cannot be delivered on ${input.deliveryDate}`);
  }
  const line = order.lines[input.lineNo - 1];
  if (line === undefined) {
    throw new SalesOrderError(`This order has no line ${input.lineNo}`);
  }
  if (line.productId === undefined) {
    throw new SalesOrderError(`Line ${input.lineNo} names no product, so there is nothing to deliver`);
  }
  const delivered = new HighPrecisionDecimal(line.deliveredQty ?? "0");
  const left = new HighPrecisionDecimal(line.quantity).minus(delivered);
  if (left.lt(input.quantity)) {
    throw new OverDeliveryError(left.isZero() ? "This line is already delivered" : `Only ${left.toFixed()} left to deliver on this line`);
  }
  const typeOf = (id: string) => inventory.locations.find((location) => location.id === id)?.type;
  if (typeOf(input.sourceLocationId) !== "internal" || typeOf(input.customerLocationId) !== "customer") {
    throw new SalesOrderError("A delivery goes from a place in stock to the customer");
  }
  const stock = postStockMoveWithValuation(
    inventory,
    {
      id: input.moveId,
      tenantId: order.tenantId,
      companyId: order.companyId,
      productId: line.productId,
      sourceLocationId: input.sourceLocationId,
      destLocationId: input.customerLocationId,
      quantity: input.quantity,
      moveDate: input.deliveryDate,
      ...(order.number === undefined ? {} : { reference: `SO ${order.number}` }),
    },
    input.valuation,
  );
  const deliveredQty = delivered.plus(input.quantity).toFixed();
  return Object.freeze({
    order: Object.freeze({ ...order, lines: order.lines.map((other, index) => (index === input.lineNo - 1 ? Object.freeze({ ...other, deliveredQty }) : other)) }),
    stock,
  });
}


/* -------------------------------------------------------------------------- */
/* Zero-Drift Order-to-Invoice Bridge (@ozeno/accounting)                     */
/* -------------------------------------------------------------------------- */

export function convertOrderToDraftInvoice(
  order: SalesOrder,
  invoiceId: string,
  issueDate: string,
  dueDate?: string,
): { readonly order: SalesOrder; readonly draftInvoice: Invoice } {
  validateOrderMetadata(order);
  if (order.status !== "confirmed") {
    throw new InvalidSalesOrderStateError(
      `Only confirmed orders can be converted to invoices (current status: "${order.status}")`,
    );
  }
  const trimmedInvoiceId = invoiceId.trim();
  if (trimmedInvoiceId.length === 0) {
    throw new SalesOrderError("invoiceId must be non-empty");
  }
  if (!isValidIsoDate(issueDate)) {
    throw new SalesOrderError(`Invalid ISO issueDate "${issueDate}"`);
  }
  if (issueDate < order.orderDate) {
    throw new SalesOrderError(
      `Invoice issueDate (${issueDate}) cannot precede orderDate (${order.orderDate})`,
    );
  }
  if (dueDate !== undefined) {
    if (!isValidIsoDate(dueDate)) {
      throw new SalesOrderError(`Invalid ISO dueDate "${dueDate}"`);
    }
    if (dueDate < issueDate) {
      throw new SalesOrderError(
        `Invoice dueDate (${dueDate}) cannot precede issueDate (${issueDate})`,
      );
    }
  }

  const totals = requirePositiveTotal(order);

  const invoiceLines: InvoiceLine[] = order.lines.map((line, idx) => {
    const netSub = totals.lineNetSubtotals[idx]!;
    if (line.discountBps === 0) {
      return Object.freeze({
        description: line.description,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        taxRateBps: line.taxRateBps,
        revenueOrExpenseAccountId: line.revenueAccountId,
      });
    }
    return Object.freeze({
      description: line.description,
      quantity: "1",
      unitPrice: netSub,
      taxRateBps: line.taxRateBps,
      revenueOrExpenseAccountId: line.revenueAccountId,
    });
  });

  const draftInvoice: Invoice = Object.freeze({
    id: trimmedInvoiceId,
    tenantId: order.tenantId,
    companyId: order.companyId,
    direction: "customer_invoice",
    partyId: order.partyId,
    currency: order.currency,
    scale: order.scale,
    issueDate,
    ...(dueDate !== undefined ? { dueDate } : {}),
    lines: Object.freeze(invoiceLines),
    status: "draft",
    amountPaid: createMoney(0n, order.currency, order.scale),
  });

  const invoicedOrder: SalesOrder = Object.freeze({
    ...order,
    status: "invoiced",
    invoiceId: trimmedInvoiceId,
  });

  return Object.freeze({ order: invoicedOrder, draftInvoice });
}

/* -------------------------------------------------------------------------- */
/* Declarative Zenblock Definition                                            */
/* -------------------------------------------------------------------------- */

export const CRM_SALES_ZENBLOCK: ZenblockDefinition = {
  name: "crm_sales",
  version: "1.0.0",
  schema: z.object({
    orderId: z.string().min(1),
    partyId: z.string().min(1),
    currency: z.string().regex(/^[A-Z]{3}$/),
    orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    grandTotalMinor: z.string().regex(/^(?!0+$)\d+$/),
  }),
  permissions: ["read", "simulate", "propose", "audit"],
};
