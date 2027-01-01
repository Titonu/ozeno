import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { statusOf, type DocumentKind } from "../src/status";
import { LedgerTable } from "../src/ui/LedgerTable";

/** Every status the modules define, and whether the ledger holds its posting. */
const EXPECTED: Readonly<Record<DocumentKind, Readonly<Record<string, boolean>>>> = {
  invoice: { draft: false, posted: true, partially_paid: true, paid: true, voided: false },
  salesOrder: { draft: false, sent: false, confirmed: false, invoiced: true, cancelled: false },
  purchaseOrder: { rfq: false, sent: false, confirmed: false, partially_received: false, received: false, billed: true, cancelled: false },
};

const cases = Object.entries(EXPECTED).flatMap(([kind, statuses]) =>
  Object.entries(statuses).map(([status, posted]) => [kind as DocumentKind, status, posted] as const),
);

describe("I-UI-07: the Posted seal", () => {
  it.each(cases)("%s %s: %s", (kind, status, posted) => {
    const shown = statusOf(kind, status);
    expect(shown.posted).toBe(posted);
    expect(shown.word).toMatch(/^[A-Z][a-z ]+$/);
    const html = renderToStaticMarkup(
      <LedgerTable
        label="Documents"
        rows={[status]}
        rowKey={(row) => row}
        mark={(row) => (statusOf(kind, row).posted ? "posted" : null)}
        columns={[{ head: "Status", cell: (row) => statusOf(kind, row).word }]}
        empty="None"
      />,
    );
    expect(html.includes("oz-state--posted")).toBe(posted);
  });

  it.each(["settled", "constructor", "__proto__", "POSTED", ""])("an unknown status %j gets none", (status) => {
    for (const kind of ["invoice", "salesOrder", "purchaseOrder"] as const) {
      expect(statusOf(kind, status).posted).toBe(false);
    }
  });
});
