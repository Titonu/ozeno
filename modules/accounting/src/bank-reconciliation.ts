/**
 * @ozeno/accounting/bank-reconciliation — P1 Slice 2 (AGPLv3)
 *
 * Contract source of truth: specs/bank-reconciliation.spec.md
 * Invariants: Zero floating-point math, deterministic CSV ingestion & deduplication,
 * 1:many batch + bank-fee variance balanced ledger posting, AI SAVEPOINT proposal staging,
 * immutable reversal-based unreconciliation, fail-closed fiscal period locks.
 */

import { createHash } from "node:crypto";
import {
  addMoney,
  createMoney,
  CurrencyMismatchError,
  InvalidMoneyError,
  parseMoney,
  reverseJournalEntry,
  runInSavepointSandbox,
  subtractMoney,
  validateAndPostEntry,
  type CurrencyCode,
  type ExecutionMode,
  type JournalEntry,
  type LedgerLine,
  type Money,
  type SandboxResult,
  type ZenblockDefinition,
} from "@ozeno/kernel";
import { z } from "zod";
import {
  computeInvoiceTotals,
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

export class BankStatementError extends Error {
  constructor(message = "Invalid bank statement or CSV line") {
    super(message);
    this.name = "BankStatementError";
  }
}

export class StatementBalanceError extends Error {
  constructor(message = "Opening balance + statement lines must equal closing balance") {
    super(message);
    this.name = "StatementBalanceError";
  }
}

export class ReconciliationMismatchError extends Error {
  constructor(message = "Bank line reconciliation mismatch") {
    super(message);
    this.name = "ReconciliationMismatchError";
  }
}

export class AlreadyReconciledError extends Error {
  constructor(message = "Bank statement line is already reconciled") {
    super(message);
    this.name = "AlreadyReconciledError";
  }
}

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type BankLineStatus = "unmatched" | "reconciled";

export interface BankStatementLine {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly bankAccountId: string;
  readonly txDate: string;
  readonly amount: Money;
  readonly reference: string;
  readonly counterparty: string;
  readonly externalTxId?: string;
  readonly fingerprint: string;
  readonly status: BankLineStatus;
  readonly reconciledEntryId?: string;
  /** Invoices settled by this line; `[]` for direct bookings. Absent on legacy reconciled lines. */
  readonly reconciledInvoiceIds?: readonly string[];
}

export type UnregisteredBankStatementLine = Omit<
  BankStatementLine,
  "fingerprint" | "status" | "reconciledEntryId" | "reconciledInvoiceIds"
>;

export interface BankStatementImport {
  readonly statementId: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly bankAccountId: string;
  readonly currency: CurrencyCode;
  readonly scale: number;
  readonly openingBalance: Money;
  readonly closingBalance: Money;
  readonly lines: readonly UnregisteredBankStatementLine[];
}

export interface CsvParseOptions {
  readonly tenantId: string;
  readonly companyId: string;
  readonly bankAccountId: string;
  readonly currency: CurrencyCode;
  readonly scale: number;
}

export interface MatchCandidate {
  readonly invoiceId: string;
  readonly remainingBalance: Money;
  readonly score: number;
  readonly matchType: "exact" | "partial" | "over_tolerance";
  readonly reason: string;
}

export interface InvoiceAllocation {
  readonly invoice: Invoice;
  readonly allocatedAmount: Money;
}

export interface ReconciliationVariance {
  readonly amount: Money;
  readonly accountId: string;
  readonly memo?: string;
}

export interface BankLineProposalState extends Record<string, unknown> {
  readonly lineId: string;
  readonly status: BankLineStatus;
  readonly targetSummary: string;
}

/* -------------------------------------------------------------------------- */
/* Internal Helpers                                                           */
/* -------------------------------------------------------------------------- */

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_REGEX.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function assertOpenReconPeriod(
  postingDate: string,
  periods: readonly FiscalPeriod[],
): void {
  if (!isValidIsoDate(postingDate)) {
    throw new BankStatementError(`Invalid ISO date "${postingDate}"`);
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
      `No open fiscal period covers date "${postingDate}"`,
    );
  }
}

