import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { subtractMoney, type AuditEvent, type JournalEntry } from "@ozeno/kernel";
import { computeInvoiceTotals, type Invoice } from "@ozeno/accounting";
import { findEntryDocuments, findListedInvoice, findPostingSettings, invoices, listPayments, pageInvoices, type EntryDocument } from "@ozeno/accounting/pg";
import { loadStages, opportunities, pipelineStages, salesOrderLines, salesOrders } from "@ozeno/crm/pg";
import { loadValuationAccounts, locations, products } from "@ozeno/inventory/pg";
import { isMatchedBill, purchaseOrderLines, purchaseOrders } from "@ozeno/purchase/pg";
import {
  accounts,
  journalEntries,
  loadJournalEntry,
  pageAuditEvents,
  pageJournalEntries,
  parties,
  RecordNotFoundError,
  fiscalPeriods,
  getCompany,
  inCompany,
  outer,
  journalLines,
  listFiscalPeriods,
  loadAccounts,
  pageContacts,
  toMinorUnits,
  type AuthorizedContext,
  type OzenoDb,
  type Permission,
} from "@ozeno/kernel/db";
import { isActive, paged, search, SHORT_LIST_LIMIT, type ListRead, type RecordRead } from "./page-parts.js";
import { needsSetup } from "./setup.js";
import { TRADE_LISTS, TRADE_RECORDS } from "./trade-pages.js";

/**
 * What each page reads for itself (specs/page-loading.spec.md §3). No role gets a field here that the
 * dashboard does not give it.
 */

export { SHORT_LIST_LIMIT };

/** Every permission that lets a caller open the workspace at all. */
export const WORKSPACE_READ_PERMISSIONS: readonly Permission[] = ["crm:read", "accounting:read", "inventory:read", "purchase:read"];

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

/** Each list by the name in its address. Who may read it is who gets it from the dashboard. */
export const LISTS: Readonly<Record<string, ListRead>> = {
  ...TRADE_LISTS,
  contacts: {
    permissions: ["crm:read", "accounting:read", "purchase:read"],
    run: (db, ctx, query) => pageContacts(db, ctx, z.object({ ...paged, ...search, ...isActive }).strict().parse(query)),
  },
  /** By date, then number, newest first. Without lines: the whole document is a record. */
  invoices: {
    permissions: ["accounting:read"],
    async run(db, ctx, query) {
      const filter = z
        .object({ ...paged, ...search, direction: z.enum(["customer_invoice", "vendor_bill"]).optional(), status: z.enum(["draft", "posted", "partially_paid", "paid", "voided"]).optional() })
        .strict()
        .parse(query);
      const { rows, ...rest } = await pageInvoices(db, ctx, filter);
      return {
        ...rest,
        rows: rows.map(({ invoice, number, contact }) => {
          const { id, direction, partyId, issueDate, dueDate, status, total, unpaid } = shownInvoice(invoice, number, false);
          return { id, ...(number === null ? {} : { number }), direction, partyId, contact, issueDate, dueDate, status, total, unpaid };
        }),
      };
    },
  },
  /** By number, newest first, each with what it is about. */
  journal: {
    permissions: ["accounting:read"],
    async run(db, ctx, query) {
      const { rows, ...rest } = await pageJournalEntries(db, ctx, z.object({ ...paged, ...search }).strict().parse(query));
      const documents = await findEntryDocuments(db, ctx, rows);
      return {
        ...rest,
        rows: rows.map((row) => ({
          id: row.id,
          number: row.number,
          entryDate: row.entryDate,
          about: entryAbout({ reverses: row.reversalOf, memo: row.memo, sourceType: row.sourceType }, documents.get(row.id)),
          // The debit side, which equals the credit side.
          amount: row.lines.filter((line) => line.side === "debit").reduce((sum, line) => addMoney(sum, line.amount), zeroLike(row.lines[0]?.amount)),
        })),
      };
    },
  },
};

