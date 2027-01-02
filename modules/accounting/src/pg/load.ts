import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { companies, fiscalPeriods, groupRows, journalEntries, loadJournalEntry, toMinorUnits, type OzenoDb } from "@ozeno/kernel/db";
import { createMoney, trimDecimalZeros, toRateString, type CurrencyCode, type JournalEntry, type SecurityContext } from "@ozeno/kernel";
import type {
  BankStatementLine,
  DocumentDirection,
  ExchangeRate,
  FiscalPeriod,
  ForeignInvoicePosition,
  ForeignSettlementRecord,
  Invoice,
  InvoiceLine,
  InvoiceSettlement,
  InvoiceStatus,
  PostingAccounts,
} from "../index.js";
import { bankStatementLines, exchangeRates, invoiceLines, invoices, postingSettings, settlements } from "./tables.js";
import { SubledgerError } from "./errors.js";
import { RecordNotFoundError, WorkspaceNotFoundError } from "@ozeno/kernel/db";

export type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

export interface Ledger {
  readonly functionalCurrency: CurrencyCode;
  readonly scale: number;
}

export interface PostingSettingsView {
  readonly accounts: PostingAccounts;
  readonly fxGainAccountId: string | undefined;
  readonly fxLossAccountId: string | undefined;
  readonly salesAccountId: string | undefined;
  readonly openingBalanceAccountId: string | undefined;
}

/** Canonical decimal text: trailing fractional zeros removed (so "2.000000" and "2" compare equal). */
export function canonicalDecimal(text: string): string {
  return trimDecimalZeros(text);
}

export async function loadJournalEntryRequired(db: OzenoDb, ctx: Scope, entryId: string): Promise<JournalEntry> {
  const entry = await loadJournalEntry(db, ctx, entryId);
  if (entry === undefined) {
    throw new RecordNotFoundError(`Journal entry "${entryId}" not found`);
  }
  return entry;
}

export async function loadLedger(db: OzenoDb, ctx: Scope): Promise<Ledger> {
  const [row] = await db
    .select({ functionalCurrency: companies.functionalCurrency, scale: companies.scale })
    .from(companies)
    .where(and(eq(companies.tenantId, ctx.tenantId), eq(companies.companyId, ctx.companyId)));
  if (row === undefined) {
    throw new WorkspaceNotFoundError();
  }
  return { functionalCurrency: row.functionalCurrency as CurrencyCode, scale: row.scale };
}

export async function loadPostingSettings(db: OzenoDb, ctx: Scope): Promise<PostingSettingsView> {
  const settings = await findPostingSettings(db, ctx);
  if (settings === undefined) {
    throw new SubledgerError("Posting settings have not been saved for this company");
  }
  return settings;
}

export async function findPostingSettings(db: OzenoDb, ctx: Scope): Promise<PostingSettingsView | undefined> {
  const [row] = await db
    .select()
    .from(postingSettings)
    .where(and(eq(postingSettings.tenantId, ctx.tenantId), eq(postingSettings.companyId, ctx.companyId)));
  if (row === undefined) {
    return undefined;
  }
  return {
    accounts: {
      arAccountId: row.arAccountId,
      apAccountId: row.apAccountId,
      taxPayableAccountId: row.taxPayableAccountId,
      taxReceivableAccountId: row.taxReceivableAccountId,
    },
    fxGainAccountId: row.fxGainAccountId ?? undefined,
    fxLossAccountId: row.fxLossAccountId ?? undefined,
    salesAccountId: row.salesAccountId ?? undefined,
    openingBalanceAccountId: row.openingBalanceAccountId ?? undefined,
  };
}

export async function loadPeriods(db: OzenoDb, ctx: Scope): Promise<readonly FiscalPeriod[]> {
  const rows = await db
    .select()
    .from(fiscalPeriods)
    .where(and(eq(fiscalPeriods.tenantId, ctx.tenantId), eq(fiscalPeriods.companyId, ctx.companyId)))
    .orderBy(asc(fiscalPeriods.startDate));
  return rows.map((row) => ({
    id: row.id,
    startDate: row.startDate,
    endDate: row.endDate,
    status: row.status === "closed" ? "closed" : "open",
  }));
}

