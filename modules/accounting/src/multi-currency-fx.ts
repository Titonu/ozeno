/**
 * @ozeno/accounting/multi-currency-fx — P1 Slice 3 (AGPLv3)
 *
 * Contract source of truth: specs/multi-currency-fx.spec.md
 * Invariants: Zero floating-point math (BigInt minor units + high-precision decimal.js ROUND_HALF_UP),
 * deterministic exchange-rate resolution, balanced functional-currency @ozeno/kernel double-entry posting,
 * drift-free partial settlement conservation, immutable settlement reversals, fail-closed period locks.
 */

import {
  addMoney,
  createMoney,
  CurrencyMismatchError,
  InvalidMoneyError,
  isValidIsoCalendarDate,
  reverseJournalEntry,
  subtractMoney,
  toDecimalString,
  toRateString,
  validateAndPostEntry,
  type CurrencyCode,
  type DecimalString,
  type JournalEntry,
  type LedgerLine,
  type Money,
  type ZenblockDefinition,
} from "@ozeno/kernel";
import { Decimal } from "decimal.js";
import { z } from "zod";
import {
  computeInvoiceTotals,
  InvalidInvoiceError,
  InvalidInvoiceStateError,
  OverpaymentError,
  PeriodClosedError,
  type FiscalPeriod,
  type Invoice,
  type InvoiceStatus,
  type PostingAccounts,
  precedesPosting,
} from "./index.js";

/* -------------------------------------------------------------------------- */
/* Error Classes                                                              */
/* -------------------------------------------------------------------------- */

export class FxRateError extends Error {
  constructor(message = "Invalid or missing exchange rate") {
    super(message);
    this.name = "FxRateError";
  }
}

export class FxSettlementError extends Error {
  constructor(message = "Invalid foreign-currency settlement") {
    super(message);
    this.name = "FxSettlementError";
  }
}

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface ExchangeRate {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly baseCurrency: CurrencyCode;
  readonly quoteCurrency: CurrencyCode;
  /** Exact positive rate: 1 unit of baseCurrency = `rate` units of quoteCurrency. */
  readonly rate: DecimalString;
  readonly effectiveDate: string;
  readonly source: string;
}

export interface FxPostingAccounts extends PostingAccounts {
  readonly cashAccountId: string;
  readonly fxGainAccountId: string;
  readonly fxLossAccountId: string;
}

export interface ForeignInvoicePosition {
  readonly invoice: Invoice;
  readonly functionalCurrency: CurrencyCode;
  readonly functionalScale: number;
  readonly bookingRate: ExchangeRate;
  readonly functionalTotal: Money;
  readonly functionalSettled: Money;
  readonly cumulativeRealizedFx: Money;
}

export interface ForeignSettlementRecord {
  readonly entryId: string;
  readonly settlementDate: string;
  readonly settlementAmountForeign: Money;
  readonly settlementRate: ExchangeRate;
  readonly carryingValueSettled: Money;
  readonly cashFunctional: Money;
  readonly realizedFx: Money;
}

export interface ForeignSettlementResult {
  readonly position: ForeignInvoicePosition;
  readonly entry: JournalEntry;
  readonly settlement: ForeignSettlementRecord;
}

/* -------------------------------------------------------------------------- */
/* Internal Helpers                                                           */
/* -------------------------------------------------------------------------- */

const HighPrecisionDecimal = Decimal.clone({ precision: 40 });
const ISO_4217_REGEX = /^[A-Z]{3}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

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

function assertOpenFxPeriod(
  postingDate: string,
  periods: readonly FiscalPeriod[],
): void {
  if (!isValidIsoDate(postingDate)) {
    throw new FxSettlementError(`Invalid ISO posting date "${postingDate}"`);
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

function requireNonEmpty(value: string, label: string, ErrorClass: new (msg: string) => Error): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ErrorClass(`${label} must be non-empty`);
  }
  return trimmed;
}

function assertValidIsoCurrency(value: string, label: string): CurrencyCode {
  if (!ISO_4217_REGEX.test(value)) {
    throw new FxRateError(`Invalid ISO-4217 ${label}: "${value}"`);
  }
  return value as CurrencyCode;
}

