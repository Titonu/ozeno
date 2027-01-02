import { useState } from "react";
import { formatAmount, formatBps, formatMinorUnits } from "@ozeno/zenui";
import { newId, runAction, type DashboardData, type InvoiceDto, type JournalEntryDto, type LedgerLineDto } from "../api";
import { contactOptions, freeAccounts, moneyAccounts } from "../choices";
import { localToday } from "../dates";
import { entryAbout, entryName, invoiceName } from "../documents";
import { moneyColumn } from "../money";
import { Typed, typedAmount } from "../typed";
import { Button } from "../ui/Button";
import { FormPage } from "../ui/FormPage";
import { DateInput, NumberInput, SelectInput, TextInput } from "../ui/inputs";
import { LedgerTable } from "../ui/LedgerTable";
import { LinesInput } from "../ui/LinesInput";
import { pricedFigures, readPricedLine, useLines } from "./documentLines";
import { DocumentStatus, RecordPage } from "./RecordPage";
import { Trail } from "./Trail";
import { WhereItStands } from "./WhereItStands";
import { contactHelp } from "./SalesForms";
import type { ScreenProps } from "./shared";

interface FormProps extends Pick<ScreenProps, "onSaved"> {
  readonly data: DashboardData;
  readonly onClose: () => void;
}

const contactOf = (data: DashboardData, id: string) => data.parties.find((party) => party.id === id)?.name ?? "Unknown contact";

export function BillForm({ data, onSaved, onClose }: FormProps) {
  const [id] = useState(newId);
  const [partyId, setPartyId] = useState("");
  const [issueDate, setIssueDate] = useState(localToday);
  const [dueDate, setDueDate] = useState("");
  const input = useLines({ description: "", accountId: "", quantity: "1", unitPriceMinor: "", taxRateBps: "0" });
  const figures = pricedFigures(input.lines, data.scale);

  const save = async () => {
    const typed = new Typed(data.scale);
    const lines = input.lines.map((line, index) => ({ description: line["description"] ?? "", accountId: line["accountId"] ?? "", ...readPricedLine(typed, line, index) }));
    typed.check();
    await runAction("accounting.bill.post", { id, partyId, issueDate, ...(dueDate === "" ? {} : { dueDate }), lines });
  };
  return (
    <FormPage
      title="New bill"
      intro="For services and other expenses. Goods you keep in stock are billed from their purchase order."
      action="Post bill"
      save={save}
      onSaved={() => onSaved(`Bill from ${contactOf(data, partyId)} posted`, true)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <SelectInput label="Supplier" choose="Choose a contact" autoFocus options={contactOptions(data)} {...contactHelp(data)} value={partyId} onChange={setPartyId} {...error("partyId")} />
          <DateInput label="Bill date" value={issueDate} onChange={setIssueDate} {...error("issueDate")} />
          <DateInput label="Due on" optional value={dueDate} onChange={setDueDate} {...error("dueDate")} />
          <LinesInput
            label="Lines"
            {...input}
            error={error}
            columns={[
              { key: "description", head: "Description", maxLength: 500 },
              { key: "accountId", head: "Account", options: freeAccounts(data) },
              { key: "quantity", head: "Quantity", num: true },
              { key: "unitPriceMinor", head: `Price, ${data.currency}`, num: true },
              { key: "taxRateBps", head: "Tax, %", num: true },
            ]}
            result={{ head: `Amount, ${data.currency}`, of: figures.ofLine }}
            totals={figures.totals}
          />
        </>
      )}
    </FormPage>
  );
}

