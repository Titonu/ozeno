/**
 * @ozeno/accounting — P1 Zero-State Wedge (AGPLv3)
 *
 * Contract source of truth: specs/accounting.spec.md
 * Invariants: Zero floating-point math (BigInt minor units + decimal.js ROUND_HALF_UP),
 * balanced @ozeno/kernel double-entry posting, immutable void reversals, strict TS (zero `any`).
 */

import {
  addMoney,
  createMoney,
  CurrencyMismatchError,
  isValidIsoCalendarDate,
  reverseJournalEntry,
  subtractMoney,
  validateAndPostEntry,
  type CurrencyCode,
  type JournalEntry,
  type LedgerLine,
  type Money,
  type ZenblockDefinition,
} from "@ozeno/kernel";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { lineAmounts } from "./line-amounts.js";

/* -------------------------------------------------------------------------- */
/* Internal Helpers                                                           */
/* -------------------------------------------------------------------------- */

const POSITIVE_QTY_REGEX = /^\d+(?:\.\d{1,6})?$/;

export function assertOpenPeriod(
  postingDate: string,
  periods: readonly FiscalPeriod[],
): void {
  if (!isValidIsoCalendarDate(postingDate)) {
    throw new InvalidInvoiceError(`Invalid ISO posting date "${postingDate}"`);
  }
  let matchedOpen = false;
  for (const period of periods) {
    if (postingDate >= period.startDate && postingDate <= period.endDate) {
      if (period.status === "closed") {
        throw new PeriodClosedError(
          `The period from ${period.startDate} to ${period.endDate} is closed`,
        );
      }
      matchedOpen = true;
    }
  }
  if (!matchedOpen) {
    throw new PeriodClosedError(
      `No open period contains ${postingDate}`,
    );
  }
}

