import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, isNotNull, lte, sql, type SQL } from "drizzle-orm";
import {
  createMoney,
  CurrencyMismatchError,
  InvalidMoneyError,
  validateAndPostEntry,
  type CurrencyCode,
  type JournalEntry,
  type LedgerLine,
  type Money,
  type SecurityContext,
} from "../index.js";
import { companies, journalEntries, journalLines } from "./schema.js";
import type { OzenoDb } from "./tx.js";
import { RecordNotFoundError, WorkspaceNotFoundError } from "./errors.js";

type Scope = Pick<SecurityContext, "tenantId" | "companyId">;
type Actor = Scope & Pick<SecurityContext, "actorId">;

const RATE_PATTERN = /^\d{1,18}(\.\d{1,12})?$/;

export interface ForeignLineInput {
  /** Transaction-currency amount, unsigned; its sign follows the functional debit/credit. */
  readonly amount: Money;
  /** Units of functional currency per unit of transaction currency, at most 12 decimals. */
  readonly rate: string;
}

export interface EntryLineInput {
  readonly accountId: string;
  readonly partyId?: string;
  readonly debit: Money;
  readonly credit: Money;
  readonly memo?: string;
  readonly foreign?: ForeignLineInput;
}

export interface PostEntryInput {
  /** Caller-generated id, so a pure module function can name the entry before it is written. */
  readonly id?: string;
  readonly entryDate: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly memo?: string;
  readonly reversalOfId?: string;
  readonly lines: readonly EntryLineInput[];
}

export interface PostedEntry {
  readonly id: string;
  readonly number: bigint;
}

export interface ReverseEntryInput {
  readonly id?: string;
  readonly reversalDate: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly memo?: string;
}

/** Raw line as stored; every amount is an exact decimal string. */
export interface StoredLine {
  readonly lineNo: number;
  readonly accountId: string;
  readonly partyId: string | null;
  readonly debit: string;
  readonly credit: string;
  readonly currency: string;
  readonly amountCurrency: string;
  readonly fxRate: string;
  readonly memo: string | null;
}

export interface LoadEntriesRange {
  readonly from?: string;
  readonly to?: string;
}

interface CompanyLedger {
  readonly functionalCurrency: string;
  readonly scale: number;
}

async function loadCompanyLedger(db: OzenoDb, ctx: Scope): Promise<CompanyLedger> {
  const [row] = await db
    .select({ functionalCurrency: companies.functionalCurrency, scale: companies.scale })
    .from(companies)
    .where(and(eq(companies.tenantId, ctx.tenantId), eq(companies.companyId, ctx.companyId)));
  if (row === undefined) {
    throw new WorkspaceNotFoundError();
  }
  return row;
}

/** Exact decimal text for a minor-unit amount at `scale` (no floating point). */
export function toDecimal(minorUnits: bigint, scale: number): string {
  const negative = minorUnits < 0n;
  const digits = (negative ? -minorUnits : minorUnits).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale);
  return `${negative ? "-" : ""}${whole}${scale > 0 ? `.${fraction}` : ""}`;
}

/** Parses a non-negative stored decimal to minor units, throwing when precision would be lost. */
export function toMinorUnits(text: string, scale: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (match === null) {
    throw new InvalidMoneyError(`Stored amount "${text}" is not a non-negative decimal`);
  }
  const fraction = match[2] ?? "";
  if (/[1-9]/.test(fraction.slice(scale))) {
    throw new InvalidMoneyError(`Stored amount "${text}" has more precision than scale ${scale}`);
  }
  const kept = fraction.slice(0, scale).padEnd(scale, "0");
  return BigInt(match[1]!) * 10n ** BigInt(scale) + (scale === 0 ? 0n : BigInt(kept));
}

function negateDecimal(text: string): string {
  if (text.startsWith("-")) {
    return text.slice(1);
  }
  return /^0(\.0*)?$/.test(text) ? text : `-${text}`;
}

function assertFunctional(money: Money, ledger: CompanyLedger, label: string): void {
  if (money.currency !== ledger.functionalCurrency || money.scale !== ledger.scale) {
    throw new CurrencyMismatchError(
      `${label} must be in functional currency ${ledger.functionalCurrency} (scale ${ledger.scale})`,
    );
  }
  if (money.minorUnits < 0n) {
    throw new CurrencyMismatchError(`${label} must be non-negative`);
  }
}

