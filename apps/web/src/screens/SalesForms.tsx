import { useState } from "react";
import { formatBps, formatMinorUnits } from "@ozeno/zenui";
import { fetchDeals, newId, runAction, type DeliveryRowDto, type SalesOrderDto, type SalesOrderRecordDto, type WorkspaceDto } from "../api";
import type { Option } from "../choices";
import { useDated } from "../DatedAction";
import { localToday } from "../dates";
import { invoiceName, saleName } from "../documents";
import { moneyColumn } from "../money";
import { readEveryPage } from "../loading";
import { Typed } from "../typed";
import { useLoaded } from "../useLoading";
import { Button } from "../ui/Button";
import { FormPage } from "../ui/FormPage";
import { DateInput, NumberInput, SelectInput, TextInput } from "../ui/inputs";
import { LedgerTable } from "../ui/LedgerTable";
import { LinesInput, type Line } from "../ui/LinesInput";
import { SearchInput } from "../ui/SearchInput";
import { CannotList, Failed } from "../ui/Sections";
import { pricedFigures, readPricedLine, useLines } from "./documentLines";
import { searchContacts, useProductSearch } from "./OpeningForms";
import { DocumentStatus, RecordPage } from "./RecordPage";
import { Trail } from "./Trail";
import { WhereItStands } from "./WhereItStands";
import type { ActionProps, MovedProps, RecordLinks } from "./shared";
import { DeliveryForm } from "./StockForms";

interface FormProps extends Pick<MovedProps, "onSaved"> {
  readonly workspace: WorkspaceDto;
  readonly onClose: () => void;
}

export function DealForm({ workspace, onSaved, onClose }: FormProps) {
  const [id] = useState(newId);
  const openStages = (workspace.pipelineStages ?? []).filter((stage) => stage.category === "open");
  const [title, setTitle] = useState("");
  const [party, setParty] = useState<Option | null>(null);
  const [stageId, setStageId] = useState(openStages[0]?.id ?? "");
  const [revenue, setRevenue] = useState("");
  const [chance, setChance] = useState("");
  const [closeDate, setCloseDate] = useState("");
  const usual = openStages.find((stage) => stage.id === stageId)?.defaultProbabilityBps;

  const save = () => {
    const typed = new Typed(workspace.scale);
    const input = {
      id,
      partyId: party?.value ?? "",
      title,
      stageId,
      expectedRevenueMinor: typed.amount("expectedRevenueMinor", revenue),
      ...(chance.trim() === "" ? {} : { probabilityBps: typed.percent("probabilityBps", chance) }),
      ...(closeDate === "" ? {} : { expectedCloseDate: closeDate }),
    };
    typed.check();
    return runAction("crm.opportunity.create", input);
  };
  if (workspace.tooLong.includes("pipelineStages")) {
    return <CannotList title="New deal" what="deal stages" onClose={onClose} />;
  }
  return (
    <FormPage title="New deal" action="Add deal" save={async () => save()} onSaved={() => onSaved(`${title.trim()} added`)} onClose={onClose}>
      {(error) => (
        <>
          <TextInput label="Name" help="What you hope to sell, such as Factory sensors." autoFocus maxLength={200} value={title} onChange={setTitle} {...error("title")} />
          <SearchInput label="Customer" value={party} onChange={setParty} search={searchContacts} {...error("partyId")} />
          <SelectInput label="Stage" choose="Choose a stage" options={openStages.map((stage) => ({ value: stage.id, label: stage.name }))} value={stageId} onChange={setStageId} {...error("stageId")} />
          <NumberInput label={`Expected amount, ${workspace.currency}`} value={revenue} onChange={setRevenue} {...error("expectedRevenueMinor")} />
          <NumberInput label="Chance of winning, %" optional {...(usual === undefined ? {} : { help: `Left empty, it is ${formatBps(usual)}, the usual for this stage.` })} value={chance} onChange={setChance} {...error("probabilityBps")} />
          <DateInput label="Expected to close on" optional value={closeDate} onChange={setCloseDate} {...error("expectedCloseDate")} />
        </>
      )}
    </FormPage>
  );
}