export function JournalForm({ data, onSaved, onClose }: FormProps) {
  const [id] = useState(newId);
  const [entryDate, setEntryDate] = useState(localToday);
  const [memo, setMemo] = useState("");
  const input = useLines({ accountId: "", debit: "", credit: "" }, 2);
  const sum = (side: "debit" | "credit") => input.lines.reduce((total, line) => total + BigInt(typedAmount(line[side] ?? "", data.scale) ?? "0"), 0n);
  const [debit, credit] = [sum("debit"), sum("credit")];
  const show = (minor: bigint) => formatAmount(minor.toString(), data.scale);

  const save = async () => {
    const typed = new Typed(data.scale);
    const lines = input.lines.map((line, index) => {
      const side = (line["debit"] ?? "").trim() === "" ? "credit" : "debit";
      if (side === "debit" && (line["credit"] ?? "").trim() !== "") {
        typed.wrong(`lines.${index}.credit`, "Use debit or credit, not both");
      }
      return { accountId: line["accountId"] ?? "", side, amountMinor: typed.amount(`lines.${index}.${side}`, line[side] ?? "", true) };
    });
    typed.check();
    await runAction("accounting.journal.post", { id, entryDate, memo, lines });
  };
  return (
    <FormPage
      title="New journal entry"
      intro="For what no document covers, such as a bank fee or money the owner put in. It cannot be changed once posted. To correct it, post the opposite."
      action="Post entry"
      save={save}
      onSaved={() => onSaved(`${memo.trim()} posted`, true)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <DateInput label="Date" value={entryDate} onChange={setEntryDate} {...error("entryDate")} />
          <TextInput label="What is it for?" autoFocus maxLength={500} value={memo} onChange={setMemo} {...error("memo")} />
          <LinesInput
            label="Lines"
            {...input}
            min={2}
            error={error}
            columns={[
              { key: "accountId", head: "Account", options: freeAccounts(data) },
              { key: "debit", head: `Debit, ${data.currency}`, num: true, optional: true },
              { key: "credit", head: `Credit, ${data.currency}`, num: true, optional: true },
            ]}
            totals={[
              ["Debit", show(debit)],
              ["Credit", show(credit)],
              ["Difference, must be zero", show(debit - credit)],
            ]}
          />
        </>
      )}
    </FormPage>
  );
}

function PaymentForm({ invoice, data, onSaved, onClose }: FormProps & { readonly invoice: InvoiceDto }) {
  const accounts = moneyAccounts(data);
  const [id] = useState(newId);
  const [amount, setAmount] = useState(() => formatAmount(invoice.unpaid.minorUnits, invoice.unpaid.scale));
  const [paymentDate, setPaymentDate] = useState(localToday);
  const [accountId, setAccountId] = useState(accounts.length === 1 ? accounts[0]!.value : "");
  const name = invoiceName(invoice);
  const incoming = invoice.direction === "customer_invoice";

  const save = async () => {
    const typed = new Typed(data.scale);
    const amountMinor = typed.amount("amountMinor", amount, true);
    typed.check();
    await runAction("accounting.payment.record", { id, invoiceId: invoice.id, amountMinor, paymentDate, accountId });
  };
  return (
    <FormPage
      title={`Record a payment of ${name.toLowerCase()}`}
      intro={`For money that ${contactOf(data, invoice.partyId)} ${incoming ? "already paid you" : "has already received from you"}. Ozeno never moves money.`}
      action="Record payment"
      save={save}
      onSaved={() => onSaved(`Payment of ${name.toLowerCase()} recorded`, true)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <NumberInput label={`Amount, ${data.currency}`} help={`${formatMinorUnits(invoice.unpaid.minorUnits, invoice.unpaid.currency, invoice.unpaid.scale)} is left to pay.`} autoFocus value={amount} onChange={setAmount} {...error("amountMinor")} />
          <DateInput label="Paid on" value={paymentDate} onChange={setPaymentDate} {...error("paymentDate")} />
          <SelectInput label={incoming ? "Received in" : "Paid from"} choose="Choose a bank or cash account" options={accounts} value={accountId} onChange={setAccountId} {...error("accountId")} />
        </>
      )}
    </FormPage>
  );
}

type Settlement = NonNullable<InvoiceDto["settlements"]>[number];