function assertSameTenantCompany(
  tenantA: string,
  companyA: string,
  tenantB: string,
  companyB: string,
  context: string,
): void {
  if (tenantA !== tenantB || companyA !== companyB) {
    throw new FxSettlementError(
      `${context} tenant/company mismatch (${tenantA}/${companyA} vs ${tenantB}/${companyB})`,
    );
  }
}

function makeLedgerLine(
  accountId: string,
  debit: Money,
  credit: Money,
  memo?: string,
): LedgerLine {
  const base: LedgerLine = {
    accountId,
    debit,
    credit,
  };
  return memo !== undefined ? Object.freeze({ ...base, memo }) : Object.freeze(base);
}

/* -------------------------------------------------------------------------- */
/* Operations                                                                 */
/* -------------------------------------------------------------------------- */

export function validateExchangeRate(rate: ExchangeRate): ExchangeRate {
  const id = requireNonEmpty(rate.id, "Exchange rate id", FxRateError);
  if (rate.tenantId.trim().length === 0) {
    throw new FxRateError("Exchange rate tenantId must be non-empty");
  }
  if (rate.companyId.trim().length === 0) {
    throw new FxRateError("Exchange rate companyId must be non-empty");
  }
  const source = requireNonEmpty(rate.source, "Exchange rate source", FxRateError);
  const baseCurrency = assertValidIsoCurrency(rate.baseCurrency, "baseCurrency");
  const quoteCurrency = assertValidIsoCurrency(rate.quoteCurrency, "quoteCurrency");

  if (!isValidIsoDate(rate.effectiveDate)) {
    throw new FxRateError(`Invalid ISO effectiveDate "${rate.effectiveDate}"`);
  }

  let validatedRateStr: DecimalString;
  try {
    validatedRateStr = toRateString(rate.rate);
  } catch (err) {
    if (err instanceof InvalidMoneyError) {
      throw new FxRateError(err.message);
    }
    throw err;
  }

  const decRate = new HighPrecisionDecimal(validatedRateStr);
  if (decRate.lte(0)) {
    throw new FxRateError(`Exchange rate must be strictly positive, got "${rate.rate}"`);
  }
  if (baseCurrency === quoteCurrency && !decRate.eq(1)) {
    throw new FxRateError(
      `Same-currency rate for ${baseCurrency} must equal 1, got "${rate.rate}"`,
    );
  }

  return Object.freeze({
    id,
    tenantId: rate.tenantId,
    companyId: rate.companyId,
    baseCurrency,
    quoteCurrency,
    rate: validatedRateStr,
    effectiveDate: rate.effectiveDate,
    source,
  });
}

export function resolveExchangeRate(
  rates: readonly ExchangeRate[],
  tenantId: string,
  companyId: string,
  baseCurrency: CurrencyCode,
  quoteCurrency: CurrencyCode,
  asOfDate: string,
): ExchangeRate {
  if (tenantId.trim().length === 0) {
    throw new FxRateError("tenantId must be non-empty");
  }
  if (companyId.trim().length === 0) {
    throw new FxRateError("companyId must be non-empty");
  }
  const validBase = assertValidIsoCurrency(baseCurrency, "baseCurrency");
  const validQuote = assertValidIsoCurrency(quoteCurrency, "quoteCurrency");

  if (!isValidIsoDate(asOfDate)) {
    throw new FxRateError(`Invalid ISO asOfDate "${asOfDate}"`);
  }

  if (validBase === validQuote) {
    return Object.freeze({
      id: `identity:${validBase}:${asOfDate}`,
      tenantId,
      companyId,
      baseCurrency: validBase,
      quoteCurrency: validQuote,
      rate: toDecimalString("1"),
      effectiveDate: asOfDate,
      source: "identity",
    });
  }

  let best: ExchangeRate | undefined;
  for (const candidate of rates) {
    if (
      candidate.tenantId !== tenantId ||
      candidate.companyId !== companyId ||
      candidate.baseCurrency !== validBase ||
      candidate.quoteCurrency !== validQuote
    ) {
      continue;
    }

    const validated = validateExchangeRate(candidate);
    if (validated.effectiveDate > asOfDate) {
      continue;
    }

    if (best === undefined || validated.effectiveDate >= best.effectiveDate) {
      best = validated;
    }
  }

  if (best === undefined) {
    throw new FxRateError(
      `No exchange rate found for ${validBase}/${validQuote} on or before ${asOfDate} (${tenantId}/${companyId})`,
    );
  }

  return best;
}

