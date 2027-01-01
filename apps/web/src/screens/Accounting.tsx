import { inWords, statusOf } from "../status";
import { LedgerTable } from "../ui/LedgerTable";
import { StateMark } from "../ui/StateMark";
import type { ScreenProps } from "./shared";
import { TrialBalance } from "./TrialBalance";

export function Accounting({ data }: ScreenProps) {
  const names = new Map(data.parties.map((party) => [party.id, party.name]));
  return (
    <>
      <h1 className="oz-title">Accounting</h1>
      <TrialBalance data={data} withNet />
      <section>
        <h2 className="oz-section">Invoices and bills</h2>
        <LedgerTable
          label="Invoices and bills"
          rows={data.invoices}
          rowKey={(invoice) => invoice.id}
          mark={(invoice) => (statusOf("invoice", invoice.status).posted ? "posted" : null)}
          empty="No invoices or bills yet."
          columns={[
            { head: "Number", cell: (invoice) => invoice.number ?? "Not assigned" },
            { head: "Type", cell: (invoice) => (invoice.direction === "vendor_bill" ? "Bill" : "Invoice") },
            { head: "Customer or supplier", cell: (invoice) => names.get(invoice.partyId) ?? invoice.partyId },
            { head: "Date", cell: (invoice) => invoice.issueDate },
            { head: "Status", cell: (invoice) => statusOf("invoice", invoice.status).word },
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
            { head: "Record", cell: (event) => event.recordId },
            { head: "What happened", cell: (event) => inWords(event.action) },
            { head: "Done by", cell: (event) => event.actorId },
            { head: "Fingerprint", cell: (event) => <code title={event.hash}>{event.hash.replace(/^sha256:/, "").slice(0, 12)}…</code> },
          ]}
        />
      </section>
    </>
  );
}
