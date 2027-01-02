import { asc, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { findPostingSettings } from "@ozeno/accounting/pg";
import { loadStages, pipelineStages } from "@ozeno/crm/pg";
import { loadValuationAccounts, locations, pageProducts } from "@ozeno/inventory/pg";
import {
  accounts,
  fiscalPeriods,
  getCompany,
  inCompany,
  journalLines,
  listFiscalPeriods,
  loadAccounts,
  pageContacts,
  toMinorUnits,
  type AuthorizedContext,
  type OzenoDb,
  type Permission,
} from "@ozeno/kernel/db";
import { needsSetup } from "./setup.js";

/**
 * What each page reads for itself (specs/page-loading.spec.md §3). No role gets a field here that the
 * dashboard does not give it.
 */

/** Lists that people set up by hand hold this many rows at most. */
export const SHORT_LIST_LIMIT = 2000;

/** The accounts that documents post to by themselves. Absent before setup. */
export async function readSettingAccounts(db: OzenoDb, ctx: AuthorizedContext) {
  const posting = await findPostingSettings(db, ctx);
  const stock = await loadValuationAccounts(db, ctx);
  return {
    stockInterimAccountId: stock?.stockInterimAccountId,
    settingAccounts:
      posting === undefined
        ? undefined
        : {
            ...posting.accounts,
            inventoryAssetAccountId: stock?.inventoryAssetAccountId,
            stockInterimAccountId: stock?.stockInterimAccountId,
            salesAccountId: posting.salesAccountId,
            openingBalanceAccountId: posting.openingBalanceAccountId,
          },
  };
}

/**
 * What every page needs, with the short lists. A list the caller may not read is absent. So is one that
 * is longer than `limit`, and `tooLong` names it: the pages that need it say so, and the others still open.
 */
export async function readWorkspace(db: OzenoDb, ctx: AuthorizedContext, limit = SHORT_LIST_LIMIT): Promise<Record<string, unknown>> {
  const can = (permission: Permission): boolean => ctx.permissions.has(permission);
  const company = await getCompany(db, ctx);
  const tooLong: string[] = [];
  /** Counts first, so a list that is too long is never loaded. */
  async function short<T>(name: string, permission: Permission, table: { readonly tenantId: AnyPgColumn; readonly companyId: AnyPgColumn }, load: () => Promise<readonly T[]>): Promise<readonly T[] | undefined> {
    if (!can(permission)) {
      return undefined;
    }
    if ((await db.$count(table as typeof accounts, inCompany(table, ctx))) > limit) {
      tooLong.push(name);
      return undefined;
    }
    return load();
  }
  return {
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    currency: company.functionalCurrency,
    scale: company.scale,
    needsSetup: await needsSetup(db, ctx),
    ...(can("accounting:read") ? await readSettingAccounts(db, ctx) : {}),
    accounts: await short("accounts", "accounting:read", accounts, () => loadAccounts(db, ctx)),
    fiscalPeriods: await short("fiscalPeriods", "accounting:read", fiscalPeriods, () => listFiscalPeriods(db, ctx)),
    pipelineStages: await short("pipelineStages", "crm:read", pipelineStages, async () =>
      (await loadStages(db, ctx)).map(({ id, name, sequence, category, defaultProbabilityBps }) => ({ id, name, sequence, category, defaultProbabilityBps })),
    ),
    locations: await short("locations", "inventory:read", locations, async () => {
      const rows = await db
        .select({ id: locations.id, code: locations.code, name: locations.name, type: locations.type, parentLocationId: locations.parentLocationId, isActive: locations.isActive })
        .from(locations)
        .where(inCompany(locations, ctx))
        .orderBy(asc(locations.id));
      return rows.map(({ parentLocationId, ...row }) => ({ ...row, ...(parentLocationId === null ? {} : { parentLocationId }) }));
    }),
    tooLong,
  };
}

/** The balance of every account that has a line, added up in PostgreSQL. The same shape as `computeTrialBalance`. */
export async function readTrialBalance(db: OzenoDb, ctx: AuthorizedContext) {
  const { scale } = await getCompany(db, ctx);
  const rows = await db
    .select({ accountId: journalLines.accountId, debit: sql<string>`sum(${journalLines.debit})::text`, credit: sql<string>`sum(${journalLines.credit})::text` })
    .from(journalLines)
    .where(inCompany(journalLines, ctx))
    .groupBy(journalLines.accountId);
  const balances = rows
    .map((row) => {
      const debitTotal = toMinorUnits(row.debit, scale);
      const creditTotal = toMinorUnits(row.credit, scale);
      return { accountId: row.accountId, debitTotal, creditTotal, netDebitMinusCredit: debitTotal - creditTotal };
    })
    // In the order of `computeTrialBalance`, which PostgreSQL's collation may not share.
    .sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  const totalDebits = balances.reduce((sum, row) => sum + row.debitTotal, 0n);
  const totalCredits = balances.reduce((sum, row) => sum + row.creditTotal, 0n);
  return { accounts: balances, totalDebits, totalCredits, isBalanced: totalDebits === totalCredits };
}

/* ---- Lists in pages ---- */

/** A query string holds only text. */
const paged = {
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(8_000).optional(),
};
const search = { search: z.string().trim().min(1).max(200).optional() };
const isActive = { isActive: z.enum(["true", "false"]).transform((value) => value === "true").optional() };

interface ListRead {
  readonly permissions: readonly Permission[];
  /** Filters it does not know are refused by name. */
  readonly run: (db: OzenoDb, ctx: AuthorizedContext, query: Readonly<Record<string, string>>) => Promise<{ readonly rows: readonly unknown[]; readonly nextCursor?: string }>;
}

/** Each list by the name in its address. Who may read it is who gets it from the dashboard. */
export const LISTS: Readonly<Record<string, ListRead>> = {
  contacts: {
    permissions: ["crm:read", "accounting:read", "purchase:read"],
    run: (db, ctx, query) => pageContacts(db, ctx, z.object({ ...paged, ...search, ...isActive }).strict().parse(query)),
  },
  /** By code, with the fields the agent's read has. The forms that choose a product need no more. */
  products: {
    permissions: ["inventory:read"],
    run: (db, ctx, query) => pageProducts(db, ctx, z.object({ ...paged, ...search, ...isActive }).strict().parse(query)),
  },
};