export function convertMoney(
  amount: Money,
  targetCurrency: CurrencyCode,
  targetScale: number,
  rate: ExchangeRate,
): Money {
  const validatedRate = validateExchangeRate(rate);

  if (amount.currency !== validatedRate.baseCurrency) {
    throw new CurrencyMismatchError(
      `Amount currency ${amount.currency} does not match rate baseCurrency ${validatedRate.baseCurrency}`,
    );
  }
  if (targetCurrency !== validatedRate.quoteCurrency) {
    throw new CurrencyMismatchError(
      `Target currency ${targetCurrency} does not match rate quoteCurrency ${validatedRate.quoteCurrency}`,
    );
  }
  if (!Number.isInteger(amount.scale) || amount.scale < 0 || amount.scale > 6) {
    throw new InvalidMoneyError(
      `Amount scale must be an integer between 0 and 6, got ${amount.scale}`,
    );
  }

  const scaleDiff = targetScale - amount.scale;
  const raw = new HighPrecisionDecimal(amount.minorUnits.toString()).mul(
    new HighPrecisionDecimal(validatedRate.rate),
  );
  const scaleFactor = new HighPrecisionDecimal(10).pow(Math.abs(scaleDiff));
  const scaled = scaleDiff >= 0 ? raw.mul(scaleFactor) : raw.div(scaleFactor);
  const convertedMinor = roundHalfUpToBigInt(scaled);

  return createMoney(convertedMinor, targetCurrency, targetScale);
}

