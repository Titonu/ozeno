import { useState } from "react";
import { formatMinorUnits } from "@ozeno/zenui";
import { newId, runAction, type PurchaseOrderDto, type PurchaseOrderLineDto, type PurchaseOrderRecordDto, type WorkspaceDto } from "../api";
import type { Option } from "../choices";
import { useDated } from "../DatedAction";
import { localToday } from "../dates";
import { purchaseName } from "../documents";
import { moneyColumn } from "../money";
import { remainingQty } from "../quantity";
import { Typed } from "../typed";
import { Button } from "../ui/Button";
import { FormPage } from "../ui/FormPage";
import { DateInput } from "../ui/inputs";
import { LedgerTable } from "../ui/LedgerTable";
import { LinesInput } from "../ui/LinesInput";
import { SearchInput } from "../ui/SearchInput";
import { pricedFigures, readPricedLine, useLines } from "./documentLines";
import { searchContacts, useProductSearch } from "./OpeningForms";
import { DocumentStatus, RecordPage } from "./RecordPage";
import { Trail } from "./Trail";
import { WhereItStands } from "./WhereItStands";
import type { ActionProps, MovedProps, RecordLinks } from "./shared";

export function PurchaseOrderForm({ workspace, onSaved, onClose }: { readonly workspace: WorkspaceDto; readonly onClose: () => void } & Pick<MovedProps, "onSaved">) {
  const [id] = useState(newId);
  const [supplier, setSupplier] = useState<Option | null>(null);
  const [orderDate, setOrderDate] = useState(localToday);
  const [expectedDate, setExpectedDate] = useState("");
  const input = useLines({ productId: "", quantity: "1", unitPriceMinor: "", taxRateBps: "0" });
  const figures = pricedFigures(input.lines, workspace.scale);
  const products = useProductSearch();

  const save = async () => {
    const typed = new Typed(workspace.scale);
    const lines = input.lines.map((line, index) => ({ productId: line["productId"] ?? "", ...readPricedLine(typed, line, index) }));
    typed.check();
    const saved = await runAction("purchase.order.create", { id, vendorPartyId: supplier?.value ?? "", orderDate, ...(expectedDate === "" ? {} : { expectedDate }), lines });
    return (saved as { order: PurchaseOrderDto }).order;
  };
  return (
    <FormPage
      title="New purchase order"
      intro="For goods you keep in stock. Enter services and other expenses as a bill, on the Accounting page. Lines cannot be changed once saved, but the order can be cancelled."
      action="Save draft"
      save={save}
      onSaved={(order) => onSaved(`${purchaseName(order)} saved as a draft`)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <SearchInput label="Supplier" autoFocus value={supplier} onChange={setSupplier} search={searchContacts} {...error("vendorPartyId")} />
          <DateInput label="Order date" value={orderDate} onChange={setOrderDate} {...error("orderDate")} />
          <DateInput label="Expected on" optional value={expectedDate} onChange={setExpectedDate} {...error("expectedDate")} />
          <LinesInput
            label="Lines"
            {...input}
            error={error}
            columns={[
              { key: "productId", head: "Product", search: products.search },
              { key: "quantity", head: "Quantity", num: true },
              { key: "unitPriceMinor", head: `Price, ${workspace.currency}`, num: true },
              { key: "taxRateBps", head: "Tax, %", num: true },
            ]}
            result={{ head: `Amount, ${workspace.currency}`, of: figures.ofLine }}
            totals={figures.totals}
          />
        </>
      )}
    </FormPage>
  );
}

interface PurchaseOrderPageProps extends Pick<MovedProps, "can" | "version" | "onSaved">, Pick<RecordLinks, "openRecord" | "mayOpenRecord">, ActionProps {
  readonly order: PurchaseOrderRecordDto;
  readonly onClose: () => void;
}