/** Voids a document or takes a payment back: a mirrored entry on a date the person chooses. */
function TakeBackForm({ title, intro, action, dateField, save, done, onSaved, onClose }: Pick<FormProps, "onSaved" | "onClose"> & { readonly title: string; readonly intro: string; readonly action: string; readonly dateField: string; readonly save: (date: string) => Promise<unknown>; readonly done: string }) {
  const [date, setDate] = useState(localToday);
  return (
    <FormPage title={title} intro={intro} action={action} danger closeLabel="Go back" save={() => save(date)} onSaved={() => onSaved(done, true)} onClose={onClose}>
      {(error) => <DateInput label="Date" help="The opposite entry is posted on this date." value={date} onChange={setDate} {...error(dateField)} />}
    </FormPage>
  );
}

/** One invoice or bill with its lines and payments, and what can be done with it now. */
export function InvoicePage({ invoice, data, can, onSaved, onClose, openRecord, mayOpenRecord }: FormProps & Pick<ScreenProps, "can" | "openRecord" | "mayOpenRecord"> & { readonly invoice: InvoiceDto }) {
  const [page, setPage] = useState<"pay" | "void" | Settlement | null>(null);
  const back = () => setPage(null);
  const name = invoiceName(invoice);
  const contact = contactOf(data, invoice.partyId);
  const show = (amount: InvoiceDto["total"]) => formatMinorUnits(amount.minorUnits, amount.currency, amount.scale);
  if (page === "pay") {
    return <PaymentForm invoice={invoice} data={data} onSaved={onSaved} onClose={back} />;
  }
  if (page === "void") {
    return (
      <TakeBackForm
        title={`Void ${name.toLowerCase()}?`}
        intro={`This posts the opposite of ${name.toLowerCase()}, so every account goes back to where it was. Both stay on record, and it cannot be undone.`}
        action={`Void ${name.toLowerCase()}`}
        dateField="voidDate"
        save={(voidDate) => runAction("accounting.invoice.void", { invoiceId: invoice.id, voidDate })}
        done={`${name} voided`}
        onSaved={onSaved}
        onClose={back}
      />
    );
  }
  if (page !== null) {
    return (
      <TakeBackForm
        title={`Reverse the payment of ${show(page.amount)}?`}
        intro={`Do this when the payment of ${page.date} was recorded by mistake. It posts the opposite entry, and ${name.toLowerCase()} is open again. Ozeno never moves money.`}
        action="Reverse payment"
        dateField="reversalDate"
        save={(reversalDate) => runAction("accounting.payment.reverse", { paymentId: page.entryId, reversalDate })}
        done={`Payment of ${show(page.amount)} reversed`}
        onSaved={onSaved}
        onClose={back}
      />
    );
  }

  const accounts = new Map(data.accounts.map((account) => [account.id, `${account.code} ${account.name}`]));
  const entries = new Map(data.journalEntries.map((entry) => [entry.id, entry]));
  const payments = invoice.settlements ?? [];
  const price = moneyColumn("Price", invoice.lines.map((line) => line.unitPrice));
  const net = moneyColumn("Amount", invoice.lines.map((line) => line.net));
  const isDiscounted = invoice.lines.some((line) => line.discountBps > 0);
  const paid = moneyColumn("Amount", payments.map((payment) => payment.amount));
  const mayWrite = can("accounting:write");
  const isOpen = ["posted", "partially_paid"].includes(invoice.status);
  const active = payments.some((payment) => payment.reversedOn === undefined);
  return (
    <RecordPage
      title={`${name}, ${contact}`}
      from="accounting"
      onClose={onClose}
      strip={<WhereItStands kind="invoice" id={invoice.id} version={data} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />}
      trail={<Trail kind="invoice" id={invoice.id} noun={invoice.direction === "vendor_bill" ? "bill" : "invoice"} version={data} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />}
      facts={[
        ["Status", <DocumentStatus key="status" kind="invoice" status={invoice.status} />],
        ["Date", invoice.issueDate],
        ["Due on", invoice.dueDate],
        ["Total", show(invoice.total)],
        ["Left to pay", invoice.status === "voided" ? undefined : show(invoice.unpaid)],
      ]}
      actions={
        mayWrite && (
          <>
            {isOpen && (
              <Button onClick={() => setPage("pay")}>
                Record payment
              </Button>
            )}
            {invoice.status === "posted" && !active && !invoice.isMatched && (
              <Button kind="danger" onClick={() => setPage("void")}>
                Void
              </Button>
            )}
          </>
        )
      }
    >
      {mayWrite && invoice.isMatched && <p className="oz-muted">This bill belongs to a purchase order, so it cannot be voided.</p>}
      <section>
        <h2 className="oz-section">Lines</h2>
        <LedgerTable
          label={`Lines of ${name.toLowerCase()}`}
          rows={invoice.lines.map((line, index) => ({ ...line, index }))}
          rowKey={(line) => String(line.index)}
          empty="No lines."
          columns={[
            { head: "Description", wrap: true, cell: (line) => line.description },
            { head: "Quantity", num: true, cell: (line) => line.quantity },
            { head: price.head, num: true, cell: (line) => price.show(line.unitPrice) },
            ...(isDiscounted ? [{ head: "Discount", num: true, cell: (line: InvoiceDto["lines"][number]) => formatBps(line.discountBps) }] : []),
            { head: "Tax", num: true, cell: (line) => formatBps(line.taxRateBps) },
            { head: net.head, num: true, cell: (line) => net.show(line.net) },
            { head: "Account", cell: (line) => accounts.get(line.revenueOrExpenseAccountId) ?? "Unknown account" },
          ]}
        />
      </section>
      <section>
        <h2 className="oz-section">Payments</h2>
        <LedgerTable
          label={`Payments of ${name.toLowerCase()}`}
          rows={payments}
          rowKey={(payment) => payment.entryId}
          mark={(payment) => (payment.reversedOn === undefined ? "posted" : null)}
          empty="No payments yet."
          columns={[
            { head: "Date", cell: (payment) => payment.date },
            { head: paid.head, num: true, cell: (payment) => paid.show(payment.amount) },
            { head: "Status", cell: (payment) => (payment.reversedOn === undefined ? "Recorded" : `Reversed on ${payment.reversedOn}`) },
            {
              head: "Action",
              cell: (payment) =>
                // One that came from a bank line is undone there, together with the match.
                mayWrite && payment.reversedOn === undefined && entries.get(payment.entryId)?.sourceType === "payment" ? (
                  <Button kind="link" stop aria-label={`Reverse payment of ${payment.date}`} onClick={() => setPage(payment)}>
                    Reverse
                  </Button>
                ) : null,
            },
          ]}
        />
      </section>
    </RecordPage>
  );
}