export async function postEntry(db: OzenoDb, ctx: Actor, input: PostEntryInput): Promise<PostedEntry> {
  const ledger = await loadCompanyLedger(db, ctx);
  for (const line of input.lines) {
    assertFunctional(line.debit, ledger, "Debit");
    assertFunctional(line.credit, ledger, "Credit");
    if (line.foreign !== undefined) {
      if (line.foreign.amount.currency === ledger.functionalCurrency) {
        throw new CurrencyMismatchError("Foreign line must use a transaction currency");
      }
      if (line.foreign.amount.minorUnits <= 0n) {
        throw new InvalidMoneyError("Foreign amount must be strictly positive");
      }
      if (!RATE_PATTERN.test(line.foreign.rate) || !/[1-9]/.test(line.foreign.rate)) {
        throw new InvalidMoneyError(`Invalid exchange rate "${line.foreign.rate}"`);
      }
    }
  }

  const id = input.id ?? randomUUID();
  const ledgerLines: LedgerLine[] = input.lines.map((line) => ({
    accountId: line.accountId,
    debit: line.debit,
    credit: line.credit,
    ...(line.memo === undefined ? {} : { memo: line.memo }),
  }));
  validateAndPostEntry({
    id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    currency: ledger.functionalCurrency as CurrencyCode,
    entryDate: input.entryDate,
    lines: ledgerLines,
    ...(input.reversalOfId === undefined ? {} : { reversalOfId: input.reversalOfId }),
  });

  const [entry] = await db
    .insert(journalEntries)
    .values({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      id,
      number: 0n,
      entryDate: input.entryDate,
      postedAt: new Date().toISOString(),
      postedBy: ctx.actorId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      reversalOfId: input.reversalOfId ?? null,
      memo: input.memo ?? null,
      createdXid: sql`pg_current_xact_id()`,
    })
    .returning({ number: journalEntries.number });
  if (entry === undefined) {
    throw new Error("Journal entry insert returned no row");
  }

  await db.insert(journalLines).values(
    input.lines.map((line, index) => {
      const functionalNet = line.debit.minorUnits - line.credit.minorUnits;
      const foreign = line.foreign;
      const amountCurrency =
        foreign === undefined
          ? toDecimal(functionalNet, ledger.scale)
          : toDecimal((functionalNet > 0n ? 1n : -1n) * foreign.amount.minorUnits, foreign.amount.scale);
      return {
        tenantId: ctx.tenantId,
        companyId: ctx.companyId,
        entryId: id,
        lineNo: index + 1,
        accountId: line.accountId,
        partyId: line.partyId ?? null,
        debit: toDecimal(line.debit.minorUnits, ledger.scale),
        credit: toDecimal(line.credit.minorUnits, ledger.scale),
        currency: foreign === undefined ? ledger.functionalCurrency : foreign.amount.currency,
        amountCurrency,
        fxRate: foreign === undefined ? "1" : foreign.rate,
        memo: line.memo ?? null,
      };
    }),
  );

  return { id, number: entry.number };
}

export async function reverseEntry(
  db: OzenoDb,
  ctx: Actor,
  entryId: string,
  input: ReverseEntryInput,
): Promise<PostedEntry> {
  const [original] = await db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.tenantId, ctx.tenantId),
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.id, entryId),
      ),
    );
  if (original === undefined) {
    throw new RecordNotFoundError(`Entry "${entryId}" not found`);
  }
  const originalLines = await db
    .select()
    .from(journalLines)
    .where(
      and(
        eq(journalLines.tenantId, ctx.tenantId),
        eq(journalLines.companyId, ctx.companyId),
        eq(journalLines.entryId, entryId),
      ),
    )
    .orderBy(asc(journalLines.lineNo));

  const id = input.id ?? randomUUID();
  const [entry] = await db
    .insert(journalEntries)
    .values({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      id,
      number: 0n,
      entryDate: input.reversalDate,
      postedAt: new Date().toISOString(),
      postedBy: ctx.actorId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      reversalOfId: entryId,
      memo: input.memo ?? null,
      createdXid: sql`pg_current_xact_id()`,
    })
    .returning({ number: journalEntries.number });
  if (entry === undefined) {
    throw new Error("Reversal insert returned no row");
  }

  await db.insert(journalLines).values(
    originalLines.map((line) => ({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      entryId: id,
      lineNo: line.lineNo,
      accountId: line.accountId,
      partyId: line.partyId,
      debit: line.credit,
      credit: line.debit,
      currency: line.currency,
      amountCurrency: negateDecimal(line.amountCurrency),
      fxRate: line.fxRate,
      memo: line.memo,
    })),
  );

  return { id, number: entry.number };
}

export async function loadJournalLines(db: OzenoDb, ctx: Scope, entryId: string): Promise<readonly StoredLine[]> {
  return db
    .select({
      lineNo: journalLines.lineNo,
      accountId: journalLines.accountId,
      partyId: journalLines.partyId,
      debit: journalLines.debit,
      credit: journalLines.credit,
      currency: journalLines.currency,
      amountCurrency: journalLines.amountCurrency,
      fxRate: journalLines.fxRate,
      memo: journalLines.memo,
    })
    .from(journalLines)
    .where(
      and(
        eq(journalLines.tenantId, ctx.tenantId),
        eq(journalLines.companyId, ctx.companyId),
        eq(journalLines.entryId, entryId),
      ),
    )
    .orderBy(asc(journalLines.lineNo));
}

