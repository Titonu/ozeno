import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { createMoney, toRateString, type CurrencyCode, type JournalEntry, type Money, type SecurityContext } from "@ozeno/kernel";
import {
  appendAuditRow,
  postEntry,
  requireActiveAccounts,
  requireActiveParty,
  reverseEntry,
  toDecimal,
  type EntryLineInput,
  type OzenoDb,
} from "@ozeno/kernel/db";
import {
  applyPayment,
  assertOpenPeriod,
  computeInvoiceTotals,
  InvalidInvoiceError,
  postInvoice,
  reconcileBankLineDirect,
  reconcileBankLineToInvoices,
  reverseForeignSettlement,
  settleForeignInvoiceWithFx,
  unreconcileBankLine,
  voidInvoice,
  postForeignInvoice,
  ingestBankStatement,
  validateExchangeRate,
  type BankStatementLine,
  type ExchangeRate,
  type FiscalPeriod,
  type ForeignInvoicePosition,
  type ForeignSettlementRecord,
  type FxPostingAccounts,
  type Invoice,
  type InvoiceAllocation,
  type Payment,
  type ReconciliationVariance,
  type DocumentDirection,
} from "../index.js";
import { ControlAccountLockedError, FunctionalCurrencyOnlyError, SubledgerError } from "./errors.js";
import {
  canonicalDecimal,
  loadBankLine,
  loadBankLines,
  loadExchangeRate,
  loadForeignPosition,
  loadInvoices,
  loadLedger,
  loadJournalEntryRequired,
  loadPeriods,
  loadPostingSettings,
  loadRequiredInvoice,
  loadSettlementRecord,
  paidInvoiceId,
  type Ledger,
  type PostingSettingsView,
  type Scope,
} from "./load.js";
import { bankStatementLines, exchangeRates, invoiceLines, invoices, postingSettings, settlements } from "./tables.js";
import { FieldConflictError, listAccounts, RecordNotFoundError } from "@ozeno/kernel/db";

export type Actor = Scope & Pick<SecurityContext, "actorId" | "actorType" | "agentId">;

const QUANTITY_PATTERN = /^\d+(?:\.\d{1,6})?$/;

function dec(money: Money): string {
  return toDecimal(money.minorUnits, money.scale);
}

function assertFunctionalInvoice(invoice: Invoice, ledger: Ledger): void {
  if (invoice.currency !== ledger.functionalCurrency || invoice.scale !== ledger.scale) {
    throw new FunctionalCurrencyOnlyError(
      `Invoice "${invoice.id}" is in ${invoice.currency} (scale ${invoice.scale}); this command posts functional-currency documents only (${ledger.functionalCurrency}, scale ${ledger.scale}). Use the foreign-currency commands.`,
    );
  }
}

function assertNotControlAccount(accountId: string, settings: PostingSettingsView, label: string): void {
  if (accountId === settings.accounts.arAccountId || accountId === settings.accounts.apAccountId) {
    throw new SubledgerError(`${label} cannot be the receivable or payable control account`);
  }
}

interface ControlSpec {
  readonly settings: PostingSettingsView;
  /** One party per receivable/payable line, in the order the pure entry lists them. */
  readonly parties: readonly string[];
  readonly foreign?: { readonly amount: Money; readonly rate: string };
}

/** Maps a pure journal entry to ledger lines, naming each control line's party (and foreign amount when given). */
function ledgerLines(entry: JournalEntry, control: ControlSpec): EntryLineInput[] {
  if (control.foreign !== undefined && control.parties.length !== 1) {
    throw new SubledgerError("A foreign-currency posting has exactly one control line");
  }
  const controlIds = new Set([control.settings.accounts.arAccountId, control.settings.accounts.apAccountId]);
  let index = 0;
  const lines = entry.lines.map((line): EntryLineInput => {
    const base = {
      accountId: line.accountId,
      debit: line.debit,
      credit: line.credit,
      ...(line.memo === undefined ? {} : { memo: line.memo }),
    };
    if (!controlIds.has(line.accountId)) {
      return base;
    }
    const partyId = control.parties[index];
    index += 1;
    if (partyId === undefined) {
      throw new SubledgerError("Control line count does not match the parties of this posting");
    }
    return { ...base, partyId, ...(control.foreign === undefined ? {} : { foreign: control.foreign }) };
  });
  if (index !== control.parties.length) {
    throw new SubledgerError("Control line count does not match the parties of this posting");
  }
  return lines;
}