function parseCsvRow(line: string): readonly string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      if (current.length !== 0) {
        throw new BankStatementError(`Unexpected quote inside unquoted CSV field: "${line}"`);
      }
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }

  if (inQuotes) {
    throw new BankStatementError(`Unterminated quoted CSV field: "${line}"`);
  }
  fields.push(current);
  return fields;
}

function computeLineFingerprint(line: UnregisteredBankStatementLine): string {
  const canonical = JSON.stringify([
    line.tenantId,
    line.companyId,
    line.bankAccountId,
    line.txDate,
    line.amount.minorUnits.toString(),
    line.amount.currency,
    line.amount.scale,
    line.reference.trim(),
    line.counterparty.trim(),
  ]);
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

function externalKey(
  tenantId: string,
  companyId: string,
  bankAccountId: string,
  externalTxId: string,
): string {
  return `${tenantId}|${companyId}|${bankAccountId}|${externalTxId}`;
}

/* -------------------------------------------------------------------------- */
/* Operations                                                                 */
/* -------------------------------------------------------------------------- */

export function parseBankStatementCsv(
  csv: string,
  options: CsvParseOptions,
): readonly UnregisteredBankStatementLine[] {
  if (
    options.tenantId.trim().length === 0 ||
    options.companyId.trim().length === 0 ||
    options.bankAccountId.trim().length === 0
  ) {
    throw new BankStatementError(
      "CSV parse options require non-empty tenantId, companyId, and bankAccountId",
    );
  }

  const rawLines = csv
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((row) => row.trim().length > 0);

  if (rawLines.length < 2) {
    throw new BankStatementError("CSV statement must include a header row and at least one data row");
  }

  const headers = parseCsvRow(rawLines[0]!).map((h) => h.trim());
  const dateIdx = headers.indexOf("txDate");
  const amountIdx = headers.indexOf("amount");
  const refIdx = headers.indexOf("reference");
  const partyIdx = headers.indexOf("counterparty");
  const extIdx = headers.indexOf("externalTxId");

  if (dateIdx < 0 || amountIdx < 0 || refIdx < 0 || partyIdx < 0) {
    throw new BankStatementError(
      "CSV header must include txDate, amount, reference, and counterparty columns",
    );
  }

  const parsed: UnregisteredBankStatementLine[] = [];
  for (let rowNum = 1; rowNum < rawLines.length; rowNum++) {
    const cols = parseCsvRow(rawLines[rowNum]!);
    if (cols.length !== headers.length) {
      throw new BankStatementError(
        `CSV row ${rowNum} has ${cols.length} columns; expected ${headers.length}`,
      );
    }

    const txDate = (cols[dateIdx] ?? "").trim();
    if (!isValidIsoDate(txDate)) {
      throw new BankStatementError(`CSV row ${rowNum} has invalid ISO date "${txDate}"`);
    }

    const rawAmount = (cols[amountIdx] ?? "").trim();
    let amount: Money;
    try {
      amount = parseMoney(rawAmount, options.currency, options.scale);
    } catch (error) {
      if (error instanceof InvalidMoneyError) {
        throw new BankStatementError(`CSV row ${rowNum} has invalid amount "${rawAmount}"`);
      }
      throw error;
    }

    if (amount.minorUnits === 0n) {
      throw new BankStatementError(`CSV row ${rowNum} cannot have zero amount`);
    }

    const reference = (cols[refIdx] ?? "").trim();
    const counterparty = (cols[partyIdx] ?? "").trim();
    const extId = extIdx >= 0 ? (cols[extIdx] ?? "").trim() : "";

    const baseLine: UnregisteredBankStatementLine = {
      id: extId.length > 0 ? extId : `csv-row-${rowNum}`,
      tenantId: options.tenantId,
      companyId: options.companyId,
      bankAccountId: options.bankAccountId,
      txDate,
      amount,
      reference,
      counterparty,
      ...(extId.length > 0 ? { externalTxId: extId } : {}),
    };
    parsed.push(Object.freeze(baseLine));
  }

  return Object.freeze(parsed);
}

export function ingestBankStatement(
  existingLines: readonly BankStatementLine[],
  statement: BankStatementImport,
): {
  readonly lines: readonly BankStatementLine[];
  readonly addedCount: number;
  readonly skippedDuplicates: number;
} {
  if (
    statement.openingBalance.currency !== statement.currency ||
    statement.openingBalance.scale !== statement.scale ||
    statement.closingBalance.currency !== statement.currency ||
    statement.closingBalance.scale !== statement.scale
  ) {
    throw new CurrencyMismatchError(
      `Statement opening/closing balances must match ${statement.currency} (scale ${statement.scale})`,
    );
  }

  let runningMinor = statement.openingBalance.minorUnits;
  for (const line of statement.lines) {
    if (
      line.tenantId !== statement.tenantId ||
      line.companyId !== statement.companyId ||
      line.bankAccountId !== statement.bankAccountId
    ) {
      throw new BankStatementError(
        `Statement line "${line.id}" scope does not match statement tenant/company/bankAccount`,
      );
    }
    if (line.id.trim().length === 0) {
      throw new BankStatementError("Statement line id must be non-empty");
    }
    if (!isValidIsoDate(line.txDate)) {
      throw new BankStatementError(`Statement line "${line.id}" has invalid date "${line.txDate}"`);
    }
    if (
      line.amount.currency !== statement.currency ||
      line.amount.scale !== statement.scale
    ) {
      throw new CurrencyMismatchError(
        `Statement line "${line.id}" currency/scale mismatch`,
      );
    }
    if (line.amount.minorUnits === 0n) {
      throw new BankStatementError(`Statement line "${line.id}" cannot have zero amount`);
    }
    runningMinor += line.amount.minorUnits;
  }

  if (runningMinor !== statement.closingBalance.minorUnits) {
    throw new StatementBalanceError(
      `Expected closing balance ${statement.closingBalance.minorUnits}, computed ${runningMinor}`,
    );
  }

  const seenExternalIds = new Set<string>();
  const seenFingerprints = new Set<string>();

  for (const existing of existingLines) {
    seenFingerprints.add(existing.fingerprint);
    if (existing.externalTxId && existing.externalTxId.trim().length > 0) {
      seenExternalIds.add(
        externalKey(
          existing.tenantId,
          existing.companyId,
          existing.bankAccountId,
          existing.externalTxId.trim(),
        ),
      );
    }
  }

  const merged: BankStatementLine[] = [...existingLines];
  let addedCount = 0;
  let skippedDuplicates = 0;

  for (const incoming of statement.lines) {
    const fingerprint = computeLineFingerprint(incoming);
    const trimmedExt = incoming.externalTxId?.trim();

    if (trimmedExt && trimmedExt.length > 0) {
      const key = externalKey(
        incoming.tenantId,
        incoming.companyId,
        incoming.bankAccountId,
        trimmedExt,
      );
      if (seenExternalIds.has(key)) {
        skippedDuplicates++;
        continue;
      }
      seenExternalIds.add(key);
    } else {
      if (seenFingerprints.has(fingerprint)) {
        skippedDuplicates++;
        continue;
      }
      seenFingerprints.add(fingerprint);
    }

    merged.push(
      Object.freeze({
        ...incoming,
        fingerprint,
        status: "unmatched" as const,
      }),
    );
    addedCount++;
  }

  return Object.freeze({
    lines: Object.freeze(merged),
    addedCount,
    skippedDuplicates,
  });
}

export function suggestBankMatches(
  line: BankStatementLine,
  invoices: readonly Invoice[],
): readonly MatchCandidate[] {
  if (line.status === "reconciled" || line.amount.minorUnits === 0n) {
    return Object.freeze([]);
  }

  const expectedDirection =
    line.amount.minorUnits > 0n ? "customer_invoice" : "vendor_bill";
  const absAmount =
    line.amount.minorUnits > 0n ? line.amount.minorUnits : -line.amount.minorUnits;
  const refLower = line.reference.toLowerCase();

  const candidates: MatchCandidate[] = [];

  for (const invoice of invoices) {
    if (invoice.status !== "posted" && invoice.status !== "partially_paid") {
      continue;
    }
    if (
      invoice.tenantId !== line.tenantId ||
      invoice.companyId !== line.companyId ||
      invoice.direction !== expectedDirection ||
      invoice.currency !== line.amount.currency ||
      invoice.scale !== line.amount.scale
    ) {
      continue;
    }

    const totals = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale);
    const remaining = subtractMoney(totals.grandTotal, invoice.amountPaid);
    if (remaining.minorUnits <= 0n) {
      continue;
    }

    let matchType: MatchCandidate["matchType"];
    let score: number;
    let reason: string;

    if (absAmount === remaining.minorUnits) {
      matchType = "exact";
      score = 100;
      reason = "Exact remaining balance match";
    } else if (absAmount < remaining.minorUnits) {
      matchType = "partial";
      score = 70;
      reason = "Partial settlement candidate";
    } else {
      matchType = "over_tolerance";
      score = 40;
      reason = "Bank line exceeds invoice remaining balance";
    }

    if (refLower.includes(invoice.id.toLowerCase())) {
      score += 10;
      reason = `${reason} + reference match`;
    }

    candidates.push(
      Object.freeze({
        invoiceId: invoice.id,
        remainingBalance: remaining,
        score,
        matchType,
        reason,
      }),
    );
  }

  candidates.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.invoiceId < b.invoiceId ? -1 : a.invoiceId > b.invoiceId ? 1 : 0,
  );

  return Object.freeze(candidates);
}