function ledgerLine(
  row: { readonly accountId: string; readonly debit: string; readonly credit: string; readonly memo: string | null },
  ledger: CompanyLedger,
): LedgerLine {
  const currency = ledger.functionalCurrency as CurrencyCode;
  return {
    accountId: row.accountId,
    debit: createMoney(toMinorUnits(row.debit, ledger.scale), currency, ledger.scale),
    credit: createMoney(toMinorUnits(row.credit, ledger.scale), currency, ledger.scale),
    ...(row.memo === null ? {} : { memo: row.memo }),
  };
}

function entryOf(
  row: typeof journalEntries.$inferSelect,
  lines: readonly LedgerLine[],
  reversed: boolean,
  ledger: CompanyLedger,
): JournalEntry {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    currency: ledger.functionalCurrency as CurrencyCode,
    lines,
    entryDate: row.entryDate,
    postedAt: new Date(row.postedAt).toISOString(),
    status: reversed ? "reversed" : "posted",
    ...(row.reversalOfId === null ? {} : { reversalOfId: row.reversalOfId }),
  };
}

/** Loads entries in posting order as kernel objects; `reversed` is derived from reversing entries. */
export async function loadJournalEntries(db: OzenoDb, ctx: Scope, range: LoadEntriesRange = {}): Promise<readonly JournalEntry[]> {
  const ledger = await loadCompanyLedger(db, ctx);
  const conditions: SQL[] = [
    eq(journalEntries.tenantId, ctx.tenantId),
    eq(journalEntries.companyId, ctx.companyId),
  ];
  if (range.from !== undefined) {
    conditions.push(gte(journalEntries.entryDate, range.from));
  }
  if (range.to !== undefined) {
    conditions.push(lte(journalEntries.entryDate, range.to));
  }
  const entryRows = await db
    .select()
    .from(journalEntries)
    .where(and(...conditions))
    .orderBy(asc(journalEntries.number));
  // Joined rather than filtered by id list: PostgreSQL caps a statement at 65535 parameters.
  const lineRows = (
    await db
      .select({ line: journalLines })
      .from(journalLines)
      .innerJoin(
        journalEntries,
        and(
          eq(journalEntries.tenantId, journalLines.tenantId),
          eq(journalEntries.companyId, journalLines.companyId),
          eq(journalEntries.id, journalLines.entryId),
        ),
      )
      .where(and(...conditions))
      .orderBy(asc(journalLines.entryId), asc(journalLines.lineNo))
  ).map((row) => row.line);

  const reversals = await db
    .select({ originalId: journalEntries.reversalOfId })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.tenantId, ctx.tenantId),
        eq(journalEntries.companyId, ctx.companyId),
        isNotNull(journalEntries.reversalOfId),
      ),
    );
  const reversed = new Set(reversals.map((row) => row.originalId));

  const linesByEntry = new Map<string, LedgerLine[]>();
  for (const row of lineRows) {
    linesByEntry.set(row.entryId, [...(linesByEntry.get(row.entryId) ?? []), ledgerLine(row, ledger)]);
  }
  return entryRows.map((row) => entryOf(row, linesByEntry.get(row.id) ?? [], reversed.has(row.id), ledger));
}

export interface EntryHeader {
  readonly number: string;
  readonly memo?: string;
  readonly sourceType: string;
  readonly sourceId: string;
}

/** What people call each entry, and what it came from, by entry id. */
export async function loadEntryHeaders(db: OzenoDb, ctx: Scope): Promise<ReadonlyMap<string, EntryHeader>> {
  const rows = await db
    .select({ id: journalEntries.id, number: journalEntries.number, memo: journalEntries.memo, sourceType: journalEntries.sourceType, sourceId: journalEntries.sourceId })
    .from(journalEntries)
    .where(and(eq(journalEntries.tenantId, ctx.tenantId), eq(journalEntries.companyId, ctx.companyId)));
  return new Map(
    rows.map(({ id, number, memo, ...source }) => [id, { number: number.toString(), ...(memo === null ? {} : { memo }), ...source }]),
  );
}

/** Loads one entry with its lines, or undefined when the scope has no such entry. */
export async function loadJournalEntry(db: OzenoDb, ctx: Scope, entryId: string): Promise<JournalEntry | undefined> {
  const [row] = await db
    .select()
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.tenantId, ctx.tenantId),
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.id, entryId),
      ),
    );
  if (row === undefined) {
    return undefined;
  }
  const ledger = await loadCompanyLedger(db, ctx);
  const lines = await loadJournalLines(db, ctx, entryId);
  const [reversal] = await db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.tenantId, ctx.tenantId),
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.reversalOfId, entryId),
      ),
    );
  return entryOf(row, lines.map((line) => ledgerLine(line, ledger)), reversal !== undefined, ledger);
}