function assertValidInvoiceDueDate(invoice: Invoice): void {
  if (invoice.dueDate === undefined) {
    return;
  }
  if (
    !isValidIsoCalendarDate(invoice.issueDate) ||
    !isValidIsoCalendarDate(invoice.dueDate) ||
    invoice.dueDate < invoice.issueDate
  ) {
    throw new InvalidInvoiceError(
      `Invoice dueDate "${invoice.dueDate}" must be a valid ISO calendar date on or after a valid issueDate "${invoice.issueDate}"`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* 2.1 Chart of Accounts (CoA)                                                */
/* -------------------------------------------------------------------------- */

export type AccountType = "asset" | "liability" | "equity" | "revenue" | "expense";

export interface Account {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly code: string;
  readonly name: string;
  readonly type: AccountType;
  readonly isActive: boolean;
}

export class AccountError extends Error {
  constructor(message = "Invalid account definition") {
    super(message);
    this.name = "AccountError";
  }
}

export function registerAccount(
  accounts: readonly Account[],
  account: Account,
): readonly Account[] {
  if (
    account.id.trim().length === 0 ||
    account.tenantId.trim().length === 0 ||
    account.companyId.trim().length === 0 ||
    account.code.trim().length === 0 ||
    account.name.trim().length === 0
  ) {
    throw new AccountError(
      "Account id, tenantId, companyId, code, and name must be non-empty",
    );
  }

  const normalizedCode = account.code.trim();
  const duplicate = accounts.some(
    (existing) =>
      existing.tenantId === account.tenantId &&
      existing.companyId === account.companyId &&
      existing.code.trim() === normalizedCode,
  );
  if (duplicate) {
    throw new AccountError(
      `Account code "${normalizedCode}" already exists for ${account.tenantId}/${account.companyId}`,
    );
  }

  return Object.freeze([
    ...accounts,
    Object.freeze({
      ...account,
      code: normalizedCode,
      name: account.name.trim(),
    }),
  ]);
}

/* -------------------------------------------------------------------------- */
/* 2.2 Invoices & Bills (Unified Document Model)                              */
/* -------------------------------------------------------------------------- */

export type DocumentDirection = "customer_invoice" | "vendor_bill";
export type InvoiceStatus = "draft" | "posted" | "partially_paid" | "paid" | "voided";

export interface InvoiceLine {
  readonly description: string;
  readonly quantity: string;
  readonly unitPrice: Money;
  /** Integer basis points (0..10_000), taken off before tax. Left out means none. */
  readonly discountBps?: number;
  /** Integer basis points (0..10_000). Example: 1100 = 11.00%. */
  readonly taxRateBps: number;
  readonly revenueOrExpenseAccountId: string;
}

export interface InvoiceSettlement {
  /** Journal entry that settled the invoice. */
  readonly entryId: string;
  /** Entry date of `entryId`. */
  readonly date: string;
  /** Invoice currency. */
  readonly amount: Money;
  /** Date of the reversing entry, once reversed. */
  readonly reversedOn?: string;
}

export interface Invoice {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly direction: DocumentDirection;
  readonly partyId: string;
  readonly currency: CurrencyCode;
  readonly scale: number;
  readonly issueDate: string;
  /** Optional due date (`YYYY-MM-DD`); absent means the invoice is due on `issueDate`. */
  readonly dueDate?: string;
  readonly lines: readonly InvoiceLine[];
  readonly status: InvoiceStatus;
  readonly amountPaid: Money;
  readonly postedEntryId?: string;
  readonly reversalEntryId?: string;
  readonly settlements?: readonly InvoiceSettlement[];
  readonly postedOn?: string;
  readonly voidedOn?: string;
}

export interface InvoiceTotals {
  readonly subtotal: Money;
  readonly taxTotal: Money;
  readonly grandTotal: Money;
  readonly lineSubtotals: readonly Money[];
  readonly lineTaxes: readonly Money[];
}

export class InvalidInvoiceError extends Error {
  constructor(message = "Invalid invoice or line item") {
    super(message);
    this.name = "InvalidInvoiceError";
  }
}

export class InvalidInvoiceStateError extends Error {
  constructor(message = "Invalid invoice state transition") {
    super(message);
    this.name = "InvalidInvoiceStateError";
  }
}

export interface PostingAccounts {
  readonly arAccountId: string;
  readonly apAccountId: string;
  readonly taxPayableAccountId: string;
  readonly taxReceivableAccountId: string;
}

/* -------------------------------------------------------------------------- */
/* 2.3 Fiscal Periods                                                         */
/* -------------------------------------------------------------------------- */

export interface FiscalPeriod {
  readonly id: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly status: "open" | "closed";
}

export class PeriodClosedError extends Error {
  constructor(message = "Cannot post into a closed fiscal period") {
    super(message);
    this.name = "PeriodClosedError";
  }
}

/* -------------------------------------------------------------------------- */
/* 2.4 Payments & Reconciliation                                              */
/* -------------------------------------------------------------------------- */

export interface Payment {
  readonly id: string;
  readonly invoiceId: string;
  readonly amount: Money;
  readonly paymentDate: string;
  readonly cashAccountId: string;
}

export class OverpaymentError extends Error {
  constructor(message = "Payment exceeds remaining invoice balance") {
    super(message);
    this.name = "OverpaymentError";
  }
}

/* -------------------------------------------------------------------------- */
/* 2.5 Trial Balance                                                          */
/* -------------------------------------------------------------------------- */

export interface AccountBalance {
  readonly accountId: string;
  readonly debitTotal: bigint;
  readonly creditTotal: bigint;
  readonly netDebitMinusCredit: bigint;
}

export interface TrialBalance {
  readonly accounts: readonly AccountBalance[];
  readonly totalDebits: bigint;
  readonly totalCredits: bigint;
  readonly isBalanced: boolean;
}

/* -------------------------------------------------------------------------- */
/* Operations                                                                 */
/* -------------------------------------------------------------------------- */

export function computeInvoiceTotals(
  lines: readonly InvoiceLine[],
  currency: CurrencyCode,
  scale: number,
): InvoiceTotals {
  if (lines.length === 0) {
    throw new InvalidInvoiceError("Invoice must contain at least one line");
  }

  let subtotal = createMoney(0n, currency, scale);
  let taxTotal = createMoney(0n, currency, scale);
  const lineSubtotals: Money[] = [];
  const lineTaxes: Money[] = [];

  for (const line of lines) {
    if (line.unitPrice.currency !== currency || line.unitPrice.scale !== scale) {
      throw new CurrencyMismatchError(
        `Line unitPrice must match invoice currency ${currency} (scale ${scale})`,
      );
    }
    if (line.unitPrice.minorUnits < 0n) {
      throw new InvalidInvoiceError("Line unitPrice must be non-negative");
    }
    if (!POSITIVE_QTY_REGEX.test(line.quantity)) {
      throw new InvalidInvoiceError(`Invalid line quantity "${line.quantity}"`);
    }
    const qty = new Decimal(line.quantity);
    if (!qty.isFinite() || qty.lte(0)) {
      throw new InvalidInvoiceError("Line quantity must be strictly positive");
    }
    if (
      !Number.isInteger(line.taxRateBps) ||
      line.taxRateBps < 0 ||
      line.taxRateBps > 10_000
    ) {
      throw new InvalidInvoiceError(
        `taxRateBps must be an integer between 0 and 10000, got ${line.taxRateBps}`,
      );
    }
    const discountBps = line.discountBps ?? 0;
    if (!Number.isInteger(discountBps) || discountBps < 0 || discountBps > 10_000) {
      throw new InvalidInvoiceError(`discountBps must be an integer between 0 and 10000, got ${discountBps}`);
    }
    if (line.revenueOrExpenseAccountId.trim().length === 0) {
      throw new InvalidInvoiceError(
        "Line revenueOrExpenseAccountId must be non-empty",
      );
    }

    const amounts = lineAmounts({ quantity: line.quantity, unitPriceMinor: line.unitPrice.minorUnits, discountBps, taxRateBps: line.taxRateBps });
    const lineSubMoney = createMoney(amounts.net, currency, scale);
    const lineTaxMoney = createMoney(amounts.tax, currency, scale);

    lineSubtotals.push(lineSubMoney);
    lineTaxes.push(lineTaxMoney);
    subtotal = addMoney(subtotal, lineSubMoney);
    taxTotal = addMoney(taxTotal, lineTaxMoney);
  }

  return Object.freeze({
    subtotal,
    taxTotal,
    grandTotal: addMoney(subtotal, taxTotal),
    lineSubtotals: Object.freeze(lineSubtotals),
    lineTaxes: Object.freeze(lineTaxes),
  });
}

export function postInvoice(
  invoice: Invoice,
  postingDate: string,
  accounts: PostingAccounts,
  periods: readonly FiscalPeriod[],
  entryId: string,
): { readonly invoice: Invoice; readonly entry: JournalEntry } {
  if (invoice.status !== "draft") {
    throw new InvalidInvoiceStateError(
      `Only draft invoices can be posted (current status: "${invoice.status}")`,
    );
  }
  assertValidInvoiceDueDate(invoice);
  assertOpenPeriod(postingDate, periods);

  const totals = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale);
  if (totals.grandTotal.minorUnits <= 0n) {
    throw new InvalidInvoiceError("Cannot post a zero-total invoice");
  }
  const zero = createMoney(0n, invoice.currency, invoice.scale);
  const journalLines: LedgerLine[] = [];

  if (invoice.direction === "customer_invoice") {
    if (totals.grandTotal.minorUnits > 0n) {
      journalLines.push({
        accountId: accounts.arAccountId,
        debit: totals.grandTotal,
        credit: zero,
        memo: "Customer invoice",
      });
    }
    invoice.lines.forEach((line, idx) => {
      const sub = totals.lineSubtotals[idx]!;
      if (sub.minorUnits > 0n) {
        journalLines.push({
          accountId: line.revenueOrExpenseAccountId,
          debit: zero,
          credit: sub,
          memo: line.description,
        });
      }
    });
    if (totals.taxTotal.minorUnits > 0n) {
      journalLines.push({
        accountId: accounts.taxPayableAccountId,
        debit: zero,
        credit: totals.taxTotal,
        memo: "Output tax",
      });
    }
  } else {
    invoice.lines.forEach((line, idx) => {
      const sub = totals.lineSubtotals[idx]!;
      if (sub.minorUnits > 0n) {
        journalLines.push({
          accountId: line.revenueOrExpenseAccountId,
          debit: sub,
          credit: zero,
          memo: line.description,
        });
      }
    });
    if (totals.taxTotal.minorUnits > 0n) {
      journalLines.push({
        accountId: accounts.taxReceivableAccountId,
        debit: totals.taxTotal,
        credit: zero,
        memo: "Input tax",
      });
    }
    if (totals.grandTotal.minorUnits > 0n) {
      journalLines.push({
        accountId: accounts.apAccountId,
        debit: zero,
        credit: totals.grandTotal,
        memo: "Supplier bill",
      });
    }
  }

  const entry = validateAndPostEntry({
    id: entryId,
    tenantId: invoice.tenantId,
    companyId: invoice.companyId,
    currency: invoice.currency,
    lines: journalLines,
    entryDate: postingDate,
  });

  return Object.freeze({
    invoice: Object.freeze({
      ...invoice,
      status: "posted" as const,
      postedEntryId: entry.id,
      postedOn: postingDate,
    }),
    entry,
  });
}

export function voidInvoice(
  invoice: Invoice,
  originalEntry: JournalEntry,
  reversalEntryId: string,
  reversalDate: string,
  periods: readonly FiscalPeriod[],
): { readonly invoice: Invoice; readonly reversalEntry: JournalEntry } {
  if (invoice.status !== "posted") {
    throw new InvalidInvoiceStateError(
      invoice.status === "voided" ? "It is already void" : invoice.status === "draft" ? "A draft has nothing to void" : "Reverse its payments first, then void it",
    );
  }
  if (invoice.amountPaid.minorUnits > 0n || activeSettlements(invoice).length > 0) {
    throw new InvalidInvoiceStateError(
      "Cannot void an invoice that already has payments applied",
    );
  }
  if (invoice.postedEntryId !== originalEntry.id) {
    throw new InvalidInvoiceStateError(
      `Original entry "${originalEntry.id}" does not match postedEntryId "${invoice.postedEntryId ?? "none"}"`,
    );
  }
  if (
    originalEntry.tenantId !== invoice.tenantId ||
    originalEntry.companyId !== invoice.companyId
  ) {
    throw new InvalidInvoiceStateError(
      "Original journal entry tenant/company does not match invoice",
    );
  }

  assertOpenPeriod(reversalDate, periods);
  if (reversalDate < originalEntry.entryDate) {
    throw new InvalidInvoiceError(
      `It was posted on ${originalEntry.entryDate}, so it cannot be voided on ${reversalDate}`,
    );
  }
  // An earlier void would leave the payment alone on the control account until it was reversed.
  const lastReversal = (invoice.settlements ?? []).reduce((last, s) => (s.reversedOn !== undefined && s.reversedOn > last ? s.reversedOn : last), "");
  if (reversalDate < lastReversal) {
    throw new InvalidInvoiceError(
      `Its payment was reversed on ${lastReversal}, so it cannot be voided on ${reversalDate}`,
    );
  }
  const reversalEntry = reverseJournalEntry(originalEntry, reversalEntryId, reversalDate);

  return Object.freeze({
    invoice: Object.freeze({
      ...invoice,
      status: "voided" as const,
      reversalEntryId: reversalEntry.id,
      voidedOn: reversalDate,
    }),
    reversalEntry,
  });
}

export function applyPayment(
  invoice: Invoice,
  payment: Payment,
  accounts: PostingAccounts,
  periods: readonly FiscalPeriod[],
  entryId: string,
): { readonly invoice: Invoice; readonly entry: JournalEntry } {
  if (invoice.status !== "posted" && invoice.status !== "partially_paid") {
    throw new InvalidInvoiceStateError(
      invoice.status === "paid" ? "It is already paid in full" : `A ${invoice.status === "voided" ? "void" : invoice.status} document cannot be paid`,
    );
  }
  if (payment.invoiceId !== invoice.id) {
    throw new InvalidInvoiceError(
      `Payment invoiceId "${payment.invoiceId}" does not match "${invoice.id}"`,
    );
  }
  assertOpenPeriod(payment.paymentDate, periods);
  if (precedesPosting(invoice, payment.paymentDate)) {
    throw new InvalidInvoiceError(
      `The payment date ${payment.paymentDate} is before the date the invoice was posted`,
    );
  }

  if (
    payment.amount.currency !== invoice.currency ||
    payment.amount.scale !== invoice.scale
  ) {
    throw new CurrencyMismatchError(
      `Payment currency ${payment.amount.currency} (scale ${payment.amount.scale}) must match invoice ${invoice.currency} (scale ${invoice.scale})`,
    );
  }
  if (payment.amount.minorUnits <= 0n) {
    throw new InvalidInvoiceError("Payment amount must be strictly positive");
  }

  const totals = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale);
  const remaining = subtractMoney(totals.grandTotal, invoice.amountPaid);
  if (payment.amount.minorUnits > remaining.minorUnits) {
    throw new OverpaymentError(
      "The payment is more than what is left to pay",
    );
  }

  const newAmountPaid = addMoney(invoice.amountPaid, payment.amount);
  const newStatus: InvoiceStatus =
    newAmountPaid.minorUnits === totals.grandTotal.minorUnits
      ? "paid"
      : "partially_paid";

  const zero = createMoney(0n, invoice.currency, invoice.scale);
  const settlementLines: LedgerLine[] =
    invoice.direction === "customer_invoice"
      ? [
          {
            accountId: payment.cashAccountId,
            debit: payment.amount,
            credit: zero,
            memo: "Payment",
          },
          {
            accountId: accounts.arAccountId,
            debit: zero,
            credit: payment.amount,
            memo: "Customer payment",
          },
        ]
      : [
          {
            accountId: accounts.apAccountId,
            debit: payment.amount,
            credit: zero,
            memo: "Supplier payment",
          },
          {
            accountId: payment.cashAccountId,
            debit: zero,
            credit: payment.amount,
            memo: "Payment",
          },
        ];

  const entry = validateAndPostEntry({
    id: entryId,
    tenantId: invoice.tenantId,
    companyId: invoice.companyId,
    currency: invoice.currency,
    lines: settlementLines,
    entryDate: payment.paymentDate,
  });

  return Object.freeze({
    invoice: Object.freeze({
      ...invoice,
      status: newStatus,
      amountPaid: newAmountPaid,
      settlements: [
        ...(invoice.settlements ?? []),
        { entryId: entry.id, date: entry.entryDate, amount: payment.amount },
      ],
    }),
    entry,
  });
}

/** Advance payments are unsupported: a settlement dated before posting would break as-of balances. */
export function precedesPosting(invoice: Invoice, date: string): boolean {
  return date < (invoice.postedOn ?? invoice.issueDate);
}

export function activeSettlements(invoice: Invoice): readonly InvoiceSettlement[] {
  return (invoice.settlements ?? []).filter((s) => s.reversedOn === undefined);
}

function sumSettlements(settlements: readonly InvoiceSettlement[]): bigint {
  return settlements.reduce((acc, s) => acc + s.amount.minorUnits, 0n);
}

/** Payments with no settlement record: their date is unknown and they count as paid at every date. */
export function unexplainedPaid(invoice: Invoice): bigint {
  return invoice.amountPaid.minorUnits - sumSettlements(activeSettlements(invoice));
}

export function openAmountAsOf(invoice: Invoice, date: string): Money {
  const zero = createMoney(0n, invoice.currency, invoice.scale);
  if (invoice.status === "draft" || (invoice.postedOn ?? invoice.issueDate) > date) {
    return zero;
  }
  if (invoice.voidedOn !== undefined ? invoice.voidedOn <= date : invoice.status === "voided") {
    return zero;
  }
  const grandTotal = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale).grandTotal;
  const settledByDate = (invoice.settlements ?? []).filter(
    (s) => s.date <= date && !(s.reversedOn !== undefined && s.reversedOn <= date),
  );
  return createMoney(
    grandTotal.minorUnits - unexplainedPaid(invoice) - sumSettlements(settledByDate),
    invoice.currency,
    invoice.scale,
  );
}