function canonicalQuantity(quantity: string): string {
  if (!QUANTITY_PATTERN.test(quantity) || !/[1-9]/.test(quantity)) {
    throw new InvalidInvoiceError(`Invalid line quantity "${quantity}"`);
  }
  return canonicalDecimal(quantity);
}

async function updateInvoice(
  db: OzenoDb,
  ctx: Actor,
  invoiceId: string,
  expectedStatus: "draft" | "posted",
  values: Partial<typeof invoices.$inferInsert>,
): Promise<void> {
  const updated = await db
    .update(invoices)
    .set(values)
    .where(
      and(
        eq(invoices.tenantId, ctx.tenantId),
        eq(invoices.companyId, ctx.companyId),
        eq(invoices.id, invoiceId),
        eq(invoices.status, expectedStatus),
      ),
    )
    .returning({ id: invoices.id });
  if (updated.length !== 1) {
    throw new SubledgerError(`Invoice "${invoiceId}" is not ${expectedStatus} or changed concurrently`);
  }
}

async function insertSettlement(
  db: OzenoDb,
  ctx: Actor,
  row: Omit<typeof settlements.$inferInsert, "tenantId" | "companyId">,
): Promise<void> {
  await db.insert(settlements).values({ tenantId: ctx.tenantId, companyId: ctx.companyId, ...row });
}

async function audit(db: OzenoDb, ctx: Actor, entity: string, recordId: string, action: string, payload: unknown): Promise<void> {
  await appendAuditRow(db, ctx, { entity, recordId, action, payload });
}

export async function savePostingSettings(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly arAccountId: string;
    readonly apAccountId: string;
    readonly taxPayableAccountId: string;
    readonly taxReceivableAccountId: string;
    readonly fxGainAccountId?: string;
    readonly fxLossAccountId?: string;
    /** Left as they are when not given. */
    readonly salesAccountId?: string;
    readonly openingBalanceAccountId?: string;
  },
): Promise<void> {
  const changeable = {
    taxPayableAccountId: input.taxPayableAccountId,
    taxReceivableAccountId: input.taxReceivableAccountId,
    fxGainAccountId: input.fxGainAccountId ?? null,
    fxLossAccountId: input.fxLossAccountId ?? null,
    ...(input.salesAccountId === undefined ? {} : { salesAccountId: input.salesAccountId }),
    ...(input.openingBalanceAccountId === undefined ? {} : { openingBalanceAccountId: input.openingBalanceAccountId }),
  };
  const inScope = and(eq(postingSettings.tenantId, ctx.tenantId), eq(postingSettings.companyId, ctx.companyId));
  const [existing] = await db
    .select({ ar: postingSettings.arAccountId, ap: postingSettings.apAccountId })
    .from(postingSettings)
    .where(inScope);
  if (existing === undefined) {
    await db.insert(postingSettings).values({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      arAccountId: input.arAccountId,
      apAccountId: input.apAccountId,
      ...changeable,
    });
  } else {
    if (existing.ar !== input.arAccountId || existing.ap !== input.apAccountId) {
      throw new ControlAccountLockedError();
    }
    await db.update(postingSettings).set(changeable).where(inScope);
  }
  await audit(db, ctx, "posting_settings", ctx.companyId, "save", input);
}

