import { formatMinorUnits } from "@ozeno/zenui";
import { runAction } from "../api";
import { DatedAction } from "../DatedAction";
import { remainingQty } from "../quantity";
import { statusOf } from "../status";
import { LedgerTable } from "../ui/LedgerTable";
import type { ScreenProps } from "./shared";

export function Purchasing({ data, can, busy, run }: ScreenProps) {
  const interim = data.trialBalance.accounts.find((account) => account.accountId === data.stockInterimAccountId)?.netDebitMinusCredit ?? "0";
  // The account holds a credit for goods received before their bill, and a debit for the reverse.
  const interimLabel = interim.startsWith("-") ? "Received but not billed" : "Billed but not received";
  const names = new Map(data.parties.map((party) => [party.id, party.name]));
  const supplier = (id: string) => names.get(id) ?? id;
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
            { head: "Supplier", cell: ({ order }) => supplier(order.vendorPartyId) },
            { head: "Item", cell: ({ line }) => line.description },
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
                const about = `${line.description}, ${supplier(order.vendorPartyId)}`;
                return (
                  <div className="oz-actions">
                    {toReceive !== null && ["confirmed", "partially_received"].includes(order.status) && can("purchase:receive") && (
                      <DatedAction
                        label={`Receive ${toReceive}`}
                        about={about}
                        dateLabel="Received on"
                        busy={busy}
                        onConfirm={(date) =>
                          run(
                            `Received ${toReceive} ${line.description}`,
                            () => runAction("purchase.order.receive_line", { orderId: order.id, lineId: line.lineId, quantity: toReceive, receiveDate: date }),
                            true,
                          )
                        }
                      />
                    )}
                    {toBill !== null && price !== undefined && ["partially_received", "received"].includes(order.status) && can("purchase:write") && can("accounting:write") && (
                      <DatedAction
                        label={`Post bill for ${toBill}`}
                        about={about}
                        dateLabel="Bill date"
                        busy={busy}
                        onConfirm={(date) =>
                          run(
                            `Bill for ${toBill} ${line.description} posted`,
                            () => runAction("purchase.order.bill_and_post", { orderId: order.id, issueDate: date, lines: [{ lineId: line.lineId, billedQty: toBill, billedUnitPriceMinor: price }] }),
                            true,
                          )
                        }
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
