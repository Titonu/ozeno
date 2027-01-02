import { and, asc, eq, or, sql } from "drizzle-orm";
import { createMoney, type Money } from "@ozeno/kernel";
import { betweenDays, containsText, hasNumber, inCompany, journalEntries, paging, parties, toMinorUnits, type OzenoDb, type Page, type PageRequest } from "@ozeno/kernel/db";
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

/** Newest document first. */
export async function pageInvoices(db: OzenoDb, ctx: Scope, filter: PageRequest & InvoiceFilter): Promise<Page<ListedInvoice>> {
  const pages = paging("invoice", [[invoices.issueDate, "date"], [invoices.id, "text"]], "desc", filter);
  const { rows, ...rest } = pages.page(
    await db
      .select({ id: invoices.id, number: invoices.number, contact: parties.name, position: pages.position })
      .from(invoices)
      .innerJoin(parties, and(inCompany(parties, ctx), eq(parties.id, invoices.partyId)))
      .where(
        and(
          inCompany(invoices, ctx),
          filter.search === undefined ? undefined : or(containsText([parties.name], filter.search), hasNumber(invoices.number, filter.search)),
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
    .select({ id: settlements.entryId, date: settlements.settledOn, amount: settlements.amount, reversedOn: settlements.reversedOn, sourceType: journalEntries.sourceType })
    .from(settlements)
    .innerJoin(journalEntries, and(inCompany(journalEntries, ctx), eq(journalEntries.id, settlements.entryId)))
    .where(and(inCompany(settlements, ctx), eq(settlements.invoiceId, invoice.id)))
    .orderBy(asc(journalEntries.number));
  return rows.map(({ amount, sourceType, ...row }) => ({
    ...row,
    amount: createMoney(toMinorUnits(amount, invoice.scale), invoice.currency, invoice.scale),
    isRecorded: sourceType === "payment",
  }));
}