export function reconcileBankLineToInvoices(
  line: BankStatementLine,
  allocations: readonly InvoiceAllocation[],
  accounts: PostingAccounts,
  periods: readonly FiscalPeriod[],
  entryId: string,
  variance?: ReconciliationVariance,
): {
  readonly line: BankStatementLine;
  readonly invoices: readonly Invoice[];
  readonly entry: JournalEntry;
} {
  if (line.status === "reconciled") {
    throw new AlreadyReconciledError(`Bank line "${line.id}" is already reconciled`);
  }
  if (line.amount.minorUnits === 0n) {
    throw new BankStatementError(`Bank line "${line.id}" cannot have zero amount`);
  }
  if (allocations.length === 0) {
    throw new ReconciliationMismatchError("At least one invoice allocation is required");
  }

  assertOpenReconPeriod(line.txDate, periods);

  const isInflow = line.amount.minorUnits > 0n;
  const expectedDirection = isInflow ? "customer_invoice" : "vendor_bill";
  const currency = line.amount.currency;
  const scale = line.amount.scale;
  const zero = createMoney(0n, currency, scale);

  if (variance !== undefined) {
    if (variance.amount.currency !== currency || variance.amount.scale !== scale) {
      throw new CurrencyMismatchError(
        `Variance currency/scale must match bank line ${currency} (scale ${scale})`,
      );
    }
    if (variance.accountId.trim().length === 0) {
      throw new ReconciliationMismatchError("Variance accountId must be non-empty");
    }
  }

  const seenInvoiceIds = new Set<string>();
  let totalAllocatedMinor = 0n;
  const updatedInvoices: Invoice[] = [];

  for (const alloc of allocations) {
    const { invoice, allocatedAmount } = alloc;
    if (seenInvoiceIds.has(invoice.id)) {
      throw new ReconciliationMismatchError(
        `Duplicate invoice allocation for "${invoice.id}"`,
      );
    }
    seenInvoiceIds.add(invoice.id);

    if (invoice.status !== "posted" && invoice.status !== "partially_paid") {
      throw new InvalidInvoiceStateError(
        `Cannot reconcile invoice "${invoice.id}" in status "${invoice.status}"`,
      );
    }
    if (invoice.tenantId !== line.tenantId || invoice.companyId !== line.companyId) {
      throw new ReconciliationMismatchError(
        `Invoice "${invoice.id}" tenant/company does not match bank line "${line.id}"`,
      );
    }
    if (invoice.direction !== expectedDirection) {
      throw new ReconciliationMismatchError(
        `Invoice "${invoice.id}" direction "${invoice.direction}" does not match bank line flow`,
      );
    }
    if (
      invoice.currency !== currency ||
      invoice.scale !== scale ||
      allocatedAmount.currency !== currency ||
      allocatedAmount.scale !== scale
    ) {
      throw new CurrencyMismatchError(
        `Invoice "${invoice.id}" and allocation must match bank line currency ${currency} (scale ${scale})`,
      );
    }
    if (allocatedAmount.minorUnits <= 0n) {
      throw new ReconciliationMismatchError(
        `Allocated amount for invoice "${invoice.id}" must be strictly positive`,
      );
    }

    if (precedesPosting(invoice, line.txDate)) {
      throw new ReconciliationMismatchError(
        `Bank line date "${line.txDate}" cannot precede posting of invoice "${invoice.id}"`,
      );
    }

    const totals = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale);
    const remaining = subtractMoney(totals.grandTotal, invoice.amountPaid);
    if (allocatedAmount.minorUnits > remaining.minorUnits) {
      throw new OverpaymentError(
        `Allocation (${allocatedAmount.minorUnits}) exceeds remaining balance (${remaining.minorUnits}) for invoice "${invoice.id}"`,
      );
    }

    const newAmountPaid = addMoney(invoice.amountPaid, allocatedAmount);
    const newStatus: InvoiceStatus =
      newAmountPaid.minorUnits === totals.grandTotal.minorUnits
        ? "paid"
        : "partially_paid";

    updatedInvoices.push(
      Object.freeze({
        ...invoice,
        amountPaid: newAmountPaid,
        status: newStatus,
      }),
    );
    totalAllocatedMinor += allocatedAmount.minorUnits;
  }

  const varianceMinor = variance ? variance.amount.minorUnits : 0n;
  const journalLines: LedgerLine[] = [];

  if (isInflow) {
    if (line.amount.minorUnits + varianceMinor !== totalAllocatedMinor) {
      throw new ReconciliationMismatchError(
        `Inflow (${line.amount.minorUnits}) + variance (${varianceMinor}) must equal allocated total (${totalAllocatedMinor})`,
      );
    }

    journalLines.push({
      accountId: line.bankAccountId,
      debit: line.amount,
      credit: zero,
      memo: `Bank receipt ${line.reference}`,
    });

    if (variance && varianceMinor > 0n) {
      journalLines.push({
        accountId: variance.accountId,
        debit: createMoney(varianceMinor, currency, scale),
        credit: zero,
        memo: variance.memo ?? `Bank fee / variance for ${line.id}`,
      });
    } else if (variance && varianceMinor < 0n) {
      journalLines.push({
        accountId: variance.accountId,
        debit: zero,
        credit: createMoney(-varianceMinor, currency, scale),
        memo: variance.memo ?? `Rounding / credit variance for ${line.id}`,
      });
    }

    for (const alloc of allocations) {
      journalLines.push({
        accountId: accounts.arAccountId,
        debit: zero,
        credit: alloc.allocatedAmount,
        memo: `Reconcile ${alloc.invoice.id} via ${line.id}`,
      });
    }
  } else {
    const absOutflow = -line.amount.minorUnits;
    if (totalAllocatedMinor + varianceMinor !== absOutflow) {
      throw new ReconciliationMismatchError(
        `Allocated total (${totalAllocatedMinor}) + variance (${varianceMinor}) must equal outflow (${absOutflow})`,
      );
    }

    for (const alloc of allocations) {
      journalLines.push({
        accountId: accounts.apAccountId,
        debit: alloc.allocatedAmount,
        credit: zero,
        memo: `Reconcile ${alloc.invoice.id} via ${line.id}`,
      });
    }

    if (variance && varianceMinor > 0n) {
      journalLines.push({
        accountId: variance.accountId,
        debit: createMoney(varianceMinor, currency, scale),
        credit: zero,
        memo: variance.memo ?? `Wire fee / variance for ${line.id}`,
      });
    } else if (variance && varianceMinor < 0n) {
      journalLines.push({
        accountId: variance.accountId,
        debit: zero,
        credit: createMoney(-varianceMinor, currency, scale),
        memo: variance.memo ?? `Discount / rebate variance for ${line.id}`,
      });
    }

    journalLines.push({
      accountId: line.bankAccountId,
      debit: zero,
      credit: createMoney(absOutflow, currency, scale),
      memo: `Bank payment ${line.reference}`,
    });
  }

  const entry = validateAndPostEntry({
    id: entryId,
    tenantId: line.tenantId,
    companyId: line.companyId,
    currency,
    lines: journalLines,
    entryDate: line.txDate,
  });

  const settledInvoices = updatedInvoices.map((invoice, idx) =>
    Object.freeze({
      ...invoice,
      settlements: [
        ...(invoice.settlements ?? []),
        {
          entryId: entry.id,
          date: entry.entryDate,
          amount: allocations[idx]!.allocatedAmount,
        },
      ],
    }),
  );

  return Object.freeze({
    line: Object.freeze({
      ...line,
      status: "reconciled" as const,
      reconciledEntryId: entry.id,
      reconciledInvoiceIds: Object.freeze(allocations.map((alloc) => alloc.invoice.id)),
    }),
    invoices: Object.freeze(settledInvoices),
    entry,
  });
}

