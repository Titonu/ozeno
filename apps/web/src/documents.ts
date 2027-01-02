import type { DashboardData, InvoiceDto, JournalEntryDto } from "./api";
import { inWords } from "./status";

/** What people call each record. An id is never shown. */

export const saleName = (order: { readonly number: string }): string => `SO ${order.number}`;
export const purchaseName = (order: { readonly number: string }): string => `PO ${order.number}`;
export const invoiceName = (invoice: Pick<InvoiceDto, "direction" | "number">): string => `${invoice.direction === "vendor_bill" ? "Bill" : "Invoice"} ${invoice.number ?? "draft"}`;
export const entryName = (entry: Pick<JournalEntryDto, "number">): string => `Entry ${entry.number}`;

/** "Titanium Bolt", or "Titanium Bolt and 2 more" */
export function linesInWords(lines: readonly { readonly description: string }[]): string {
  const [first, ...rest] = lines;
  return first === undefined ? "" : `${first.description}${rest.length === 0 ? "" : ` and ${rest.length} more`}`;
}

const SOURCES: ReadonlyMap<string, string> = new Map([
  ["journal", "Journal entry"],
  ["stock_move", "Stock movement"],
  ["opening_stock", "Opening stock"],
]);

/** What a journal entry is about, for a list. */
export function entryAbout(entry: JournalEntryDto, data: Pick<DashboardData, "invoices" | "journalEntries">): string {
  const reversed = entry.reversalOfId === undefined ? undefined : data.journalEntries.find((candidate) => candidate.id === entry.reversalOfId);
  if (reversed !== undefined) {
    return `Reverses entry ${reversed.number}`;
  }
  if (entry.memo !== undefined) {
    return entry.memo;
  }
  const invoice = data.invoices.find((candidate) => candidate.id === entry.sourceId);
  if (invoice !== undefined) {
    return invoiceName(invoice);
  }
  const paid = data.invoices.find((candidate) => candidate.settlements?.some((settlement) => settlement.entryId === entry.id));
  return paid === undefined ? (SOURCES.get(entry.sourceType) ?? inWords(entry.sourceType)) : `Payment of ${invoiceName(paid).toLowerCase()}`;
}
