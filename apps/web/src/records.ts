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

/** The record a screen starts on, when it was opened for one of these kinds. */
export const targetOf = (target: RecordTarget | undefined, kind: RecordKind): string | undefined => (target?.kind === kind ? target.id : undefined);