export function reconcileBankLineDirect(
  line: BankStatementLine,
  counterpartAccountId: string,
  periods: readonly FiscalPeriod[],
  entryId: string,
  memo?: string,
): {
  readonly line: BankStatementLine;
  readonly entry: JournalEntry;
} {
  if (line.status === "reconciled") {
    throw new AlreadyReconciledError(`Bank line "${line.id}" is already reconciled`);
  }
  if (line.amount.minorUnits === 0n) {
    throw new BankStatementError(`Bank line "${line.id}" cannot have zero amount`);
  }
  if (counterpartAccountId.trim().length === 0) {
    throw new ReconciliationMismatchError("counterpartAccountId must be non-empty");
  }

  assertOpenReconPeriod(line.txDate, periods);

  const currency = line.amount.currency;
  const scale = line.amount.scale;
  const zero = createMoney(0n, currency, scale);
  const absAmount = createMoney(
    line.amount.minorUnits > 0n ? line.amount.minorUnits : -line.amount.minorUnits,
    currency,
    scale,
  );
  const lineMemo = memo ?? `Direct bank booking ${line.reference}`;

  const journalLines: LedgerLine[] =
    line.amount.minorUnits > 0n
      ? [
          {
            accountId: line.bankAccountId,
            debit: absAmount,
            credit: zero,
            memo: lineMemo,
          },
          {
            accountId: counterpartAccountId.trim(),
            debit: zero,
            credit: absAmount,
            memo: lineMemo,
          },
        ]
      : [
          {
            accountId: counterpartAccountId.trim(),
            debit: absAmount,
            credit: zero,
            memo: lineMemo,
          },
          {
            accountId: line.bankAccountId,
            debit: zero,
            credit: absAmount,
            memo: lineMemo,
          },
        ];

  const entry = validateAndPostEntry({
    id: entryId,
    tenantId: line.tenantId,
    companyId: line.companyId,
    currency,
    lines: journalLines,
    entryDate: line.txDate,
  });

  return Object.freeze({
    line: Object.freeze({
      ...line,
      status: "reconciled" as const,
      reconciledEntryId: entry.id,
      reconciledInvoiceIds: Object.freeze([]),
    }),
    entry,
  });
}