export function computeTrialBalance(entries: readonly JournalEntry[]): TrialBalance {
  const map = new Map<string, { debitTotal: bigint; creditTotal: bigint }>();
  let totalDebits = 0n;
  let totalCredits = 0n;
  let expectedCurrency: CurrencyCode | undefined;
  let expectedScale: number | undefined;

  for (const entry of entries) {
    if (expectedCurrency === undefined) {
      expectedCurrency = entry.currency;
    } else if (entry.currency !== expectedCurrency) {
      throw new CurrencyMismatchError(
        `Trial balance cannot mix currencies (${expectedCurrency} vs ${entry.currency})`,
      );
    }

    for (const line of entry.lines) {
      if (expectedScale === undefined) {
        expectedScale = line.debit.scale;
      } else if (
        line.debit.scale !== expectedScale ||
        line.credit.scale !== expectedScale
      ) {
        throw new CurrencyMismatchError(
          `Trial balance cannot mix scales (${expectedScale} vs ${line.debit.scale}/${line.credit.scale})`,
        );
      }

      const current = map.get(line.accountId) ?? { debitTotal: 0n, creditTotal: 0n };
      const debitTotal = current.debitTotal + line.debit.minorUnits;
      const creditTotal = current.creditTotal + line.credit.minorUnits;
      map.set(line.accountId, { debitTotal, creditTotal });
      totalDebits += line.debit.minorUnits;
      totalCredits += line.credit.minorUnits;
    }
  }

  const accounts: AccountBalance[] = [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([accountId, sums]) =>
      Object.freeze({
        accountId,
        debitTotal: sums.debitTotal,
        creditTotal: sums.creditTotal,
        netDebitMinusCredit: sums.debitTotal - sums.creditTotal,
      }),
    );

  return Object.freeze({
    accounts: Object.freeze(accounts),
    totalDebits,
    totalCredits,
    isBalanced: totalDebits === totalCredits,
  });
}

/* -------------------------------------------------------------------------- */
/* 2.6 Declarative Zenblock Definition                                        */
/* -------------------------------------------------------------------------- */

export const ACCOUNTING_INVOICE_ZENBLOCK: ZenblockDefinition = {
  name: "accounting_invoice",
  version: "1.0.0",
  schema: z.object({
    partyId: z.string().min(1),
    currency: z.string().regex(/^[A-Z]{3}$/),
    issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    direction: z.enum(["customer_invoice", "vendor_bill"]),
    totalMinor: z.string().regex(/^\d+$/),
  }),
  permissions: ["read", "simulate", "propose", "audit"],
};

export * from "./bank-reconciliation.js";
export * from "./multi-currency-fx.js";