export function postForeignInvoice(
  invoice: Invoice,
  functionalCurrency: CurrencyCode,
  functionalScale: number,
  bookingRate: ExchangeRate,
  accounts: PostingAccounts,
  periods: readonly FiscalPeriod[],
  entryId: string,
): { readonly position: ForeignInvoicePosition; readonly entry: JournalEntry } {
  if (invoice.status !== "draft") {
    throw new InvalidInvoiceStateError(
      `Cannot post invoice "${invoice.id}" in status "${invoice.status}"`,
    );
  }

  const normalizedEntryId = requireNonEmpty(entryId, "entryId", FxSettlementError);
  requireNonEmpty(invoice.id, "invoice.id", FxSettlementError);
  requireNonEmpty(invoice.tenantId, "invoice.tenantId", FxSettlementError);
  requireNonEmpty(invoice.companyId, "invoice.companyId", FxSettlementError);
  requireNonEmpty(accounts.arAccountId, "accounts.arAccountId", FxSettlementError);
  requireNonEmpty(accounts.apAccountId, "accounts.apAccountId", FxSettlementError);
  requireNonEmpty(accounts.taxPayableAccountId, "accounts.taxPayableAccountId", FxSettlementError);
  requireNonEmpty(accounts.taxReceivableAccountId, "accounts.taxReceivableAccountId", FxSettlementError);

  if (
    invoice.amountPaid.currency !== invoice.currency ||
    invoice.amountPaid.scale !== invoice.scale
  ) {
    throw new CurrencyMismatchError(
      `Invoice amountPaid (${invoice.amountPaid.currency}, scale ${invoice.amountPaid.scale}) does not match invoice (${invoice.currency}, scale ${invoice.scale})`,
    );
  }
  if (invoice.amountPaid.minorUnits !== 0n) {
    throw new InvalidInvoiceStateError(
      `Draft invoice "${invoice.id}" must have zero amountPaid before posting`,
    );
  }

  const validatedRate = validateExchangeRate(bookingRate);
  assertSameTenantCompany(
    invoice.tenantId,
    invoice.companyId,
    validatedRate.tenantId,
    validatedRate.companyId,
    "Booking rate",
  );

  if (
    validatedRate.baseCurrency !== invoice.currency ||
    validatedRate.quoteCurrency !== functionalCurrency
  ) {
    throw new CurrencyMismatchError(
      `Booking rate ${validatedRate.baseCurrency}/${validatedRate.quoteCurrency} does not match ${invoice.currency}/${functionalCurrency}`,
    );
  }

  if (invoice.dueDate !== undefined) {
    if (
      !isValidIsoCalendarDate(invoice.dueDate) ||
      invoice.dueDate < invoice.issueDate
    ) {
      throw new InvalidInvoiceError(
        `Invoice dueDate "${invoice.dueDate}" must be a valid ISO calendar date on or after issueDate "${invoice.issueDate}"`,
      );
    }
  }

  assertOpenFxPeriod(invoice.issueDate, periods);

  const totals = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale);
  if (totals.grandTotal.minorUnits <= 0n) {
    throw new InvalidInvoiceError(
      `Invoice "${invoice.id}" grand total must be strictly positive`,
    );
  }

  const zeroFunc = createMoney(0n, functionalCurrency, functionalScale);
  const convertedLineSubtotals: Money[] = totals.lineSubtotals.map((subtotal) =>
    convertMoney(subtotal, functionalCurrency, functionalScale, validatedRate),
  );
  let taxFunctionalMinor = 0n;
  for (const lineTax of totals.lineTaxes) {
    taxFunctionalMinor += convertMoney(
      lineTax,
      functionalCurrency,
      functionalScale,
      validatedRate,
    ).minorUnits;
  }
  const taxFunctional = createMoney(
    taxFunctionalMinor,
    functionalCurrency,
    functionalScale,
  );

  let functionalTotalMinor = taxFunctionalMinor;
  for (const sub of convertedLineSubtotals) {
    functionalTotalMinor += sub.minorUnits;
  }
  if (functionalTotalMinor <= 0n) {
    throw new FxSettlementError(
      `Converted functional total for invoice "${invoice.id}" must be strictly positive`,
    );
  }
  const functionalTotal = createMoney(
    functionalTotalMinor,
    functionalCurrency,
    functionalScale,
  );

  const ledgerLines: LedgerLine[] = [];
  if (invoice.direction === "customer_invoice") {
    ledgerLines.push(
      makeLedgerLine(
        accounts.arAccountId,
        functionalTotal,
        zeroFunc,
        `FX AR ${invoice.id}`,
      ),
    );
    invoice.lines.forEach((line, idx) => {
      const convertedSub = convertedLineSubtotals[idx];
      if (convertedSub !== undefined && convertedSub.minorUnits > 0n) {
        ledgerLines.push(
          makeLedgerLine(
            line.revenueOrExpenseAccountId,
            zeroFunc,
            convertedSub,
            line.description,
          ),
        );
      }
    });
    if (taxFunctional.minorUnits > 0n) {
      ledgerLines.push(
        makeLedgerLine(
          accounts.taxPayableAccountId,
          zeroFunc,
          taxFunctional,
          `Tax ${invoice.id}`,
        ),
      );
    }
  } else {
    invoice.lines.forEach((line, idx) => {
      const convertedSub = convertedLineSubtotals[idx];
      if (convertedSub !== undefined && convertedSub.minorUnits > 0n) {
        ledgerLines.push(
          makeLedgerLine(
            line.revenueOrExpenseAccountId,
            convertedSub,
            zeroFunc,
            line.description,
          ),
        );
      }
    });
    if (taxFunctional.minorUnits > 0n) {
      ledgerLines.push(
        makeLedgerLine(
          accounts.taxReceivableAccountId,
          taxFunctional,
          zeroFunc,
          `Input Tax ${invoice.id}`,
        ),
      );
    }
    ledgerLines.push(
      makeLedgerLine(
        accounts.apAccountId,
        zeroFunc,
        functionalTotal,
        `FX AP ${invoice.id}`,
      ),
    );
  }

  const entry = validateAndPostEntry({
    id: normalizedEntryId,
    tenantId: invoice.tenantId,
    companyId: invoice.companyId,
    currency: functionalCurrency,
    lines: ledgerLines,
    entryDate: invoice.issueDate,
  });

  const postedInvoice: Invoice = Object.freeze({
    ...invoice,
    status: "posted",
    postedEntryId: entry.id,
    postedOn: invoice.issueDate,
  });

  const position: ForeignInvoicePosition = Object.freeze({
    invoice: postedInvoice,
    functionalCurrency,
    functionalScale,
    bookingRate: validatedRate,
    functionalTotal,
    functionalSettled: zeroFunc,
    cumulativeRealizedFx: zeroFunc,
  });

  return Object.freeze({ position, entry });
}

