import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { createMoney, type Money, type SecurityContext } from "../index.js";
import { toMinorUnits } from "./ledger.js";
import { getCompany } from "./masters.js";
import { betweenDays, containsText, hasNumber, inCompany, paging, outer, valueOf, type Page, type PageRequest } from "./page.js";
import { accounts, fiscalPeriods, journalEntries, journalLines, parties } from "./schema.js";
import type { OzenoDb } from "./tx.js";

/** Paged lists of the kernel's own records (specs/mcp-server.spec.md §4). */

type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

export interface ListedParty {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly isActive: boolean;
}

export type PartyFilter = PageRequest & { readonly search?: string | undefined; readonly isActive?: boolean | undefined };

/** Which contacts a page holds, and in what order. Both reads below share it, so people and agents get the same rows. */
function partyPaging(ctx: Scope, filter: PartyFilter) {
  const pages = paging("contact", [[parties.name, "text"], [parties.id, "text"]], "asc", filter);
  return { pages, where: and(inCompany(parties, ctx), containsText([parties.name], filter.search), filter.isActive === undefined ? undefined : eq(parties.isActive, filter.isActive), pages.after) };
}

/** By name. It selects no email and no phone number, so none can slip out. */
export async function pageParties(db: OzenoDb, ctx: Scope, filter: PartyFilter): Promise<Page<ListedParty>> {
  const { pages, where } = partyPaging(ctx, filter);
  const rows = await db
    .select({ id: parties.id, name: parties.name, kind: parties.kind, isActive: parties.isActive, position: pages.position })
    .from(parties)
    .where(where)
    .orderBy(...pages.orderBy)
    .limit(pages.limit);
  return pages.page(rows);
}

export interface ListedContact extends ListedParty {
  readonly email?: string;
  readonly phone?: string;
}

/** The same rows with email and phone, for signed-in people only. An agent's read never calls this. */
export async function pageContacts(db: OzenoDb, ctx: Scope, filter: PartyFilter): Promise<Page<ListedContact>> {
  const { pages, where } = partyPaging(ctx, filter);
  const { rows, ...rest } = pages.page(
    await db
      .select({ id: parties.id, name: parties.name, kind: parties.kind, isActive: parties.isActive, email: parties.email, phone: parties.phone, position: pages.position })
      .from(parties)
      .where(where)
      .orderBy(...pages.orderBy)
      .limit(pages.limit),
  );
  return { ...rest, rows: rows.map(({ email, phone, ...row }) => ({ ...row, ...(email === null ? {} : { email }), ...(phone === null ? {} : { phone }) })) };
}

export interface ListedAccount {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly type: string;
  readonly isActive: boolean;
  readonly isCash: boolean;
  readonly balance: { readonly side: "debit" | "credit"; readonly amount: Money };
}

/** By code, each with all that was ever posted to it. */
export async function pageAccounts(
  db: OzenoDb,
  ctx: Scope,
  filter: PageRequest & { readonly search?: string | undefined; readonly type?: string | undefined; readonly isActive?: boolean | undefined },
): Promise<Page<ListedAccount>> {
  const company = await getCompany(db, ctx);
  const pages = paging("account", [[accounts.code, "text"]], "asc", filter);
  const { rows, ...rest } = pages.page(
    await db
      .select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type, isActive: accounts.isActive, isCash: accounts.isCash, position: pages.position })
      .from(accounts)
      .where(
        and(
          inCompany(accounts, ctx),
          containsText([accounts.code, accounts.name], filter.search),
          filter.type === undefined ? undefined : eq(accounts.type, filter.type),
          filter.isActive === undefined ? undefined : eq(accounts.isActive, filter.isActive),
          pages.after,
        ),
      )
      .orderBy(...pages.orderBy)
      .limit(pages.limit),
  );
  const sums = await db
    .select({ accountId: journalLines.accountId, net: sql<string>`sum(${journalLines.debit} - ${journalLines.credit})::text` })
    .from(journalLines)
    .where(and(inCompany(journalLines, ctx), inArray(journalLines.accountId, rows.map((row) => row.id))))
    .groupBy(journalLines.accountId);
  const netOf = new Map(sums.map(({ accountId, net }) => [accountId, net]));
  return {
    ...rest,
    rows: rows.map((row) => {
      const net = netOf.get(row.id) ?? "0";
      const isCredit = net.startsWith("-");
      return {
        ...row,
        balance: { side: isCredit ? "credit" : "debit", amount: createMoney(toMinorUnits(isCredit ? net.slice(1) : net, company.scale), company.functionalCurrency, company.scale) },
      };
    }),
  };
}