/** The accounts new orders and opening balances post to. Companies from before these existed choose them once. */
export async function saveDefaultAccounts(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly salesAccountId: string; readonly openingBalanceAccountId: string },
): Promise<void> {
  await requireActiveAccounts(db, ctx, [input.salesAccountId, input.openingBalanceAccountId]);
  const types = new Map((await listAccounts(db, ctx)).map((account) => [account.id, account.type]));
  if (types.get(input.salesAccountId) !== "revenue") {
    throw new FieldConflictError("salesAccountId", "Choose a revenue account");
  }
  if (types.get(input.openingBalanceAccountId) !== "equity") {
    throw new FieldConflictError("openingBalanceAccountId", "Choose an equity account");
  }
  await loadPostingSettings(db, ctx);
  await db
    .update(postingSettings)
    .set(input)
    .where(and(eq(postingSettings.tenantId, ctx.tenantId), eq(postingSettings.companyId, ctx.companyId)));
  await audit(db, ctx, "posting_settings", ctx.companyId, "save", input);
}

export async function saveExchangeRate(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly id: string;
    readonly baseCurrency: string;
    readonly quoteCurrency: string;
    readonly rate: string;
    readonly effectiveDate: string;
    readonly source: string;
  },
): Promise<ExchangeRate> {
  const validated = validateExchangeRate({
    id: input.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    baseCurrency: input.baseCurrency as CurrencyCode,
    quoteCurrency: input.quoteCurrency as CurrencyCode,
    rate: toRateString(input.rate),
    effectiveDate: input.effectiveDate,
    source: input.source,
  });
  await db.insert(exchangeRates).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: validated.id,
    baseCurrency: validated.baseCurrency,
    quoteCurrency: validated.quoteCurrency,
    rate: validated.rate,
    effectiveDate: validated.effectiveDate,
    source: validated.source,
  });
  await audit(db, ctx, "exchange_rate", validated.id, "save", validated);
  return validated;
}

export interface DraftLineInput {
  readonly description: string;
  readonly quantity: string;
  readonly unitPrice: Money;
  readonly discountBps?: number;
  readonly taxRateBps: number;
  readonly revenueOrExpenseAccountId: string;
}

export interface DraftInvoiceInput {
  readonly id?: string;
  readonly direction: DocumentDirection;
  readonly partyId: string;
  readonly currency: CurrencyCode;
  readonly scale: number;
  readonly issueDate: string;
  readonly dueDate?: string;
  readonly lines: readonly DraftLineInput[];
}

export async function createDraftInvoice(db: OzenoDb, ctx: Actor, input: DraftInvoiceInput): Promise<Invoice> {
  const id = input.id ?? randomUUID();
  if (input.dueDate !== undefined && input.dueDate < input.issueDate) {
    throw new InvalidInvoiceError(`It cannot be due on ${input.dueDate}, before its date ${input.issueDate}`);
  }
  const lines = input.lines.map((line) => {
    if (line.unitPrice.currency !== input.currency || line.unitPrice.scale !== input.scale) {
      throw new InvalidInvoiceError(`Line unitPrice must match invoice currency ${input.currency} (scale ${input.scale})`);
    }
    return {
      description: line.description,
      quantity: canonicalQuantity(line.quantity),
      unitPrice: line.unitPrice,
      discountBps: line.discountBps ?? 0,
      taxRateBps: line.taxRateBps,
      revenueOrExpenseAccountId: line.revenueOrExpenseAccountId,
    };
  });
  computeInvoiceTotals(lines, input.currency, input.scale);
  await requireActiveParty(db, ctx, input.partyId);
  await requireActiveAccounts(db, ctx, lines.map((line) => line.revenueOrExpenseAccountId));

  await db.insert(invoices).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id,
    direction: input.direction,
    partyId: input.partyId,
    currency: input.currency,
    scale: input.scale,
    issueDate: input.issueDate,
    dueDate: input.dueDate ?? null,
    status: "draft",
  });
  await db.insert(invoiceLines).values(
    lines.map((line, index) => ({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      invoiceId: id,
      lineNo: index + 1,
      description: line.description,
      quantity: line.quantity,
      unitPrice: dec(line.unitPrice),
      discountBps: line.discountBps,
      taxRateBps: line.taxRateBps,
      accountId: line.revenueOrExpenseAccountId,
    })),
  );
  await audit(db, ctx, "invoice", id, "create_draft", { direction: input.direction, partyId: input.partyId });

  return Object.freeze({
    id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    direction: input.direction,
    partyId: input.partyId,
    currency: input.currency,
    scale: input.scale,
    issueDate: input.issueDate,
    ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
    lines: Object.freeze(lines),
    status: "draft" as const,
    amountPaid: createMoney(0n, input.currency, input.scale),
  });
}

