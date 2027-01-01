export type DocumentKind = "invoice" | "salesOrder" | "purchaseOrder";

export interface ShownStatus {
  readonly word: string;
  /** The ledger holds this document's posting, so it gets the Posted seal. */
  readonly posted: boolean;
}

const open = (word: string): ShownStatus => ({ word, posted: false });
const posted = (word: string): ShownStatus => ({ word, posted: true });

const STATUSES: Readonly<Record<DocumentKind, ReadonlyMap<string, ShownStatus>>> = {
  invoice: new Map([
    ["draft", open("Draft")],
    ["posted", posted("Posted")],
    ["partially_paid", posted("Partly paid")],
    ["paid", posted("Paid")],
    ["voided", open("Void")],
  ]),
  salesOrder: new Map([
    ["draft", open("Draft")],
    ["sent", open("Sent")],
    ["confirmed", open("Confirmed")],
    ["invoiced", posted("Invoiced")],
    ["cancelled", open("Cancelled")],
  ]),
  purchaseOrder: new Map([
    ["rfq", open("Quote requested")],
    ["sent", open("Sent")],
    ["confirmed", open("Confirmed")],
    ["partially_received", open("Partly received")],
    ["received", open("Received")],
    ["billed", posted("Billed")],
    ["cancelled", open("Cancelled")],
  ]),
};

/** Turns a code such as `stage_default` into words: "Stage default". */
export function inWords(code: string): string {
  const text = code.replace(/[_.]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What to show for a status. One this list does not know is shown as text, without the seal. */
export function statusOf(kind: DocumentKind, status: string): ShownStatus {
  return STATUSES[kind].get(status) ?? open(inWords(status));
}