/** One purchase order with the progress of each line, and what can be done with it now. */
export function PurchaseOrderPage({ order, version, can, busy, run, onSaved, onClose, openRecord, mayOpenRecord }: PurchaseOrderPageProps) {
  const [cancelling, setCancelling] = useState(false);
  const dated = useDated(busy);
  const name = purchaseName(order);
  const { supplier } = order;
  const price = moneyColumn("Price", order.lines.map((line) => line.unitPrice));
  if (cancelling) {
    return (
      <FormPage
        title={`Cancel ${name}?`}
        intro={`The order to ${supplier} stays on record as cancelled. It cannot be opened again. Tell the supplier yourself: Ozeno sends nothing.`}
        action={`Cancel ${name}`}
        danger
        closeLabel="Keep order"
        save={() => runAction("purchase.order.cancel", { orderId: order.id })}
        onSaved={() => onSaved(`${name} cancelled`)}
        onClose={() => setCancelling(false)}
      >
        {() => null}
      </FormPage>
    );
  }

  const lineActions = (line: PurchaseOrderLineDto) => {
    const toReceive = remainingQty(line.orderedQty, line.receivedQty);
    const toBill = remainingQty(line.receivedQty, line.billedQty);
    const unitPrice = line.unitPrice?.minorUnits;
    // Two lines may hold the same product, so the line number tells them apart.
    const about = `Line ${order.lines.indexOf(line) + 1}, ${line.description}, ${name}`;
    return (
      <div className="oz-actions">
        {toReceive !== null && ["confirmed", "partially_received"].includes(order.status) && can("purchase:receive") && (
          dated.button(
            {
              label: `Receive ${toReceive}`,
              about,
              dateLabel: "Received on",
              onConfirm: (date) =>
              run(`Received ${toReceive} ${line.description}`, () => runAction("purchase.order.receive_line", { orderId: order.id, lineId: line.lineId, quantity: toReceive, receiveDate: date }), true),
            },
            "link",
          )
        )}
        {toBill !== null && unitPrice !== undefined && ["partially_received", "received"].includes(order.status) && can("purchase:write") && can("accounting:write") && (
          dated.button(
            {
              label: `Post bill for ${toBill}`,
              about,
              dateLabel: "Bill date",
              onConfirm: (date) =>
              run(
                `Bill for ${toBill} ${line.description} posted`,
                () => runAction("purchase.order.bill_and_post", { orderId: order.id, issueDate: date, lines: [{ lineId: line.lineId, billedQty: toBill, billedUnitPriceMinor: unitPrice }] }),
                true,
              ),
            },
            "link",
          )
        )}
      </div>
    );
  };

  return (
    <RecordPage
      title={`${name}, ${supplier}`}
      from="purchasing"
      onClose={onClose}
      asking={dated.form}
      strip={<WhereItStands kind="purchase_order" id={order.id} version={version} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />}
      trail={<Trail kind="purchase_order" id={order.id} noun="order" version={version} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />}
      facts={[
        ["Status", <DocumentStatus key="status" kind="purchaseOrder" status={order.status} />],
        ["Order date", order.orderDate],
        ["Expected on", order.expectedDate],
        ["Total", order.total === undefined ? undefined : formatMinorUnits(order.total.minorUnits, order.total.currency, order.total.scale)],
      ]}
      actions={
        can("purchase:write") && (
          <>
            {["rfq", "sent"].includes(order.status) && (
              dated.button({ label: "Confirm order", about: name, dateLabel: "Confirmed on", onConfirm: (date) => run(`${name} confirmed`, () => runAction("purchase.order.confirm", { orderId: order.id, confirmedDate: date })) })
            )}
            {["rfq", "sent", "confirmed"].includes(order.status) && (
              <Button kind="danger" disabled={busy} onClick={() => {
                dated.drop();
                setCancelling(true);
              }}>
                Cancel order
              </Button>
            )}
          </>
        )
      }
    >
      <LedgerTable
        label={`Lines of ${name}`}
        rows={order.lines}
        rowKey={(line) => line.lineId}
        empty="No lines."
        columns={[
          { head: "Item", wrap: true, cell: (line) => line.description },
          { head: "Ordered", num: true, cell: (line) => line.orderedQty },
          { head: "Received", num: true, cell: (line) => line.receivedQty },
          { head: "Billed", num: true, cell: (line) => line.billedQty },
          ...(order.lines.some((line) => line.unitPrice !== undefined)
            ? [{ head: price.head, num: true, cell: (line: PurchaseOrderLineDto) => (line.unitPrice === undefined ? "" : price.show(line.unitPrice)) }]
            : []),
          { head: "Action", cell: lineActions },
        ]}
      />
    </RecordPage>
  );
}