export async function postInvoiceCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly invoiceId: string; readonly postingDate: string },
): Promise<Invoice> {
  const ledger = await loadLedger(db, ctx);
  const invoice = await loadRequiredInvoice(db, ctx, input.invoiceId);
  assertFunctionalInvoice(invoice, ledger);
  const settings = await loadPostingSettings(db, ctx);
  const periods = await loadPeriods(db, ctx);
  const entryId = randomUUID();

  const result = postInvoice(invoice, input.postingDate, settings.accounts, periods, entryId);
  const grandTotal = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale).grandTotal;
  await postEntry(db, ctx, {
    id: entryId,
    entryDate: input.postingDate,
    sourceType: "invoice",
    sourceId: invoice.id,
    lines: ledgerLines(result.entry, { settings, parties: [invoice.partyId] }),
  });
  await updateInvoice(db, ctx, invoice.id, "draft", {
    status: "posted",
    grandTotal: dec(grandTotal),
    postedOn: input.postingDate,
    postedEntryId: entryId,
  });
  await audit(db, ctx, "invoice", invoice.id, "post", { entryId });
  return result.invoice;
}

export async function voidInvoiceCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly invoiceId: string; readonly reversalDate: string },
): Promise<Invoice> {
  const invoice = await loadRequiredInvoice(db, ctx, input.invoiceId);
  if (invoice.postedEntryId === undefined) {
    throw new SubledgerError(`Invoice "${invoice.id}" has not been posted`);
  }
  const original = await loadJournalEntryRequired(db, ctx, invoice.postedEntryId);
  const periods = await loadPeriods(db, ctx);
  const reversalEntryId = randomUUID();

  const result = voidInvoice(invoice, original, reversalEntryId, input.reversalDate, periods);
  await reverseEntry(db, ctx, original.id, {
    id: reversalEntryId,
    reversalDate: input.reversalDate,
    sourceType: "invoice",
    sourceId: invoice.id,
  });
  await updateInvoice(db, ctx, invoice.id, "posted", {
    status: "voided",
    voidedOn: input.reversalDate,
    reversalEntryId,
  });
  await audit(db, ctx, "invoice", invoice.id, "void", { reversalEntryId });
  return result.invoice;
}

export async function applyPaymentCommand(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly invoiceId: string;
    readonly paymentId?: string;
    readonly amount: Money;
    readonly paymentDate: string;
    readonly cashAccountId: string;
  },
): Promise<Invoice> {
  const ledger = await loadLedger(db, ctx);
  const invoice = await loadRequiredInvoice(db, ctx, input.invoiceId);
  assertFunctionalInvoice(invoice, ledger);
  const settings = await loadPostingSettings(db, ctx);
  const periods = await loadPeriods(db, ctx);
  const payment: Payment = {
    id: input.paymentId ?? randomUUID(),
    invoiceId: invoice.id,
    amount: input.amount,
    paymentDate: input.paymentDate,
    cashAccountId: input.cashAccountId,
  };
  // The payment and its entry share the caller's id, so the same request can never pay twice.
  const entryId = payment.id;

  const result = applyPayment(invoice, payment, settings.accounts, periods, entryId);
  await postEntry(db, ctx, {
    id: entryId,
    entryDate: input.paymentDate,
    sourceType: "payment",
    sourceId: payment.id,
    lines: ledgerLines(result.entry, { settings, parties: [invoice.partyId] }),
  });
  await insertSettlement(db, ctx, {
    invoiceId: invoice.id,
    entryId,
    settledOn: input.paymentDate,
    amount: dec(input.amount),
  });
  await audit(db, ctx, "invoice", invoice.id, "payment", { entryId, paymentId: payment.id });
  return result.invoice;
}

