import { useState } from "react";
import { formatMinorUnits } from "@ozeno/zenui";
import type { PurchaseOrderDto } from "../api";
import { linesInWords, purchaseName } from "../documents";
import { moneyColumn } from "../money";
import { targetOf } from "../records";
import { statusOf } from "../status";
import { Button } from "../ui/Button";
import { LedgerTable } from "../ui/LedgerTable";
import { PurchaseOrderForm, PurchaseOrderPage } from "./PurchaseForms";
import type { ScreenProps } from "./shared";

export function Purchasing(props: ScreenProps) {
  const { data, can, onSaved } = props;
  const [open, setOpen] = useState<string | null>(() => targetOf(props.target, "purchase_order") ?? null);
  const close = () => setOpen(null);
  const order = data.purchaseOrders.find((candidate) => candidate.id === open);
  if (open === "new") {
    return <PurchaseOrderForm data={data} onSaved={onSaved} onClose={close} />;
  }
  if (order !== undefined) {
    return <PurchaseOrderPage key={order.id} {...props} order={order} onClose={close} />;
  }

  const interim = data.trialBalance.accounts.find((account) => account.accountId === data.stockInterimAccountId)?.netDebitMinusCredit ?? "0";
  // The account holds a credit for goods received before their bill, and a debit for the reverse.
  const interimLabel = interim.startsWith("-") ? "Received but not billed" : "Billed but not received";
  const names = new Map(data.parties.map((party) => [party.id, party.name]));
  const total = moneyColumn("Total", data.purchaseOrders.map((candidate) => candidate.total));
  return (
    <>
      <h1 className="oz-title">Purchasing</h1>
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Purchase orders</h2>
          {can("purchase:write") && !data.needsSetup && (
            <Button onClick={() => setOpen("new")}>
              New order
            </Button>
          )}
        </div>
        {can("accounting:read") && (
          <p className="tabular-nums">{interim === "0" ? "Every receipt has its bill" : `${interimLabel}: ${formatMinorUnits(interim.replace(/^-/, ""), data.currency, data.scale)}`}</p>
        )}
        <LedgerTable
          label="Purchase orders"
          rows={data.purchaseOrders}
          rowKey={(row) => row.id}
          mark={(row) => (statusOf("purchaseOrder", row.status).posted ? "posted" : null)}
          empty="No purchase orders yet."
          columns={[
            {
              head: "Order",
              cell: (row) => (
                <Button kind="link" aria-label={`Open ${purchaseName(row)}`} onClick={() => setOpen(row.id)}>
                  {purchaseName(row)}
                </Button>
              ),
            },
            { head: "Supplier", cell: (row) => names.get(row.vendorPartyId) ?? "Unknown contact" },
            { head: "Items", cell: (row) => linesInWords(row.lines) },
            { head: "Date", cell: (row) => row.orderDate },
            { head: "Status", cell: (row) => statusOf("purchaseOrder", row.status).word },
            ...(data.purchaseOrders.some((row) => row.total !== undefined)
              ? [{ head: total.head, num: true, cell: (row: PurchaseOrderDto) => (row.total === undefined ? "" : total.show(row.total)) }]
              : []),
          ]}
        />
      </section>
    </>
  );
}