export async function loadExchangeRate(db: OzenoDb, ctx: Scope, id: string): Promise<ExchangeRate> {
  const [row] = await db
    .select()
    .from(exchangeRates)
    .where(
      and(
        eq(exchangeRates.tenantId, ctx.tenantId),
        eq(exchangeRates.companyId, ctx.companyId),
        eq(exchangeRates.id, id),
      ),
    );
  if (row === undefined) {
    throw new RecordNotFoundError(`Exchange rate "${id}" not found`);
  }
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    baseCurrency: row.baseCurrency as CurrencyCode,
    quoteCurrency: row.quoteCurrency as CurrencyCode,
    rate: toRateString(row.rate),
    effectiveDate: row.effectiveDate,
    source: row.source,
  };
}

type InvoiceRow = typeof invoices.$inferSelect;
type LineRow = typeof invoiceLines.$inferSelect;
type SettlementRow = typeof settlements.$inferSelect;

function derivedStatus(row: InvoiceRow, paid: bigint, grand: bigint): InvoiceStatus {
  if (row.status === "draft") {
    return "draft";
  }
  if (row.status === "voided") {
    return "voided";
  }
  if (paid === 0n) {
    return "posted";
  }
  return paid >= grand ? "paid" : "partially_paid";
}

/** Without ids, every invoice: a list of ids would reach PostgreSQL's limit of 65,535 parameters. */
async function loadRows(db: OzenoDb, ctx: Scope, ids?: readonly string[]) {
  if (ids?.length === 0) {
    return { rows: [] as InvoiceRow[], lines: [] as LineRow[], settled: [] as { row: SettlementRow; number: bigint }[] };
  }
  const rows = await db
    .select()
    .from(invoices)
    .where(
      and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.companyId, ctx.companyId), ids && inArray(invoices.id, [...ids])),
    )
    .orderBy(asc(invoices.id));
  const lines = await db
    .select()
    .from(invoiceLines)
    .where(
      and(
        eq(invoiceLines.tenantId, ctx.tenantId),
        eq(invoiceLines.companyId, ctx.companyId),
        ids && inArray(invoiceLines.invoiceId, [...ids]),
      ),
    )
    .orderBy(asc(invoiceLines.invoiceId), asc(invoiceLines.lineNo));
  const settlementRows = await db
    .select()
    .from(settlements)
    .where(
      and(
        eq(settlements.tenantId, ctx.tenantId),
        eq(settlements.companyId, ctx.companyId),
        ids && inArray(settlements.invoiceId, [...ids]),
      ),
    );
  // The entry's number decides the order, and every settlement has its entry. The numbers come in one read:
  // for a few invoices by the entries' ids, and for the whole company all of them, as a list of ids would
  // reach PostgreSQL's limit of parameters.
  const entryIds = [...new Set(settlementRows.map((row) => row.entryId))];
  const entries =
    entryIds.length === 0
      ? []
      : await db
          .select({ id: journalEntries.id, number: journalEntries.number })
          .from(journalEntries)
          .where(and(eq(journalEntries.tenantId, ctx.tenantId), eq(journalEntries.companyId, ctx.companyId), ids && inArray(journalEntries.id, entryIds)));
  const numberOf = new Map(entries.map((entry) => [entry.id, entry.number]));
  const settled = settlementRows
    .map((row) => ({ row, number: numberOf.get(row.entryId) ?? 0n }))
    .sort((a, b) => (a.number < b.number ? -1 : a.number > b.number ? 1 : 0));
  return { rows, lines, settled };
}