/** Takes one recorded payment back with a mirrored entry. The payment stays on record, marked reversed. */
export async function reversePaymentCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly paymentId: string; readonly reversalDate: string },
): Promise<Invoice> {
  const invoice = await loadRequiredInvoice(db, ctx, await paidInvoiceId(db, ctx, input.paymentId));
  const payment = invoice.settlements?.find((settlement) => settlement.entryId === input.paymentId);
  if (payment === undefined || payment.reversedOn !== undefined) {
    throw new SubledgerError("This payment is already reversed");
  }
  assertFunctionalInvoice(invoice, await loadLedger(db, ctx));
  if (input.reversalDate < payment.date) {
    throw new InvalidInvoiceError(`The payment is dated ${payment.date}, so it cannot be reversed on ${input.reversalDate}`);
  }
  assertOpenPeriod(input.reversalDate, await loadPeriods(db, ctx));
  const reversalEntryId = randomUUID();
  await reverseEntry(db, ctx, input.paymentId, {
    id: reversalEntryId,
    reversalDate: input.reversalDate,
    sourceType: "payment",
    sourceId: input.paymentId,
  });
  await db.update(settlements).set({ reversalEntryId, reversedOn: input.reversalDate }).where(
    and(eq(settlements.tenantId, ctx.tenantId), eq(settlements.companyId, ctx.companyId), eq(settlements.entryId, input.paymentId)),
  );
  await audit(db, ctx, "invoice", invoice.id, "reverse_payment", { paymentId: input.paymentId, entryId: input.paymentId, reversalEntryId });
  return loadRequiredInvoice(db, ctx, invoice.id);
}

export interface JournalLineInput {
  readonly accountId: string;
  readonly side: "debit" | "credit";
  readonly amount: Money;
}

/** A balanced entry typed by hand. The caller has refused the accounts that documents keep. */
export async function postJournalCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly id: string; readonly entryDate: string; readonly memo: string; readonly sourceType: string; readonly sourceId: string; readonly lines: readonly JournalLineInput[] },
): Promise<JournalEntry> {
  assertOpenPeriod(input.entryDate, await loadPeriods(db, ctx));
  await requireActiveAccounts(db, ctx, input.lines.map((line) => line.accountId));
  await postEntry(db, ctx, {
    id: input.id,
    entryDate: input.entryDate,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    memo: input.memo,
    lines: input.lines.map(({ accountId, side, amount }) => {
      const zero = createMoney(0n, amount.currency, amount.scale);
      return { accountId, debit: side === "debit" ? amount : zero, credit: side === "credit" ? amount : zero };
    }),
  });
  await audit(db, ctx, "journal_entry", input.id, "post", { sourceType: input.sourceType });
  return loadJournalEntryRequired(db, ctx, input.id);
}

export async function postForeignInvoiceCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly invoiceId: string; readonly bookingRateId: string },
): Promise<ForeignInvoicePosition> {
  const ledger = await loadLedger(db, ctx);
  const invoice = await loadRequiredInvoice(db, ctx, input.invoiceId);
  if (invoice.currency === ledger.functionalCurrency && invoice.scale === ledger.scale) {
    throw new FunctionalCurrencyOnlyError(`Invoice "${invoice.id}" is in ${ledger.functionalCurrency}; use postInvoiceCommand`);
  }
  const rate = await loadExchangeRate(db, ctx, input.bookingRateId);
  const settings = await loadPostingSettings(db, ctx);
  const periods = await loadPeriods(db, ctx);
  const entryId = randomUUID();

  const result = postForeignInvoice(
    invoice,
    ledger.functionalCurrency,
    ledger.scale,
    rate,
    settings.accounts,
    periods,
    entryId,
  );
  const grandTotal = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale).grandTotal;
  await postEntry(db, ctx, {
    id: entryId,
    entryDate: invoice.issueDate,
    sourceType: "invoice",
    sourceId: invoice.id,
    lines: ledgerLines(result.entry, {
      settings,
      parties: [invoice.partyId],
      foreign: { amount: grandTotal, rate: rate.rate },
    }),
  });
  await updateInvoice(db, ctx, invoice.id, "draft", {
    status: "posted",
    grandTotal: dec(grandTotal),
    functionalTotal: toDecimal(result.position.functionalTotal.minorUnits, ledger.scale),
    bookingRate: rate.rate,
    bookingRateId: rate.id,
    postedOn: invoice.issueDate,
    postedEntryId: entryId,
  });
  await audit(db, ctx, "invoice", invoice.id, "post_foreign", { entryId, rateId: rate.id });
  return result.position;
}