export function settleForeignInvoiceWithFx(
  position: ForeignInvoicePosition,
  settlementAmountForeign: Money,
  settlementRate: ExchangeRate,
  settlementDate: string,
  accounts: FxPostingAccounts,
  periods: readonly FiscalPeriod[],
  entryId: string,
): ForeignSettlementResult {
  const { invoice, functionalCurrency, functionalScale } = position;

  if (invoice.status !== "posted" && invoice.status !== "partially_paid") {
    throw new InvalidInvoiceStateError(
      `Cannot settle invoice "${invoice.id}" in status "${invoice.status}"`,
    );
  }

  const normalizedEntryId = requireNonEmpty(entryId, "entryId", FxSettlementError);
  requireNonEmpty(accounts.arAccountId, "accounts.arAccountId", FxSettlementError);
  requireNonEmpty(accounts.apAccountId, "accounts.apAccountId", FxSettlementError);
  requireNonEmpty(accounts.taxPayableAccountId, "accounts.taxPayableAccountId", FxSettlementError);
  requireNonEmpty(accounts.taxReceivableAccountId, "accounts.taxReceivableAccountId", FxSettlementError);
  requireNonEmpty(accounts.cashAccountId, "accounts.cashAccountId", FxSettlementError);
  requireNonEmpty(accounts.fxGainAccountId, "accounts.fxGainAccountId", FxSettlementError);
  requireNonEmpty(accounts.fxLossAccountId, "accounts.fxLossAccountId", FxSettlementError);

  const validatedRate = validateExchangeRate(settlementRate);
  assertSameTenantCompany(
    invoice.tenantId,
    invoice.companyId,
    validatedRate.tenantId,
    validatedRate.companyId,
    "Settlement rate",
  );

  if (
    settlementAmountForeign.currency !== invoice.currency ||
    settlementAmountForeign.scale !== invoice.scale
  ) {
    throw new CurrencyMismatchError(
      `Settlement amount (${settlementAmountForeign.currency}, scale ${settlementAmountForeign.scale}) does not match invoice (${invoice.currency}, scale ${invoice.scale})`,
    );
  }
  if (
    validatedRate.baseCurrency !== invoice.currency ||
    validatedRate.quoteCurrency !== functionalCurrency
  ) {
    throw new CurrencyMismatchError(
      `Settlement rate ${validatedRate.baseCurrency}/${validatedRate.quoteCurrency} does not match ${invoice.currency}/${functionalCurrency}`,
    );
  }
  if (
    position.functionalTotal.currency !== functionalCurrency ||
    position.functionalTotal.scale !== functionalScale ||
    position.functionalSettled.currency !== functionalCurrency ||
    position.functionalSettled.scale !== functionalScale ||
    position.cumulativeRealizedFx.currency !== functionalCurrency ||
    position.cumulativeRealizedFx.scale !== functionalScale
  ) {
    throw new CurrencyMismatchError(
      `Foreign invoice position functional currency/scale mismatch for "${invoice.id}"`,
    );
  }

  assertOpenFxPeriod(settlementDate, periods);
  if (precedesPosting(position.invoice, settlementDate)) {
    throw new FxSettlementError(
      `Settlement date "${settlementDate}" cannot precede posting of invoice "${position.invoice.id}"`,
    );
  }

  if (settlementAmountForeign.minorUnits <= 0n) {
    throw new FxSettlementError("Settlement amount must be strictly positive");
  }
  if (
    position.functionalTotal.minorUnits <= 0n ||
    position.functionalSettled.minorUnits < 0n ||
    invoice.amountPaid.minorUnits < 0n
  ) {
    throw new FxSettlementError(
      `Invalid negative or non-positive position totals on invoice "${invoice.id}"`,
    );
  }

  const totals = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale);
  const remainingForeign = subtractMoney(totals.grandTotal, invoice.amountPaid);
  if (remainingForeign.minorUnits <= 0n) {
    throw new InvalidInvoiceStateError(`Invoice "${invoice.id}" has no remaining balance`);
  }
  if (settlementAmountForeign.minorUnits > remainingForeign.minorUnits) {
    throw new OverpaymentError(
      `Settlement ${settlementAmountForeign.minorUnits} exceeds remaining ${remainingForeign.minorUnits}`,
    );
  }

  const remainingFunctional = subtractMoney(
    position.functionalTotal,
    position.functionalSettled,
  );
  if (remainingFunctional.minorUnits <= 0n) {
    throw new FxSettlementError(
      `Invoice "${invoice.id}" has no remaining functional carrying value`,
    );
  }

  const isFinalSettlement =
    settlementAmountForeign.minorUnits === remainingForeign.minorUnits;

  let carryingMinor: bigint;
  if (isFinalSettlement) {
    carryingMinor = remainingFunctional.minorUnits;
  } else {
    const proportional = new HighPrecisionDecimal(
      remainingFunctional.minorUnits.toString(),
    )
      .mul(new HighPrecisionDecimal(settlementAmountForeign.minorUnits.toString()))
      .div(new HighPrecisionDecimal(remainingForeign.minorUnits.toString()));
    carryingMinor = roundHalfUpToBigInt(proportional);
    if (carryingMinor >= remainingFunctional.minorUnits) {
      carryingMinor = remainingFunctional.minorUnits - 1n;
    }
  }
  if (carryingMinor <= 0n) {
    throw new FxSettlementError(
      `Proportional carrying value for settlement on "${invoice.id}" must be strictly positive`,
    );
  }

  const carryingValueSettled = createMoney(
    carryingMinor,
    functionalCurrency,
    functionalScale,
  );
  const cashFunctional = convertMoney(
    settlementAmountForeign,
    functionalCurrency,
    functionalScale,
    validatedRate,
  );
  if (cashFunctional.minorUnits <= 0n) {
    throw new FxSettlementError(
      `Converted functional cash value for settlement on "${invoice.id}" must be strictly positive`,
    );
  }

  const realizedFxMinor =
    invoice.direction === "customer_invoice"
      ? cashFunctional.minorUnits - carryingMinor
      : carryingMinor - cashFunctional.minorUnits;
  const realizedFx = createMoney(
    realizedFxMinor,
    functionalCurrency,
    functionalScale,
  );

  const zeroFunc = createMoney(0n, functionalCurrency, functionalScale);
  const ledgerLines: LedgerLine[] = [];

  if (invoice.direction === "customer_invoice") {
    ledgerLines.push(
      makeLedgerLine(
        accounts.cashAccountId,
        cashFunctional,
        zeroFunc,
        `FX Receipt ${invoice.id}`,
      ),
    );
    ledgerLines.push(
      makeLedgerLine(
        accounts.arAccountId,
        zeroFunc,
        carryingValueSettled,
        `FX AR Clear ${invoice.id}`,
      ),
    );
  } else {
    ledgerLines.push(
      makeLedgerLine(
        accounts.apAccountId,
        carryingValueSettled,
        zeroFunc,
        `FX AP Clear ${invoice.id}`,
      ),
    );
    ledgerLines.push(
      makeLedgerLine(
        accounts.cashAccountId,
        zeroFunc,
        cashFunctional,
        `FX Payment ${invoice.id}`,
      ),
    );
  }

  if (realizedFxMinor > 0n) {
    ledgerLines.push(
      makeLedgerLine(
        accounts.fxGainAccountId,
        zeroFunc,
        createMoney(realizedFxMinor, functionalCurrency, functionalScale),
        `Realized FX Gain ${invoice.id}`,
      ),
    );
  } else if (realizedFxMinor < 0n) {
    ledgerLines.push(
      makeLedgerLine(
        accounts.fxLossAccountId,
        createMoney(-realizedFxMinor, functionalCurrency, functionalScale),
        zeroFunc,
        `Realized FX Loss ${invoice.id}`,
      ),
    );
  }

  const entry = validateAndPostEntry({
    id: normalizedEntryId,
    tenantId: invoice.tenantId,
    companyId: invoice.companyId,
    currency: functionalCurrency,
    lines: ledgerLines,
    entryDate: settlementDate,
  });

  const newAmountPaid = addMoney(invoice.amountPaid, settlementAmountForeign);
  const newStatus: InvoiceStatus =
    newAmountPaid.minorUnits === totals.grandTotal.minorUnits
      ? "paid"
      : "partially_paid";

  const updatedInvoice: Invoice = Object.freeze({
    ...invoice,
    amountPaid: newAmountPaid,
    status: newStatus,
    settlements: [
      ...(invoice.settlements ?? []),
      { entryId: entry.id, date: settlementDate, amount: settlementAmountForeign },
    ],
  });

  const updatedPosition: ForeignInvoicePosition = Object.freeze({
    ...position,
    invoice: updatedInvoice,
    functionalSettled: addMoney(position.functionalSettled, carryingValueSettled),
    cumulativeRealizedFx: addMoney(position.cumulativeRealizedFx, realizedFx),
  });

  const settlement: ForeignSettlementRecord = Object.freeze({
    entryId: entry.id,
    settlementDate,
    settlementAmountForeign,
    settlementRate: validatedRate,
    carryingValueSettled,
    cashFunctional,
    realizedFx,
  });

  return Object.freeze({
    position: updatedPosition,
    entry,
    settlement,
  });
}