function buildInvoice(row: InvoiceRow, lines: readonly LineRow[], settled: readonly { row: SettlementRow }[], ctx: Scope): Invoice {
  const currency = row.currency as CurrencyCode;
  const scale = row.scale;
  const invoiceLinesOut: InvoiceLine[] = lines.map((line) => ({
    description: line.description,
    quantity: canonicalDecimal(line.quantity),
    unitPrice: createMoney(toMinorUnits(line.unitPrice, scale), currency, scale),
    discountBps: line.discountBps,
    taxRateBps: line.taxRateBps,
    revenueOrExpenseAccountId: line.accountId,
  }));
  const history: InvoiceSettlement[] = settled.map(({ row: s }) => ({
    entryId: s.entryId,
    date: s.settledOn,
    amount: createMoney(toMinorUnits(s.amount, scale), currency, scale),
    ...(s.reversedOn === null ? {} : { reversedOn: s.reversedOn }),
  }));
  const paid = settled
    .filter(({ row: s }) => s.reversedOn === null)
    .reduce((acc, { row: s }) => acc + toMinorUnits(s.amount, scale), 0n);
  const grand = row.grandTotal === null ? 0n : toMinorUnits(row.grandTotal, scale);
  return {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    direction: row.direction as DocumentDirection,
    partyId: row.partyId,
    currency,
    scale,
    issueDate: row.issueDate,
    ...(row.dueDate === null ? {} : { dueDate: row.dueDate }),
    lines: invoiceLinesOut,
    status: derivedStatus(row, paid, grand),
    amountPaid: createMoney(paid, currency, scale),
    ...(row.postedEntryId === null ? {} : { postedEntryId: row.postedEntryId }),
    ...(row.reversalEntryId === null ? {} : { reversalEntryId: row.reversalEntryId }),
    ...(history.length === 0 ? {} : { settlements: history }),
    ...(row.postedOn === null ? {} : { postedOn: row.postedOn }),
    ...(row.voidedOn === null ? {} : { voidedOn: row.voidedOn }),
  };
}

/** Loads invoices with lines, settlements in posting order and derived status; ids not found are omitted. */
export async function loadInvoices(db: OzenoDb, ctx: Scope, ids: readonly string[]): Promise<readonly Invoice[]> {
  return buildInvoices(await loadRows(db, ctx, ids), ctx);
}

function buildInvoices({ rows, lines, settled }: Awaited<ReturnType<typeof loadRows>>, ctx: Scope): readonly Invoice[] {
  const linesOf = groupRows(lines, (line) => line.invoiceId);
  const settledOf = groupRows(settled, (settlement) => settlement.row.invoiceId);
  return rows.map((row) => buildInvoice(row, linesOf.get(row.id) ?? [], settledOf.get(row.id) ?? [], ctx));
}

export async function loadInvoice(db: OzenoDb, ctx: Scope, id: string): Promise<Invoice | undefined> {
  return (await loadInvoices(db, ctx, [id]))[0];
}

export async function loadRequiredInvoice(db: OzenoDb, ctx: Scope, id: string): Promise<Invoice> {
  const invoice = await loadInvoice(db, ctx, id);
  if (invoice === undefined) {
    throw new RecordNotFoundError(`Invoice "${id}" not found`);
  }
  return invoice;
}