export async function settleForeignInvoiceCommand(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly invoiceId: string;
    readonly amount: Money;
    readonly rateId: string;
    readonly settlementDate: string;
    readonly cashAccountId: string;
  },
): Promise<{ readonly position: ForeignInvoicePosition; readonly settlement: ForeignSettlementRecord }> {
  const position = await loadForeignPosition(db, ctx, input.invoiceId);
  const rate = await loadExchangeRate(db, ctx, input.rateId);
  const settings = await loadPostingSettings(db, ctx);
  if (settings.fxGainAccountId === undefined || settings.fxLossAccountId === undefined) {
    throw new SubledgerError("FX gain and loss accounts must be saved before foreign settlements");
  }
  const periods = await loadPeriods(db, ctx);
  const fxAccounts: FxPostingAccounts = {
    ...settings.accounts,
    cashAccountId: input.cashAccountId,
    fxGainAccountId: settings.fxGainAccountId,
    fxLossAccountId: settings.fxLossAccountId,
  };
  const entryId = randomUUID();

  const result = settleForeignInvoiceWithFx(
    position,
    input.amount,
    rate,
    input.settlementDate,
    fxAccounts,
    periods,
    entryId,
  );
  await postEntry(db, ctx, {
    id: entryId,
    entryDate: input.settlementDate,
    sourceType: "settlement",
    sourceId: input.invoiceId,
    lines: ledgerLines(result.entry, {
      settings,
      parties: [position.invoice.partyId],
      foreign: { amount: input.amount, rate: rate.rate },
    }),
  });
  const { settlement } = result;
  await insertSettlement(db, ctx, {
    invoiceId: input.invoiceId,
    entryId,
    settledOn: input.settlementDate,
    amount: dec(input.amount),
    rate: rate.rate,
    carryingValue: dec(settlement.carryingValueSettled),
    cashFunctional: dec(settlement.cashFunctional),
    realizedFx: dec(settlement.realizedFx),
  });
  await audit(db, ctx, "invoice", input.invoiceId, "settle_foreign", { entryId });
  return { position: result.position, settlement };
}

export async function reverseForeignSettlementCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly invoiceId: string; readonly entryId: string; readonly reversalDate: string },
): Promise<ForeignInvoicePosition> {
  const position = await loadForeignPosition(db, ctx, input.invoiceId);
  const record = await loadSettlementRecord(db, ctx, position.invoice, input.entryId);
  const original = await loadJournalEntryRequired(db, ctx, input.entryId);
  const periods = await loadPeriods(db, ctx);
  const reversalEntryId = randomUUID();

  const result = reverseForeignSettlement(position, record, original, reversalEntryId, periods, input.reversalDate);
  await reverseEntry(db, ctx, input.entryId, {
    id: reversalEntryId,
    reversalDate: input.reversalDate,
    sourceType: "settlement",
    sourceId: input.invoiceId,
  });
  await db
    .update(settlements)
    .set({ reversalEntryId, reversedOn: input.reversalDate })
    .where(
      and(
        eq(settlements.tenantId, ctx.tenantId),
        eq(settlements.companyId, ctx.companyId),
        eq(settlements.invoiceId, input.invoiceId),
        eq(settlements.entryId, input.entryId),
        isNull(settlements.reversedOn),
      ),
    );
  await audit(db, ctx, "invoice", input.invoiceId, "reverse_settlement", { entryId: input.entryId, reversalEntryId });
  return result.position;
}