/** One journal entry. It is read only: a posted entry never changes. */
export function EntryPage({ entry, data, onClose }: Omit<FormProps, "onSaved"> & { readonly entry: JournalEntryDto }) {
  const accounts = new Map(data.accounts.map((account) => [account.id, `${account.code} ${account.name}`]));
  const figure = (amount: LedgerLineDto["debit"]) => (amount.minorUnits === "0" ? "" : formatAmount(amount.minorUnits, amount.scale));
  const reversal = data.journalEntries.find((candidate) => candidate.reversalOfId === entry.id);
  return (
    <RecordPage
      title={`${entryName(entry)}, ${entryAbout(entry, data)}`}
      from="accounting"
      onClose={onClose}
      facts={[
        ["Date", entry.entryDate],
        ["Reversed by", reversal === undefined ? undefined : entryName(reversal)],
      ]}
    >
      <LedgerTable
        label={`Lines of ${entryName(entry).toLowerCase()}`}
        rows={entry.lines.map((line, index) => ({ ...line, index }))}
        rowKey={(line) => String(line.index)}
        empty="No lines."
        mark={() => "posted"}
        columns={[
          { head: "Account", cell: (line) => accounts.get(line.accountId) ?? "Unknown account" },
          { head: "Note", wrap: true, cell: (line) => line.memo ?? "" },
          { head: `Debit, ${entry.currency}`, num: true, cell: (line) => figure(line.debit) },
          { head: `Credit, ${entry.currency}`, num: true, cell: (line) => figure(line.credit) },
        ]}
      />
    </RecordPage>
  );
}
