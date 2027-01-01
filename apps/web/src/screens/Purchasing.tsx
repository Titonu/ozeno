import { formatMinorUnits } from "@ozeno/zenui";
import { billPo, receivePoLine } from "../api";
import { DatedAction } from "../DatedAction";
import { remainingQty } from "../quantity";
import { statusOf } from "../status";
import { LedgerTable } from "../ui/LedgerTable";
import type { ScreenProps } from "./shared";

const STOCK_INTERIM = "2150-stock-interim";

export function Purchasing({ data, can, busy, run }: ScreenProps) {
  const interim = data.trialBalance.accounts.find((account) => account.accountId === STOCK_INTERIM)?.netDebitMinusCredit ?? "0";
  // The account holds a credit for goods received before their bill, and a debit for the reverse.
  const interimLabel = interim.startsWith("-") ? "Received but not billed" : "Billed but not received";
  const lines = data.purchaseOrders.flatMap((order) => order.lines.map((line) => ({ order, line })));
  return (
    <>
      <h1 className="oz-title">Purchasing</h1>
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Purchase orders</h2>
          {can("accounting:read") && (
            <span className="tabular-nums">
              {interim === "0" ? "Every receipt has its bill" : `${interimLabel}: ${formatMinorUnits(interim.replace(/^-/, ""), data.currency, data.scale)}`}
            </span>
          )}
        </div>
        <LedgerTable
          label="Purchase orders"
          rows={lines}
          rowKey={({ order, line }) => JSON.stringify([order.id, line.lineId])}
          mark={({ order }) => (statusOf("purchaseOrder", order.status).posted ? "posted" : null)}
          empty="No purchase orders yet."
          columns={[
            { head: "Order", cell: ({ order }) => order.id },
            { head: "Supplier", cell: ({ order }) => order.vendorPartyId },
            { head: "Line", cell: ({ line }) => line.lineId },
            { head: "Status", cell: ({ order }) => statusOf("purchaseOrder", order.status).word },
            { head: "Ordered", num: true, cell: ({ line }) => line.orderedQty },
            { head: "Received", num: true, cell: ({ line }) => line.receivedQty },
            { head: "Billed", num: true, cell: ({ line }) => line.billedQty },
            {
              head: "Action",
              cell: ({ order, line }) => {
                const toReceive = remainingQty(line.orderedQty, line.receivedQty);
                const toBill = remainingQty(line.receivedQty, line.billedQty);
                const price = line.unitPrice?.minorUnits;
                const about = `${order.id}, ${line.lineId}`;
                return (
                  <div className="oz-actions">
                    {toReceive !== null && ["confirmed", "partially_received"].includes(order.status) && can("purchase:receive") && (
                      <DatedAction
                        label={`Receive ${toReceive}`}
                        about={about}
                        dateLabel="Received on"
                        busy={busy}
                        onConfirm={(date) => run(`Received ${toReceive} on ${order.id}`, () => receivePoLine(order.id, line.lineId, toReceive, date), true)}
                      />
                    )}
                    {toBill !== null && price !== undefined && ["partially_received", "received"].includes(order.status) && can("purchase:write") && can("accounting:write") && (
                      <DatedAction
                        label={`Post bill for ${toBill}`}
                        about={about}
                        dateLabel="Bill date"
                        busy={busy}
                        onConfirm={(date) => run(`Bill for ${toBill} on ${order.id} posted`, () => billPo(order.id, line.lineId, toBill, price, date), true)}
                      />
                    )}
                  </div>
                );
              },
            },
          ]}
        />
      </section>
    </>
  );
}