export interface BankLineInput {
  readonly id?: string;
  readonly txDate: string;
  readonly amount: Money;
  readonly reference: string;
  readonly counterparty: string;
  readonly externalTxId?: string;
}

export async function importBankStatementCommand(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly statementId: string;
    readonly bankAccountId: string;
    readonly currency: CurrencyCode;
    readonly scale: number;
    readonly openingBalance: Money;
    readonly closingBalance: Money;
    readonly lines: readonly BankLineInput[];
  },
): Promise<{ readonly addedCount: number; readonly skippedDuplicates: number; readonly lines: readonly BankStatementLine[] }> {
  const existing = await loadBankLines(db, ctx, input.bankAccountId);
  const result = ingestBankStatement(existing, {
    statementId: input.statementId,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    bankAccountId: input.bankAccountId,
    currency: input.currency,
    scale: input.scale,
    openingBalance: input.openingBalance,
    closingBalance: input.closingBalance,
    lines: input.lines.map((line) => ({
      id: line.id ?? randomUUID(),
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      bankAccountId: input.bankAccountId,
      txDate: line.txDate,
      amount: line.amount,
      reference: line.reference,
      counterparty: line.counterparty,
      ...(line.externalTxId === undefined ? {} : { externalTxId: line.externalTxId }),
    })),
  });
  const added = result.lines.slice(existing.length);
  if (added.length > 0) {
    await db.insert(bankStatementLines).values(
      added.map((line) => ({
        tenantId: ctx.tenantId,
        companyId: ctx.companyId,
        id: line.id,
        bankAccountId: line.bankAccountId,
        txDate: line.txDate,
        amount: dec(line.amount),
        currency: line.amount.currency,
        scale: line.amount.scale,
        reference: line.reference,
        counterparty: line.counterparty,
        externalTxId: line.externalTxId ?? null,
        fingerprint: line.fingerprint,
      })),
    );
  }
  await audit(db, ctx, "bank_statement", input.statementId, "import", { added: added.length });
  return { addedCount: result.addedCount, skippedDuplicates: result.skippedDuplicates, lines: added };
}

async function linkBankLine(db: OzenoDb, ctx: Actor, lineId: string, entryId: string): Promise<void> {
  const updated = await db
    .update(bankStatementLines)
    .set({ reconciledEntryId: entryId })
    .where(
      and(
        eq(bankStatementLines.tenantId, ctx.tenantId),
        eq(bankStatementLines.companyId, ctx.companyId),
        eq(bankStatementLines.id, lineId),
        isNull(bankStatementLines.reconciledEntryId),
      ),
    )
    .returning({ id: bankStatementLines.id });
  if (updated.length !== 1) {
    throw new SubledgerError(`Bank line "${lineId}" is already reconciled or changed concurrently`);
  }
}

export async function reconcileToInvoicesCommand(
  db: OzenoDb,
  ctx: Actor,
  input: {
    readonly bankLineId: string;
    readonly allocations: readonly { readonly invoiceId: string; readonly amount: Money }[];
    readonly variance?: ReconciliationVariance;
  },
): Promise<{ readonly line: BankStatementLine; readonly invoices: readonly Invoice[] }> {
  const ledger = await loadLedger(db, ctx);
  const line = await loadBankLine(db, ctx, input.bankLineId);
  const settings = await loadPostingSettings(db, ctx);
  const periods: readonly FiscalPeriod[] = await loadPeriods(db, ctx);
  if (input.variance !== undefined) {
    assertNotControlAccount(input.variance.accountId, settings, "Variance account");
  }

  const sorted = [...input.allocations].sort((a, b) => (a.invoiceId < b.invoiceId ? -1 : a.invoiceId > b.invoiceId ? 1 : 0));
  const loaded = await loadInvoices(db, ctx, sorted.map((a) => a.invoiceId));
  const allocations: InvoiceAllocation[] = sorted.map((allocation) => {
    const invoice = loaded.find((candidate) => candidate.id === allocation.invoiceId);
    if (invoice === undefined) {
      throw new RecordNotFoundError(`Invoice "${allocation.invoiceId}" not found`);
    }
    assertFunctionalInvoice(invoice, ledger);
    return { invoice, allocatedAmount: allocation.amount };
  });

  const entryId = randomUUID();
  const result = reconcileBankLineToInvoices(line, allocations, settings.accounts, periods, entryId, input.variance);
  await postEntry(db, ctx, {
    id: entryId,
    entryDate: line.txDate,
    sourceType: "bank_line",
    sourceId: line.id,
    lines: ledgerLines(result.entry, {
      settings,
      parties: allocations.map((allocation) => allocation.invoice.partyId),
    }),
  });
  for (const allocation of allocations) {
    await insertSettlement(db, ctx, {
      invoiceId: allocation.invoice.id,
      entryId,
      settledOn: line.txDate,
      amount: dec(allocation.allocatedAmount),
    });
  }
  await linkBankLine(db, ctx, line.id, entryId);
  await audit(db, ctx, "bank_statement_line", line.id, "reconcile", { entryId });
  return { line: result.line, invoices: result.invoices };
}