/* ---- Accounting: documents, entries and the audit log ---- */

/** An invoice as people see it: with its number, each line's net amount, the total and what is left to pay. */
export function shownInvoice(invoice: Invoice, number: string | null | undefined, isMatched: boolean) {
  const { grandTotal: total, lineSubtotals } = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale);
  return {
    ...invoice,
    /** `net` is after the discount and before tax. */
    lines: invoice.lines.map((line, index) => ({ ...line, net: lineSubtotals[index]! })),
    ...(number === undefined || number === null ? {} : { number }),
    total,
    unpaid: subtractMoney(total, invoice.amountPaid),
    /** Its purchase order counts on it, so it cannot be voided. */
    isMatched,
  };
}

type Money = Invoice["amountPaid"];
const addMoney = (a: Money | undefined, b: Money): Money => (a === undefined ? b : { ...b, minorUnits: a.minorUnits + b.minorUnits });
const zeroLike = (money: Money | undefined): Money | undefined => (money === undefined ? undefined : { ...money, minorUnits: 0n });

/** What a journal entry is about, in the order the page has always decided it. The page puts it into words. */
function entryAbout(entry: { readonly reverses: string | null | undefined; readonly memo: string | null | undefined; readonly sourceType: string }, document: EntryDocument | undefined) {
  if (entry.reverses !== null && entry.reverses !== undefined) {
    return { kind: "reverses", number: entry.reverses };
  }
  if (entry.memo !== null && entry.memo !== undefined) {
    return { kind: "memo", text: entry.memo };
  }
  return document === undefined
    ? { kind: "source", sourceType: entry.sourceType }
    : { kind: document.kind, direction: document.direction, ...(document.number === null ? {} : { number: document.number }) };
}

/** "1000 Cash", by account id. */
async function accountLabels(db: OzenoDb, ctx: AuthorizedContext, ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const rows = ids.length === 0 ? [] : await db.select({ id: accounts.id, code: accounts.code, name: accounts.name }).from(accounts).where(and(inCompany(accounts, ctx), inArray(accounts.id, [...new Set(ids)])));
  return new Map(rows.map((row) => [row.id, `${row.code} ${row.name}`]));
}

const UNKNOWN_ACCOUNT = "Unknown account";

/** One whole invoice or bill, as the dashboard gave it, with the names its page shows. */
async function readInvoiceRecord(db: OzenoDb, ctx: AuthorizedContext, id: string) {
  const found = await findListedInvoice(db, ctx, id);
  if (found === undefined) {
    throw new RecordNotFoundError("Invoice not found");
  }
  const shown = shownInvoice(found.invoice, found.number, await isMatchedBill(db, ctx, id));
  const labels = await accountLabels(db, ctx, shown.lines.map((line) => line.revenueOrExpenseAccountId));
  const recorded = new Map((await listPayments(db, ctx, found.invoice)).map((payment) => [payment.id, payment.isRecorded]));
  return {
    ...shown,
    contact: found.contact,
    lines: shown.lines.map((line) => ({ ...line, account: labels.get(line.revenueOrExpenseAccountId) ?? UNKNOWN_ACCOUNT })),
    /** One that came from a bank statement is undone there, together with the match. */
    settlements: (shown.settlements ?? []).map((settlement) => ({ ...settlement, isRecorded: recorded.get(settlement.entryId) ?? false })),
  };
}