export interface ListedEntry {
  readonly id: string;
  readonly number: string;
  readonly entryDate: string;
  readonly memo: string | null;
  readonly sourceType: string;
  /** The record the entry was posted for. */
  readonly sourceId: string;
  /** The entry this one takes back. */
  readonly reversalOf: string | null;
  readonly lines: readonly { readonly accountId: string; readonly account: string; readonly contact: string | null; readonly side: "debit" | "credit"; readonly amount: Money }[];
}

/** Newest first, each with its lines. */
export async function pageJournalEntries(
  db: OzenoDb,
  ctx: Scope,
  filter: PageRequest & { readonly search?: string | undefined; readonly from?: string | undefined; readonly to?: string | undefined },
): Promise<Page<ListedEntry>> {
  const company = await getCompany(db, ctx);
  const pages = paging("journal", [[journalEntries.number, "bigint"]], "desc", filter);
  const { rows, ...rest } = pages.page(
    await db
      .select({
        id: journalEntries.id,
        number: journalEntries.number,
        entryDate: journalEntries.entryDate,
        memo: journalEntries.memo,
        sourceType: journalEntries.sourceType,
        sourceId: journalEntries.sourceId,
        // The same table under another name, which `valueOf` cannot give it.
        reversalOf: sql<bigint | null>`(SELECT o.number FROM ${journalEntries} o WHERE o.tenant_id = ${ctx.tenantId} AND o.company_id = ${ctx.companyId} AND o.id = ${outer(journalEntries.reversalOfId)})`.mapWith(journalEntries.number),
        position: pages.position,
      })
      .from(journalEntries)
      .where(
        and(
          inCompany(journalEntries, ctx),
          filter.search === undefined ? undefined : or(containsText([journalEntries.memo], filter.search), hasNumber(journalEntries.number, filter.search)),
          betweenDays(journalEntries.entryDate, filter.from, filter.to),
          pages.after,
        ),
      )
      .orderBy(...pages.orderBy)
      .limit(pages.limit),
  );
  const lines = await db
    .select({
      entryId: journalLines.entryId,
      accountId: journalLines.accountId,
      code: accounts.code,
      name: accounts.name,
      contact: valueOf(parties.name, parties, ctx, journalLines.partyId),
      debit: journalLines.debit,
      credit: journalLines.credit,
    })
    .from(journalLines)
    .innerJoin(accounts, and(inCompany(accounts, ctx), eq(accounts.id, journalLines.accountId)))
    .where(and(inCompany(journalLines, ctx), inArray(journalLines.entryId, rows.map((row) => row.id))))
    .orderBy(asc(journalLines.entryId), asc(journalLines.lineNo));
  return {
    ...rest,
    rows: rows.map((row) => ({
      ...row,
      number: row.number.toString(),
      reversalOf: row.reversalOf?.toString() ?? null,
      lines: lines
        .filter((line) => line.entryId === row.id)
        .map((line) => {
          const debit = toMinorUnits(line.debit, company.scale);
          const isDebit = debit !== 0n;
          return {
            accountId: line.accountId,
            account: `${line.code} ${line.name}`,
            contact: line.contact,
            side: isDebit ? "debit" : "credit",
            amount: createMoney(isDebit ? debit : toMinorUnits(line.credit, company.scale), company.functionalCurrency, company.scale),
          };
        }),
    })),
  };
}

export interface ListedPeriod {
  readonly id: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly status: string;
}

/** Oldest first. */
export async function pageFiscalPeriods(db: OzenoDb, ctx: Scope, filter: PageRequest & { readonly status?: string | undefined }): Promise<Page<ListedPeriod>> {
  const pages = paging("period", [[fiscalPeriods.startDate, "date"], [fiscalPeriods.id, "text"]], "asc", filter);
  const rows = await db
    .select({ id: fiscalPeriods.id, startDate: fiscalPeriods.startDate, endDate: fiscalPeriods.endDate, status: fiscalPeriods.status, position: pages.position })
    .from(fiscalPeriods)
    .where(and(inCompany(fiscalPeriods, ctx), filter.status === undefined ? undefined : eq(fiscalPeriods.status, filter.status), pages.after))
    .orderBy(...pages.orderBy)
    .limit(pages.limit);
  return pages.page(rows);
}
