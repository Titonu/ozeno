import type { EntryAboutDto, InvoiceDto, JournalEntryDto } from "./api";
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

/** What a journal entry is about, for a list and for the title of its page. */
export function aboutWords(about: EntryAboutDto): string {
  switch (about.kind) {
    case "reverses":
      return `Reverses entry ${about.number}`;
    case "memo":
      return about.text;
    case "invoice":
      return invoiceName(about);
    case "payment":
      return `Payment of ${invoiceName(about).toLowerCase()}`;
    case "source":
      return SOURCES.get(about.sourceType) ?? inWords(about.sourceType);
  }
}