/** Foreign-currency position: functional totals and settled carrying values from active settlements. */
export async function loadForeignPosition(db: OzenoDb, ctx: Scope, invoiceId: string): Promise<ForeignInvoicePosition> {
  const invoice = await loadRequiredInvoice(db, ctx, invoiceId);
  const ledger = await loadLedger(db, ctx);
  const [row] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.companyId, ctx.companyId), eq(invoices.id, invoiceId)));
  if (row === undefined || row.bookingRateId === null || row.functionalTotal === null) {
    throw new SubledgerError(`Invoice "${invoiceId}" is not a posted foreign-currency invoice`);
  }
  const active = await db
    .select()
    .from(settlements)
    .where(
      and(
        eq(settlements.tenantId, ctx.tenantId),
        eq(settlements.companyId, ctx.companyId),
        eq(settlements.invoiceId, invoiceId),
        isNull(settlements.reversedOn),
      ),
    );
  const carrying = active.reduce((acc, s) => acc + toMinorUnits(s.carryingValue ?? "0", ledger.scale), 0n);
  const realized = active.reduce((acc, s) => acc + signedMinor(s.realizedFx ?? "0", ledger.scale), 0n);
  return {
    invoice,
    functionalCurrency: ledger.functionalCurrency,
    functionalScale: ledger.scale,
    bookingRate: await loadExchangeRate(db, ctx, row.bookingRateId),
    functionalTotal: createMoney(toMinorUnits(row.functionalTotal, ledger.scale), ledger.functionalCurrency, ledger.scale),
    functionalSettled: createMoney(carrying, ledger.functionalCurrency, ledger.scale),
    cumulativeRealizedFx: createMoney(realized, ledger.functionalCurrency, ledger.scale),
  };
}

/** Rebuilds the settlement record that a foreign reversal needs; the rate row itself is not stored per settlement. */
export async function loadSettlementRecord(
  db: OzenoDb,
  ctx: Scope,
  invoice: Invoice,
  entryId: string,
): Promise<ForeignSettlementRecord> {
  const ledger = await loadLedger(db, ctx);
  const [row] = await db
    .select()
    .from(settlements)
    .where(
      and(
        eq(settlements.tenantId, ctx.tenantId),
        eq(settlements.companyId, ctx.companyId),
        eq(settlements.invoiceId, invoice.id),
        eq(settlements.entryId, entryId),
        isNull(settlements.reversedOn),
      ),
    );
  if (row === undefined || row.rate === null || row.carryingValue === null || row.cashFunctional === null || row.realizedFx === null) {
    throw new SubledgerError(`No active foreign settlement "${entryId}" on invoice "${invoice.id}"`);
  }
  return {
    entryId,
    settlementDate: row.settledOn,
    settlementAmountForeign: createMoney(toMinorUnits(row.amount, invoice.scale), invoice.currency, invoice.scale),
    settlementRate: {
      id: `settlement-${entryId}`,
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      baseCurrency: invoice.currency,
      quoteCurrency: ledger.functionalCurrency,
      rate: toRateString(row.rate),
      effectiveDate: row.settledOn,
      source: "settlement",
    },
    carryingValueSettled: createMoney(toMinorUnits(row.carryingValue, ledger.scale), ledger.functionalCurrency, ledger.scale),
    cashFunctional: createMoney(toMinorUnits(row.cashFunctional, ledger.scale), ledger.functionalCurrency, ledger.scale),
    realizedFx: createMoney(signedMinor(row.realizedFx, ledger.scale), ledger.functionalCurrency, ledger.scale),
  };
}

/** Signed NUMERIC to minor units (realized FX can be a loss). */
export function signedMinor(text: string, scale: number): bigint {
  return text.startsWith("-") ? -toMinorUnits(text.slice(1), scale) : toMinorUnits(text, scale);
}

function bankLineRow(row: typeof bankStatementLines.$inferSelect, reconciledIds: readonly string[], ctx: Scope): BankStatementLine {
  const currency = row.currency as CurrencyCode;
  const base = {
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    bankAccountId: row.bankAccountId,
    txDate: row.txDate,
    amount: createMoney(signedMinor(row.amount, row.scale), currency, row.scale),
    reference: row.reference,
    counterparty: row.counterparty,
    ...(row.externalTxId === null ? {} : { externalTxId: row.externalTxId }),
    fingerprint: row.fingerprint,
  };
  if (row.reconciledEntryId === null) {
    return { ...base, status: "unmatched" };
  }
  return {
    ...base,
    status: "reconciled",
    reconciledEntryId: row.reconciledEntryId,
    reconciledInvoiceIds: reconciledIds,
  };
}