export function unreconcileBankLine(
  line: BankStatementLine,
  originalEntry: JournalEntry,
  reversalEntryId: string,
  periods: readonly FiscalPeriod[],
  reversalDate: string,
  invoices: readonly Invoice[],
): {
  readonly line: BankStatementLine;
  readonly invoices: readonly Invoice[];
  readonly reversalEntry: JournalEntry;
} {
  if (line.status !== "reconciled" || !line.reconciledEntryId) {
    throw new AlreadyReconciledError(`Bank line "${line.id}" is not reconciled`);
  }
  if (
    originalEntry.id !== line.reconciledEntryId ||
    originalEntry.tenantId !== line.tenantId ||
    originalEntry.companyId !== line.companyId
  ) {
    throw new ReconciliationMismatchError(
      `Original entry "${originalEntry.id}" does not match reconciled bank line "${line.id}"`,
    );
  }
  if (line.reconciledInvoiceIds === undefined) {
    throw new BankStatementError(
      `Bank line "${line.id}" has no invoice links and cannot be unreconciled safely`,
    );
  }

  assertOpenReconPeriod(reversalDate, periods);
  if (reversalDate < originalEntry.entryDate) {
    throw new BankStatementError(
      `Reversal date "${reversalDate}" cannot precede entry date "${originalEntry.entryDate}"`,
    );
  }

  const linkedIds = line.reconciledInvoiceIds;
  const providedIds = invoices.map((invoice) => invoice.id);
  if (
    new Set(providedIds).size !== providedIds.length ||
    providedIds.length !== linkedIds.length ||
    linkedIds.some((id) => !providedIds.includes(id))
  ) {
    throw new BankStatementError(
      `Invoices for bank line "${line.id}" must match its linked invoices exactly`,
    );
  }

  const restored = invoices.map((invoice) => {
    if (invoice.tenantId !== line.tenantId || invoice.companyId !== line.companyId) {
      throw new BankStatementError(
        `Invoice "${invoice.id}" tenant/company does not match bank line "${line.id}"`,
      );
    }
    const settlement = (invoice.settlements ?? []).find(
      (s) => s.entryId === originalEntry.id && s.reversedOn === undefined,
    );
    if (settlement === undefined) {
      throw new BankStatementError(
        `Invoice "${invoice.id}" has no active settlement from entry "${originalEntry.id}"`,
      );
    }
    const newAmountPaid = subtractMoney(invoice.amountPaid, settlement.amount);
    if (newAmountPaid.minorUnits < 0n) {
      throw new BankStatementError(
        `Reversal exceeds amountPaid on invoice "${invoice.id}"`,
      );
    }
    return Object.freeze({
      ...invoice,
      amountPaid: newAmountPaid,
      status: newAmountPaid.minorUnits === 0n ? ("posted" as const) : ("partially_paid" as const),
      settlements: (invoice.settlements ?? []).map((s) =>
        s === settlement ? Object.freeze({ ...s, reversedOn: reversalDate }) : s,
      ),
    });
  });

  const reversalEntry = reverseJournalEntry(originalEntry, reversalEntryId, reversalDate);
  const { reconciledEntryId: _removed, reconciledInvoiceIds: _linked, ...rest } = line;

  return Object.freeze({
    line: Object.freeze({
      ...rest,
      status: "unmatched" as const,
    }),
    invoices: Object.freeze(restored),
    reversalEntry,
  });
}

export function stageBankReconciliationProposal(
  line: BankStatementLine,
  mode: ExecutionMode,
  actorId: string,
  targetSummary: string,
): SandboxResult<BankLineProposalState> {
  if (line.status === "reconciled") {
    throw new AlreadyReconciledError(`Bank line "${line.id}" is already reconciled`);
  }

  const initial: BankLineProposalState = {
    lineId: line.id,
    status: line.status,
    targetSummary: "",
  };

  return runInSavepointSandbox(initial, mode, actorId, (draft) => ({
    ...draft,
    status: "reconciled",
    targetSummary,
  }));
}

/* -------------------------------------------------------------------------- */
/* Declarative Zenblock Definition                                            */
/* -------------------------------------------------------------------------- */

export const ACCOUNTING_BANK_RECON_ZENBLOCK: ZenblockDefinition = {
  name: "accounting_bank_reconciliation",
  version: "1.0.0",
  schema: z.object({
    bankAccountId: z.string().min(1),
    txDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    currency: z.string().regex(/^[A-Z]{3}$/),
    amountMinor: z.string().regex(/^-?\d+$/),
    reference: z.string(),
  }),
  permissions: ["read", "simulate", "propose", "audit"],
};