export function reverseForeignSettlement(
  position: ForeignInvoicePosition,
  settlement: ForeignSettlementRecord,
  originalEntry: JournalEntry,
  reversalEntryId: string,
  periods: readonly FiscalPeriod[],
  reversalDate: string,
): { readonly position: ForeignInvoicePosition; readonly reversalEntry: JournalEntry } {
  const { invoice, functionalCurrency, functionalScale } = position;

  if (invoice.status !== "partially_paid" && invoice.status !== "paid") {
    throw new InvalidInvoiceStateError(
      `Cannot reverse settlement for invoice "${invoice.id}" in status "${invoice.status}"`,
    );
  }

  const normalizedReversalId = requireNonEmpty(
    reversalEntryId,
    "reversalEntryId",
    FxSettlementError,
  );
  if (originalEntry.id !== settlement.entryId) {
    throw new FxSettlementError(
      `Original entry id "${originalEntry.id}" does not match settlement entryId "${settlement.entryId}"`,
    );
  }
  if (originalEntry.reversalOfId !== undefined) {
    throw new FxSettlementError("Cannot reverse a reversal journal entry");
  }
  assertSameTenantCompany(
    invoice.tenantId,
    invoice.companyId,
    originalEntry.tenantId,
    originalEntry.companyId,
    "Settlement reversal",
  );
  if (originalEntry.currency !== functionalCurrency) {
    throw new CurrencyMismatchError(
      `Original entry currency ${originalEntry.currency} does not match position functional currency ${functionalCurrency}`,
    );
  }
  if (
    position.functionalTotal.currency !== functionalCurrency ||
    position.functionalTotal.scale !== functionalScale ||
    position.functionalSettled.currency !== functionalCurrency ||
    position.functionalSettled.scale !== functionalScale ||
    position.cumulativeRealizedFx.currency !== functionalCurrency ||
    position.cumulativeRealizedFx.scale !== functionalScale
  ) {
    throw new CurrencyMismatchError(
      `Foreign invoice position functional currency/scale mismatch for "${invoice.id}"`,
    );
  }
  if (
    settlement.settlementAmountForeign.currency !== invoice.currency ||
    settlement.settlementAmountForeign.scale !== invoice.scale ||
    settlement.carryingValueSettled.currency !== functionalCurrency ||
    settlement.carryingValueSettled.scale !== functionalScale ||
    settlement.realizedFx.currency !== functionalCurrency ||
    settlement.realizedFx.scale !== functionalScale
  ) {
    throw new CurrencyMismatchError(
      `Settlement record currency/scale mismatch for invoice "${invoice.id}"`,
    );
  }
  if (
    settlement.settlementAmountForeign.minorUnits <= 0n ||
    settlement.carryingValueSettled.minorUnits <= 0n ||
    settlement.cashFunctional.minorUnits <= 0n
  ) {
    throw new FxSettlementError(
      `Settlement record amounts must be strictly positive for invoice "${invoice.id}"`,
    );
  }

  assertOpenFxPeriod(reversalDate, periods);
  if (reversalDate < originalEntry.entryDate) {
    throw new FxSettlementError(
      `Reversal date "${reversalDate}" cannot precede entry date "${originalEntry.entryDate}"`,
    );
  }
  const record = (invoice.settlements ?? []).find((s) => s.entryId === originalEntry.id);
  if (record !== undefined && record.reversedOn !== undefined) {
    throw new FxSettlementError(
      `Settlement "${originalEntry.id}" on invoice "${invoice.id}" is already reversed`,
    );
  }

  const newAmountPaid = subtractMoney(
    invoice.amountPaid,
    settlement.settlementAmountForeign,
  );
  const newFunctionalSettled = subtractMoney(
    position.functionalSettled,
    settlement.carryingValueSettled,
  );
  if (newAmountPaid.minorUnits < 0n || newFunctionalSettled.minorUnits < 0n) {
    throw new FxSettlementError(
      `Reversal exceeds posted settlement totals on invoice "${invoice.id}"`,
    );
  }

  const newCumulativeFx = subtractMoney(
    position.cumulativeRealizedFx,
    settlement.realizedFx,
  );

  if (
    newAmountPaid.minorUnits === 0n &&
    (newFunctionalSettled.minorUnits !== 0n || newCumulativeFx.minorUnits !== 0n)
  ) {
    throw new FxSettlementError(
      `Reversal leaves incoherent non-zero functional/FX balance on fully reversed invoice "${invoice.id}"`,
    );
  }
  if (
    newAmountPaid.minorUnits > 0n &&
    (newFunctionalSettled.minorUnits <= 0n ||
      newFunctionalSettled.minorUnits >= position.functionalTotal.minorUnits)
  ) {
    throw new FxSettlementError(
      `Reversal leaves incoherent functional carrying balance on partially paid invoice "${invoice.id}"`,
    );
  }

  const reversalEntry = reverseJournalEntry(
    originalEntry,
    normalizedReversalId,
    reversalDate,
  );

  const newStatus: InvoiceStatus =
    newAmountPaid.minorUnits === 0n ? "posted" : "partially_paid";

  const updatedInvoice: Invoice = Object.freeze({
    ...invoice,
    amountPaid: newAmountPaid,
    status: newStatus,
    ...(record === undefined
      ? {}
      : {
          settlements: (invoice.settlements ?? []).map((s) =>
            s === record ? Object.freeze({ ...s, reversedOn: reversalDate }) : s,
          ),
        }),
  });

  const updatedPosition: ForeignInvoicePosition = Object.freeze({
    ...position,
    invoice: updatedInvoice,
    functionalSettled: newFunctionalSettled,
    cumulativeRealizedFx: newCumulativeFx,
  });

  return Object.freeze({
    position: updatedPosition,
    reversalEntry,
  });
}

/* -------------------------------------------------------------------------- */
/* Declarative Zenblock Definition                                            */
/* -------------------------------------------------------------------------- */

export const ACCOUNTING_FX_ZENBLOCK: ZenblockDefinition = {
  name: "accounting_fx",
  version: "1.0.0",
  schema: z.object({
    invoiceId: z.string().min(1),
    baseCurrency: z.string().regex(/^[A-Z]{3}$/),
    quoteCurrency: z.string().regex(/^[A-Z]{3}$/),
    rate: z.string().regex(/^(?!0+(?:\.0+)?$)\d{1,18}(?:\.\d{1,12})?$/),
    settlementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  permissions: ["read", "simulate", "propose", "audit"],
};