async function reconciledInvoiceIdsByEntry(db: OzenoDb, ctx: Scope, entryIds: readonly string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (entryIds.length === 0) {
    return map;
  }
  const rows = await db
    .select({ entryId: settlements.entryId, invoiceId: settlements.invoiceId })
    .from(settlements)
    .where(
      and(
        eq(settlements.tenantId, ctx.tenantId),
        eq(settlements.companyId, ctx.companyId),
        inArray(settlements.entryId, [...entryIds]),
        isNull(settlements.reversedOn),
      ),
    )
    .orderBy(asc(settlements.invoiceId));
  for (const row of rows) {
    map.set(row.entryId, [...(map.get(row.entryId) ?? []), row.invoiceId]);
  }
  return map;
}

export async function loadBankLines(db: OzenoDb, ctx: Scope, bankAccountId?: string): Promise<readonly BankStatementLine[]> {
  const rows = await db
    .select()
    .from(bankStatementLines)
    .where(
      and(
        eq(bankStatementLines.tenantId, ctx.tenantId),
        eq(bankStatementLines.companyId, ctx.companyId),
        bankAccountId === undefined ? undefined : eq(bankStatementLines.bankAccountId, bankAccountId),
      ),
    )
    .orderBy(asc(bankStatementLines.txDate), asc(bankStatementLines.id));
  const linked = await reconciledInvoiceIdsByEntry(
    db,
    ctx,
    rows.flatMap((row) => (row.reconciledEntryId === null ? [] : [row.reconciledEntryId])),
  );
  return rows.map((row) => bankLineRow(row, linked.get(row.reconciledEntryId ?? "") ?? [], ctx));
}

export async function loadBankLine(db: OzenoDb, ctx: Scope, id: string): Promise<BankStatementLine> {
  const [row] = await db
    .select()
    .from(bankStatementLines)
    .where(
      and(
        eq(bankStatementLines.tenantId, ctx.tenantId),
        eq(bankStatementLines.companyId, ctx.companyId),
        eq(bankStatementLines.id, id),
      ),
    );
  if (row === undefined) {
    throw new RecordNotFoundError(`Bank line "${id}" not found`);
  }
  const linked = await reconciledInvoiceIdsByEntry(db, ctx, row.reconciledEntryId === null ? [] : [row.reconciledEntryId]);
  return bankLineRow(row, linked.get(row.reconciledEntryId ?? "") ?? [], ctx);
}

/** Every invoice in the scope, in id order, with lines and settlements. */
export async function listInvoices(db: OzenoDb, ctx: Scope): Promise<readonly Invoice[]> {
  return buildInvoices(await loadRows(db, ctx), ctx);
}

/** The invoice or bill that one recorded payment settles. */
export async function paidInvoiceId(db: OzenoDb, ctx: Scope, paymentId: string): Promise<string> {
  const [row] = await db
    .select({ invoiceId: settlements.invoiceId })
    .from(settlements)
    .innerJoin(
      journalEntries,
      and(eq(journalEntries.tenantId, settlements.tenantId), eq(journalEntries.companyId, settlements.companyId), eq(journalEntries.id, settlements.entryId)),
    )
    .where(
      and(eq(settlements.tenantId, ctx.tenantId), eq(settlements.companyId, ctx.companyId), eq(settlements.entryId, paymentId), eq(journalEntries.sourceType, "payment")),
    );
  // One that was matched to a bank line is undone there, together with the match.
  if (row === undefined) {
    throw new RecordNotFoundError("Payment not found");
  }
  return row.invoiceId;
}

/** Assigned invoice numbers by invoice id (drafts have none). */
export async function loadInvoiceNumbers(db: OzenoDb, ctx: Scope): Promise<ReadonlyMap<string, bigint>> {
  const rows = await db
    .select({ id: invoices.id, number: invoices.number })
    .from(invoices)
    .where(and(eq(invoices.tenantId, ctx.tenantId), eq(invoices.companyId, ctx.companyId)));
  return new Map(rows.flatMap((row) => (row.number === null ? [] : [[row.id, row.number] as const])));
}