export async function reconcileDirectCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly bankLineId: string; readonly counterpartAccountId: string; readonly memo?: string },
): Promise<{ readonly line: BankStatementLine }> {
  const line = await loadBankLine(db, ctx, input.bankLineId);
  const settings = await loadPostingSettings(db, ctx);
  const periods = await loadPeriods(db, ctx);
  assertNotControlAccount(input.counterpartAccountId, settings, "Counterpart account");

  const entryId = randomUUID();
  const result = reconcileBankLineDirect(line, input.counterpartAccountId, periods, entryId, input.memo);
  await postEntry(db, ctx, {
    id: entryId,
    entryDate: line.txDate,
    sourceType: "bank_line",
    sourceId: line.id,
    lines: ledgerLines(result.entry, { settings, parties: [] }),
  });
  await linkBankLine(db, ctx, line.id, entryId);
  await audit(db, ctx, "bank_statement_line", line.id, "reconcile_direct", { entryId });
  return { line: result.line };
}

export async function unreconcileCommand(
  db: OzenoDb,
  ctx: Actor,
  input: { readonly bankLineId: string; readonly reversalDate: string },
): Promise<{ readonly line: BankStatementLine; readonly invoices: readonly Invoice[] }> {
  const line = await loadBankLine(db, ctx, input.bankLineId);
  if (line.reconciledEntryId === undefined) {
    throw new SubledgerError(`Bank line "${line.id}" is not reconciled`);
  }
  const original = await loadJournalEntryRequired(db, ctx, line.reconciledEntryId);
  const invoicesLoaded = await loadInvoices(db, ctx, line.reconciledInvoiceIds ?? []);
  const periods = await loadPeriods(db, ctx);
  const reversalEntryId = randomUUID();

  const result = unreconcileBankLine(line, original, reversalEntryId, periods, input.reversalDate, invoicesLoaded);
  await reverseEntry(db, ctx, original.id, {
    id: reversalEntryId,
    reversalDate: input.reversalDate,
    sourceType: "bank_line",
    sourceId: line.id,
  });
  for (const invoice of invoicesLoaded) {
    await db
      .update(settlements)
      .set({ reversalEntryId, reversedOn: input.reversalDate })
      .where(
        and(
          eq(settlements.tenantId, ctx.tenantId),
          eq(settlements.companyId, ctx.companyId),
          eq(settlements.invoiceId, invoice.id),
          eq(settlements.entryId, original.id),
          isNull(settlements.reversedOn),
        ),
      );
  }
  await db
    .update(bankStatementLines)
    .set({ reconciledEntryId: null })
    .where(
      and(
        eq(bankStatementLines.tenantId, ctx.tenantId),
        eq(bankStatementLines.companyId, ctx.companyId),
        eq(bankStatementLines.id, line.id),
      ),
    );
  await audit(db, ctx, "bank_statement_line", line.id, "unreconcile", { reversalEntryId });
  return { line: result.line, invoices: result.invoices };
}