export function SalesOrderForm({ workspace, can, onSaved, onClose }: FormProps & Pick<MovedProps, "can">) {
  const [id] = useState(newId);
  const [party, setParty] = useState<Option | null>(null);
  const [opportunityId, setOpportunityId] = useState("");
  const [orderDate, setOrderDate] = useState(localToday);
  const [validUntil, setValidUntil] = useState("");
  const input = useLines({ productId: "", description: "", quantity: "1", unitPriceMinor: "", discountBps: "", taxRateBps: "0" });
  const figures = pricedFigures(input.lines, workspace.scale);
  const partyId = party?.value;
  const deals = useLoaded(() => (partyId === undefined ? Promise.resolve([]) : readEveryPage((page) => fetchDeals({ partyId, notLost: true }, page))), [partyId]);
  const dealOptions = deals.state.status === "ready" ? deals.state.value.map((deal) => ({ value: deal.id, label: deal.title })) : [];

  const products = useProductSearch();
  /** A chosen product fills in the description, unless the person wrote their own. */
  const describe = (line: Line): Line => {
    const before = input.lines.find((candidate) => candidate["key"] === line["key"]);
    const product = line["productId"] ?? "";
    if (before === undefined || before["productId"] === product) {
      return line;
    }
    const written = line["description"] ?? "";
    const nameOf = (id: string) => products.found.get(id)?.name ?? "";
    return written.trim() === "" || written === nameOf(before["productId"] ?? "") ? { ...line, description: nameOf(product) } : line;
  };

  const save = async () => {
    const typed = new Typed(workspace.scale);
    const lines = input.lines.map((line, index) => ({
      ...((line["productId"] ?? "") === "" ? {} : { productId: line["productId"] }),
      description: line["description"] ?? "",
      ...readPricedLine(typed, line, index),
      discountBps: typed.percent(`lines.${index}.discountBps`, line["discountBps"] || "0"),
    }));
    typed.check();
    const saved = await runAction("crm.order.create", {
      id,
      partyId: partyId ?? "",
      orderDate,
      ...(opportunityId === "" ? {} : { opportunityId }),
      ...(validUntil === "" ? {} : { validUntil }),
      lines,
    });
    return (saved as { order: SalesOrderDto }).order;
  };
  return (
    <FormPage title="New sales order" intro="It is saved as a draft. Its lines cannot be changed afterwards, but it can be cancelled." action="Save draft" save={save} onSaved={(order) => onSaved(`${saleName(order)} saved as a draft`)} onClose={onClose}>
      {(error) => (
        <>
          <SearchInput
            label="Customer"
            autoFocus
            value={party}
            onChange={(next) => {
              setParty(next);
              setOpportunityId("");
            }}
            search={searchContacts}
            {...error("partyId")}
          />
          {deals.state.status === "failed" && <Failed title="The customer's deals could not be loaded" error={deals.state.error} onRetry={deals.reload} />}
          {dealOptions.length > 0 && <SelectInput label="Deal" optional choose="No deal" options={dealOptions} value={opportunityId} onChange={setOpportunityId} {...error("opportunityId")} />}
          <DateInput label="Order date" value={orderDate} onChange={setOrderDate} {...error("orderDate")} />
          <DateInput label="Offer valid until" optional value={validUntil} onChange={setValidUntil} {...error("validUntil")} />
          <LinesInput
            label="Lines"
            {...input}
            onChange={(next) => input.onChange(next.map(describe))}
            error={error}
            columns={[
              ...(can("inventory:read") ? [{ key: "productId", head: "Product", optional: true, search: products.search }] : []),
              { key: "description", head: "Description", maxLength: 500 },
              { key: "quantity", head: "Quantity", num: true },
              { key: "unitPriceMinor", head: `Price, ${workspace.currency}`, num: true },
              { key: "discountBps", head: "Discount, %", num: true, optional: true },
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

type SalesLine = SalesOrderDto["lines"][number] & { readonly index: number };

interface SalesOrderPageProps extends FormProps, Pick<MovedProps, "can" | "version">, Pick<RecordLinks, "openRecord" | "mayOpenRecord">, ActionProps {
  readonly order: SalesOrderRecordDto;
}

/** One sales order with its lines, and what can be done with it now. */
export function SalesOrderPage({ order, workspace, version, can, busy, run, onSaved, onClose, openRecord, mayOpenRecord }: SalesOrderPageProps) {
  const [cancelling, setCancelling] = useState(false);
  const [delivering, setDelivering] = useState<DeliveryRowDto | null>(null);
  const dated = useDated(busy);
  const name = saleName(order);
  const { customer, invoice } = order;
  const nothingSent = order.lines.every((line) => (line.deliveredQty ?? "0") === "0");
  const canCancel = ["draft", "sent", "confirmed"].includes(order.status) && nothingSent;
  const hasGoods = order.lines.some((line) => line.productId !== undefined);
  const toDeliver = (index: number) => order.deliveries?.find((line) => line.lineNo === index + 1);
  const price = moneyColumn("Price", order.lines.map((line) => line.unitPrice));
  if (delivering !== null) {
    return <DeliveryForm line={delivering} scale={workspace.scale} onSaved={onSaved} onClose={() => setDelivering(null)} />;
  }
  if (cancelling) {
    return (
      <FormPage
        title={`Cancel ${name}?`}
        intro={`The order from ${customer} stays on record as cancelled. It cannot be opened again.`}
        action={`Cancel ${name}`}
        danger
        closeLabel="Keep order"
        save={() => runAction("crm.order.cancel", { orderId: order.id })}
        onSaved={() => onSaved(`${name} cancelled`)}
        onClose={() => setCancelling(false)}
      >
        {() => null}
      </FormPage>
    );
  }
  return (
    <RecordPage
      title={`${name}, ${customer}`}
      from="sales"
      onClose={onClose}
      asking={dated.form}
      strip={<WhereItStands kind="sales_order" id={order.id} version={version} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />}
      trail={<Trail kind="sales_order" id={order.id} noun="order" version={version} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />}
      facts={[
        ["Status", <DocumentStatus key="status" kind="salesOrder" status={order.status} />],
        ["Order date", order.orderDate],
        ["Valid until", order.validUntil],
        ["Deal", order.deal],
        ["Invoice", invoice === undefined ? undefined : invoiceName(invoice)],
        ["Total", formatMinorUnits(order.total.minorUnits, order.total.currency, order.total.scale)],
      ]}
      actions={
        <>
          {can("crm:write") && ["draft", "sent"].includes(order.status) && (
            dated.button({ label: "Confirm order", about: name, dateLabel: "Confirmed on", onConfirm: (date) => run(`${name} confirmed`, () => runAction("crm.order.confirm", { orderId: order.id, confirmedDate: date })) })
          )}
          {can("crm:invoice") && order.status === "confirmed" && (
            dated.button({ label: "Post invoice", about: name, dateLabel: "Invoice date", onConfirm: (date) => run(`Invoice for ${customer} posted`, () => runAction("crm.order.invoice_and_post", { orderId: order.id, issueDate: date }), true) })
          )}
          {can("crm:write") && canCancel && (
            <Button kind="danger" disabled={busy} onClick={() => {
                dated.drop();
                setCancelling(true);
              }}>
              Cancel order
            </Button>
          )}
        </>
      }
    >
      <LedgerTable
        label={`Lines of ${name}`}
        rows={order.lines.map((line, index) => ({ ...line, index }))}
        rowKey={(line) => String(line.index)}
        empty="No lines."
        columns={[
          { head: "Description", wrap: true, cell: (line) => line.description },
          { head: "Quantity", num: true, cell: (line) => line.quantity },
          ...(hasGoods ? [{ head: "Delivered", num: true, cell: (line: SalesLine) => line.deliveredQty ?? "No delivery" }] : []),
          { head: price.head, num: true, cell: (line) => price.show(line.unitPrice) },
          { head: "Discount", num: true, cell: (line) => formatBps(line.discountBps) },
          { head: "Tax", num: true, cell: (line) => formatBps(line.taxRateBps) },
          ...(hasGoods && can("inventory:write")
            ? [
                {
                  head: "Action",
                  cell: (line: SalesLine) => {
                    const left = toDeliver(line.index);
                    return (
                      left !== undefined &&
                      left.places.length > 0 && (
                        <Button kind="link" aria-label={`Deliver ${line.description}, ${name}`} onClick={() => {
                            dated.drop();
                            setDelivering(left);
                          }}>
                          Deliver
                        </Button>
                      )
                    );
                  },
                },
              ]
            : []),
        ]}
      />
    </RecordPage>
  );
}
