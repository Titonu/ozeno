import type { DashboardData } from "./api";
import type { WorkspaceId } from "./Menu";

/** The records one page can open on another (specs/record-page.spec.md §3). */
export type RecordKind = "sales_order" | "purchase_order" | "invoice" | "journal_entry" | "proposal";

export interface RecordTarget {
  readonly kind: RecordKind;
  readonly id: string;
}

/** The page each kind of record is on. */
export const RECORD_WORKSPACE: Readonly<Record<RecordKind, WorkspaceId>> = {
  sales_order: "sales",
  purchase_order: "purchasing",
  invoice: "accounting",
  journal_entry: "accounting",
  proposal: "approvals",
};

/** A record whose page loads it by itself, and says so when it is gone. The others are looked for in the dashboard. */
export const loadsItself = (kind: RecordKind): boolean => kind === "invoice" || kind === "journal_entry";

/** Whether the loaded data holds the record. A proposal is loaded by its own page, so it is never missed here. */
export function holdsRecord(data: DashboardData, { kind, id }: RecordTarget): boolean {
  const lists: Readonly<Record<Exclude<RecordKind, "proposal">, readonly { readonly id: string }[]>> = {
    sales_order: data.salesOrders,
    purchase_order: data.purchaseOrders,
    invoice: data.invoices,
    journal_entry: data.journalEntries,
  };
  return kind === "proposal" || lists[kind].some((record) => record.id === id);
}

/** The record a screen starts on, when it was opened for one of these kinds. */
export const targetOf = (target: RecordTarget | undefined, kind: RecordKind): string | undefined => (target?.kind === kind ? target.id : undefined);
