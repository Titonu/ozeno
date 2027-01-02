import { useState } from "react";
import { formatAmount } from "@ozeno/zenui";
import { entryAbout, entryName, invoiceName } from "../documents";
import { moneyColumn } from "../money";
import { namesIn } from "../preview";
import { targetOf } from "../records";
import { inWords, statusOf } from "../status";
import { Button } from "../ui/Button";
import { LedgerTable } from "../ui/LedgerTable";
import { StateMark } from "../ui/StateMark";
import { BillForm, EntryPage, InvoicePage, JournalForm } from "./AccountingForms";
import type { ScreenProps } from "./shared";
import { TrialBalance } from "./TrialBalance";

type Page = "new-bill" | "new-entry" | { readonly invoice: string } | { readonly entry: string };

export function Accounting({ data, can, onSaved, openRecord, mayOpenRecord, target }: ScreenProps) {
  const [page, setPage] = useState<Page | null>(() => {
    const invoice = targetOf(target, "invoice");
    const entry = targetOf(target, "journal_entry");
    return invoice !== undefined ? { invoice } : entry !== undefined ? { entry } : null;
  });
  const close = () => setPage(null);
  if (page === "new-bill") {
    return <BillForm data={data} onSaved={onSaved} onClose={close} />;
  }
  if (page === "new-entry") {
    return <JournalForm data={data} onSaved={onSaved} onClose={close} />;
  }
  const invoice = page !== null && "invoice" in page ? data.invoices.find((candidate) => candidate.id === page.invoice) : undefined;
  if (invoice !== undefined) {
    return <InvoicePage key={invoice.id} invoice={invoice} data={data} can={can} onSaved={onSaved} onClose={close} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />;
  }
  const entry = page !== null && "entry" in page ? data.journalEntries.find((candidate) => candidate.id === page.entry) : undefined;
  if (entry !== undefined) {
    return <EntryPage entry={entry} data={data} onClose={close} />;
  }

  const names = new Map(data.parties.map((party) => [party.id, party.name]));
  const known = new Map(Object.values(namesIn(data)).flatMap((names) => [...names]));
  const mayAdd = can("accounting:write") && !data.needsSetup;
  const total = moneyColumn("Total", data.invoices.map((row) => row.total));
  const unpaid = moneyColumn("Left to pay", data.invoices.map((row) => row.unpaid));
  return (
    <>
      <h1 className="oz-title">Accounting</h1>
      <TrialBalance data={data} withNet />
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Invoices and bills</h2>
          {mayAdd && (
            <Button onClick={() => setPage("new-bill")}>
              New bill
            </Button>
          )}
        </div>
        <LedgerTable
          label="Invoices and bills"
          rows={[...data.invoices].sort((a, b) => b.issueDate.localeCompare(a.issueDate) || Number(b.number ?? 0) - Number(a.number ?? 0))}
          rowKey={(row) => row.id}
          mark={(row) => (statusOf("invoice", row.status).posted ? "posted" : null)}
          empty="No invoices or bills yet."
          columns={[
            {
              head: "Document",
              cell: (row) => (
                <Button kind="link" aria-label={`Open ${invoiceName(row)}`} onClick={() => setPage({ invoice: row.id })}>
                  {invoiceName(row)}
                </Button>
              ),
            },
            { head: "Customer or supplier", cell: (row) => names.get(row.partyId) ?? "Unknown contact" },
            { head: "Date", cell: (row) => row.issueDate },
            { head: "Due on", cell: (row) => row.dueDate ?? "" },
            { head: "Status", cell: (row) => statusOf("invoice", row.status).word },
            { head: total.head, num: true, cell: (row) => total.show(row.total) },
            { head: unpaid.head, num: true, cell: (row) => (row.status === "voided" ? "" : unpaid.show(row.unpaid)) },
          ]}
        />
      </section>
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Journal</h2>
          {mayAdd && (
            <Button onClick={() => setPage("new-entry")}>
              New entry
            </Button>
          )}
        </div>
        <LedgerTable
          label="Journal"
          rows={[...data.journalEntries].sort((a, b) => Number(b.number) - Number(a.number))}
          rowKey={(row) => row.id}
          empty="Nothing is posted yet."
          columns={[
            {
              head: "Entry",
              cell: (row) => (
                <Button kind="link" aria-label={`Open ${entryName(row)}`} onClick={() => setPage({ entry: row.id })}>
                  {row.number}
                </Button>
              ),
            },
            { head: "Date", cell: (row) => row.entryDate },
            { head: "About", wrap: true, cell: (row) => entryAbout(row, data) },
            { head: `Amount, ${data.currency}`, num: true, cell: (row) => formatAmount(row.lines.reduce((sum, line) => sum + BigInt(line.debit.minorUnits), 0n).toString(), data.scale) },
          ]}
        />
      </section>
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Audit log</h2>
          {data.auditChainValid ? <StateMark state="posted">Verified, no entry was changed</StateMark> : <StateMark state="stopped">An entry was changed or removed</StateMark>}
        </div>
        <LedgerTable
          label="Audit log"
          rows={[...data.auditChain].reverse()}
          rowKey={(event) => String(event.seq)}
          empty="Nothing is recorded yet."
          columns={[
            { head: "Entry", num: true, cell: (event) => event.seq },
            { head: "Record type", cell: (event) => inWords(event.entity) },
            { head: "Record", cell: (event) => known.get(event.recordId) ?? event.recordId },
            { head: "What happened", cell: (event) => inWords(event.action) },
            { head: "Done by", cell: (event) => event.actorId },
            { head: "Fingerprint", cell: (event) => <code title={event.hash}>{event.hash.replace(/^sha256:/, "").slice(0, 12)}…</code> },
          ]}
        />
      </section>
    </>
  );
}