/** One journal entry with its lines, as the dashboard gave it, with the names its page shows. */
async function readEntryRecord(db: OzenoDb, ctx: AuthorizedContext, id: string) {
  const entry: JournalEntry | undefined = await loadJournalEntry(db, ctx, id);
  const [head] = await db
    .select({ number: journalEntries.number, memo: journalEntries.memo, sourceType: journalEntries.sourceType, sourceId: journalEntries.sourceId, reversalOfId: journalEntries.reversalOfId })
    .from(journalEntries)
    .where(and(inCompany(journalEntries, ctx), eq(journalEntries.id, id)));
  if (entry === undefined || head === undefined) {
    throw new RecordNotFoundError("Journal entry not found");
  }
  const numberOf = async (where: ReturnType<typeof eq>) => (await db.select({ number: journalEntries.number }).from(journalEntries).where(and(inCompany(journalEntries, ctx), where)))[0]?.number.toString();
  const reverses = head.reversalOfId === null ? undefined : await numberOf(eq(journalEntries.id, head.reversalOfId));
  const reversedBy = await numberOf(eq(journalEntries.reversalOfId, id));
  const labels = await accountLabels(db, ctx, entry.lines.map((line) => line.accountId));
  const document = (await findEntryDocuments(db, ctx, [{ id, sourceId: head.sourceId }])).get(id);
  return {
    ...entry,
    number: head.number.toString(),
    ...(head.memo === null ? {} : { memo: head.memo }),
    sourceType: head.sourceType,
    sourceId: head.sourceId,
    about: entryAbout({ reverses, memo: head.memo, sourceType: head.sourceType }, document),
    ...(reversedBy === undefined ? {} : { reversedBy }),
    lines: entry.lines.map((line) => ({ ...line, account: labels.get(line.accountId) ?? UNKNOWN_ACCOUNT })),
  };
}

/** One whole record by its kind. Who may read it is who may read its list. */
export const RECORDS: Readonly<Record<string, RecordRead>> = {
  ...TRADE_RECORDS,
  invoice: { permissions: ["accounting:read"], run: readInvoiceRecord },
  journal_entry: { permissions: ["accounting:read"], run: readEntryRecord },
};

/** The kinds of record a preview or an event can point to, in the order a later one wins an id two kinds share. */
export const NAME_KINDS = ["account", "party", "product", "location", "stage", "opportunity", "purchaseLine", "order", "invoice", "entry"] as const;
export type NameKind = (typeof NAME_KINDS)[number];

/**
 * What the reader may call the records with these ids, by kind. Each kind is looked up only when the reader
 * may read it, so no name is sent that the dashboard would not have sent. A warehouse keeper who cannot read
 * sales still gets the number of a sales order that is on the list of what to deliver, and of no other.
 */
