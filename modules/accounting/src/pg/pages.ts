import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { createMoney, type Money } from "@ozeno/kernel";
import { betweenDays, containsText, hasNumber, inCompany, journalEntries, paging, parties, toMinorUnits, valueOf, type OzenoDb, type Page, type PageRequest } from "@ozeno/kernel/db";
import type { Invoice, InvoiceStatus } from "../index.js";
import { loadInvoices, type Scope } from "./load.js";
import { invoices, settlements } from "./tables.js";

/** Paged lists (specs/mcp-server.spec.md §4). */

export interface ListedInvoice {
  /** Without its number, which a draft does not have. */
  readonly invoice: Invoice;
  readonly number: string | null;
  readonly contact: string;
}

export interface InvoiceFilter {
  readonly search?: string | undefined;
  readonly direction?: Invoice["direction"] | undefined;
  readonly status?: InvoiceStatus | undefined;
  readonly partyId?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

/** The same rule as `derivedStatus` in load.ts, for PostgreSQL to filter by. */
const shownStatus = sql`(CASE WHEN ${invoices.status} <> 'posted' THEN ${invoices.status}
  ELSE (SELECT CASE WHEN COALESCE(sum(s.amount), 0) = 0 THEN 'posted' WHEN sum(s.amount) >= ${invoices.grandTotal} THEN 'paid' ELSE 'partially_paid' END
          FROM ${settlements} s
         WHERE s.tenant_id = ${invoices.tenantId} AND s.company_id = ${invoices.companyId} AND s.invoice_id = ${invoices.id} AND s.reversed_on IS NULL) END)`;

/** Newest day first, and on one day the highest number first. A draft has no number and comes after them. */
export async function pageInvoices(db: OzenoDb, ctx: Scope, filter: PageRequest & InvoiceFilter): Promise<Page<ListedInvoice>> {
  // The expression of the index `invoices_order`.
  const pages = paging("invoice", [[invoices.issueDate, "date"], [sql`COALESCE(${invoices.number}, 0)`, "bigint"], [invoices.id, "text"]], "desc", filter);
  // Every invoice has its contact.
  const contact = valueOf(parties.name, parties, ctx, invoices.partyId) as SQL<string>;
  const { rows, ...rest } = pages.page(
    await db
      .select({ id: invoices.id, number: invoices.number, contact, position: pages.position })
      .from(invoices)
      .where(
        and(
          inCompany(invoices, ctx),
          filter.search === undefined ? undefined : or(containsText([contact], filter.search), hasNumber(invoices.number, filter.search)),
          filter.direction === undefined ? undefined : eq(invoices.direction, filter.direction),
          filter.status === undefined ? undefined : sql`${shownStatus} = ${filter.status}`,
          filter.partyId === undefined ? undefined : eq(invoices.partyId, filter.partyId),
          betweenDays(invoices.issueDate, filter.from, filter.to),
          pages.after,
        ),
      )
      .orderBy(...pages.orderBy)
      .limit(pages.limit),
  );
  const loaded = new Map((await loadInvoices(db, ctx, rows.map((row) => row.id))).map((invoice) => [invoice.id, invoice]));
  return { ...rest, rows: rows.map((row) => ({ invoice: loaded.get(row.id)!, number: row.number?.toString() ?? null, contact: row.contact })) };
}

/** Undefined when the company has no such invoice. */
export async function findListedInvoice(db: OzenoDb, ctx: Scope, id: string): Promise<ListedInvoice | undefined> {
  const [row] = await db
    .select({ number: invoices.number, contact: parties.name })
    .from(invoices)
    .innerJoin(parties, and(inCompany(parties, ctx), eq(parties.id, invoices.partyId)))
    .where(and(inCompany(invoices, ctx), eq(invoices.id, id)));
  const [invoice] = await loadInvoices(db, ctx, [id]);
  return row === undefined || invoice === undefined ? undefined : { invoice, number: row.number?.toString() ?? null, contact: row.contact };
}

export interface ListedPayment {
  readonly id: string;
  readonly date: string;
  readonly amount: Money;
  readonly reversedOn: string | null;
  /** False for one that came from a bank statement: it is undone there, together with the match. */
  readonly isRecorded: boolean;
}

/** The payments of one invoice, in the order they were posted. */
export async function listPayments(db: OzenoDb, ctx: Scope, invoice: Invoice): Promise<readonly ListedPayment[]> {
  const rows = await db
    .select({ id: settlements.entryId, date: settlements.settledOn, amount: settlements.amount, reversedOn: settlements.reversedOn, sourceType: valueOf(journalEntries.sourceType, journalEntries, ctx, settlements.entryId) })
    .from(settlements)
    .where(and(inCompany(settlements, ctx), eq(settlements.invoiceId, invoice.id)))
    .orderBy(asc(valueOf(journalEntries.number, journalEntries, ctx, settlements.entryId)));
  return rows.map(({ amount, sourceType, ...row }) => ({
    ...row,
    amount: createMoney(toMinorUnits(amount, invoice.scale), invoice.currency, invoice.scale),
    isRecorded: sourceType === "payment",
  }));
}

/** The invoice or bill a journal entry belongs to: it posted the document, or it is a payment of it. */
export interface EntryDocument {
  readonly kind: "invoice" | "payment";
  readonly direction: Invoice["direction"];
  readonly number: string | null;
}

/** By entry id, for the entries given. An entry that posted a document is named for that, not for a payment. */
export async function findEntryDocuments(db: OzenoDb, ctx: Scope, entries: readonly { readonly id: string; readonly sourceId: string }[]): Promise<ReadonlyMap<string, EntryDocument>> {
  if (entries.length === 0) {
    return new Map();
  }
  const posted = await db
    .select({ id: invoices.id, direction: invoices.direction, number: invoices.number })
    .from(invoices)
    .where(and(inCompany(invoices, ctx), inArray(invoices.id, entries.map((entry) => entry.sourceId))));
  const paid = await db
    .select({ entryId: settlements.entryId, direction: valueOf(invoices.direction, invoices, ctx, settlements.invoiceId) as SQL<string>, number: valueOf(invoices.number, invoices, ctx, settlements.invoiceId) })
    .from(settlements)
    .where(and(inCompany(settlements, ctx), inArray(settlements.entryId, entries.map((entry) => entry.id))))
    .orderBy(asc(settlements.invoiceId));
  const byInvoice = new Map(posted.map((row) => [row.id, row]));
  // One entry can pay several invoices. It is named for the first of them by id, as the page has always done.
  const byEntry = new Map([...paid].reverse().map((row) => [row.entryId, row]));
  const found = new Map<string, EntryDocument>();
  for (const entry of entries) {
    const invoice = byInvoice.get(entry.sourceId);
    const payment = byEntry.get(entry.id);
    const of = invoice ?? payment;
    if (of !== undefined) {
      found.set(entry.id, { kind: invoice === undefined ? "payment" : "invoice", direction: of.direction as Invoice["direction"], number: of.number?.toString() ?? null });
    }
  }
  return found;
}