export async function readNames(db: OzenoDb, ctx: AuthorizedContext, wanted: readonly string[]): Promise<Readonly<Record<NameKind, ReadonlyMap<string, string>>>> {
  const ids = [...new Set(wanted)];
  const names = Object.fromEntries(NAME_KINDS.map((kind) => [kind, new Map<string, string>()])) as Record<NameKind, Map<string, string>>;
  if (ids.length === 0) {
    return names;
  }
  const can = (...permissions: readonly Permission[]): boolean => permissions.some((permission) => ctx.permissions.has(permission));
  type Named = { readonly tenantId: AnyPgColumn; readonly companyId: AnyPgColumn; readonly id: AnyPgColumn };
  async function add(kind: NameKind, may: boolean, table: Named, name: ReturnType<typeof sql<string>>, only?: ReturnType<typeof sql>): Promise<void> {
    if (!may) {
      return;
    }
    const rows = await db.select({ id: sql<string>`${table.id}`, name }).from(table as typeof accounts).where(and(inCompany(table, ctx), inArray(table.id, ids), only));
    for (const row of rows) {
      names[kind].set(row.id, row.name);
    }
  }
  await add("account", can("accounting:read"), accounts, sql<string>`${accounts.code} || ' ' || ${accounts.name}`);
  await add("party", can("accounting:read", "crm:read", "purchase:read"), parties, sql<string>`${parties.name}`);
  await add("product", can("inventory:read"), products, sql<string>`${products.name}`);
  await add("location", can("inventory:read"), locations, sql<string>`${locations.name}`);
  await add("stage", can("crm:read"), pipelineStages, sql<string>`${pipelineStages.name}`);
  await add("opportunity", can("crm:read"), opportunities, sql<string>`${opportunities.title}`);
  if (can("purchase:read")) {
    // A line's id is unique only within its order, so an id used twice with different words stays an id.
    const lines = await db
      .select({ id: purchaseOrderLines.lineId, name: sql<string>`min(${purchaseOrderLines.description})` })
      .from(purchaseOrderLines)
      .where(and(inCompany(purchaseOrderLines, ctx), inArray(purchaseOrderLines.lineId, ids)))
      .groupBy(purchaseOrderLines.lineId)
      .having(sql`count(DISTINCT ${purchaseOrderLines.description}) = 1`);
    for (const line of lines) {
      names.purchaseLine.set(line.id, line.name);
    }
  }
  const toDeliver = sql`${salesOrders.status} IN ('confirmed', 'invoiced') AND EXISTS (SELECT 1 FROM ${salesOrderLines} l
     WHERE l.tenant_id = ${ctx.tenantId} AND l.company_id = ${ctx.companyId} AND l.order_id = ${outer(salesOrders.id)} AND l.product_id IS NOT NULL AND l.delivered_qty < l.quantity)`;
  await add("order", can("crm:read", "inventory:read"), salesOrders, sql<string>`'SO ' || ${salesOrders.number}`, can("crm:read") ? undefined : toDeliver);
  await add("order", can("purchase:read"), purchaseOrders, sql<string>`'PO ' || ${purchaseOrders.number}`);
  await add("invoice", can("accounting:read"), invoices, sql<string>`CASE WHEN ${invoices.direction} = 'vendor_bill' THEN 'Bill ' ELSE 'Invoice ' END || COALESCE(${invoices.number}::text, 'draft')`);
  await add("entry", can("accounting:read"), journalEntries, sql<string>`'Entry ' || ${journalEntries.number}`);
  return names;
}

/** The same names by id alone, for a list that does not say which kind each record is. */
async function recordNames(db: OzenoDb, ctx: AuthorizedContext, ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const names = await readNames(db, ctx, ids);
  return new Map(NAME_KINDS.flatMap((kind) => [...names[kind]]));
}

/** How many ids of one proposal are looked up. A preview holds far fewer. */
const MOST_NAMED = 5000;

/**
 * The names for the ids in a proposal's preview, as plain objects by kind. Every recorded value is tried as an
 * id: a value that is no id of a record the reader may read finds nothing.
 */
export async function readProposalNames(db: OzenoDb, ctx: AuthorizedContext, changes: readonly { readonly record: Readonly<Record<string, string | null>>; readonly fields: readonly { readonly before: string | null; readonly after: string | null }[] }[]) {
  const values = changes.flatMap((change) => [...Object.values(change.record), ...change.fields.flatMap((field) => [field.before, field.after])]);
  const ids = [...new Set(values.filter((value): value is string => value !== null && value !== "" && value.length <= 200 && !value.includes("\0")))].slice(0, MOST_NAMED);
  const names = await readNames(db, ctx, ids);
  return Object.fromEntries(NAME_KINDS.filter((kind) => names[kind].size > 0).map((kind) => [kind, Object.fromEntries(names[kind])]));
}

/** One page of the audit log, newest first, without what each event recorded. */
export async function readAuditLog(db: OzenoDb, ctx: AuthorizedContext, query: Readonly<Record<string, string | undefined>>) {
  const { rows, ...rest } = await pageAuditEvents(db, ctx, z.object(paged).strict().parse(query));
  const names = await recordNames(db, ctx, [...new Set(rows.map((event) => event.recordId))]);
  return {
    ...rest,
    rows: rows.map(({ payload: _payload, tenantId: _tenant, companyId: _company, ...event }: AuditEvent) => {
      const name = names.get(event.recordId);
      return { ...event, ...(name === undefined ? {} : { name }) };
    }),
  };
}
