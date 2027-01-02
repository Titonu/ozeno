import { useState } from "react";
import { formatBps, formatMinorUnits } from "@ozeno/zenui";
import { newId, runAction, type DashboardData, type SalesOrderDto } from "../api";
import { contactOptions } from "../choices";
import { DatedAction } from "../DatedAction";
import { localToday } from "../dates";
import { invoiceName, saleName } from "../documents";
import { moneyColumn } from "../money";
import { Typed } from "../typed";
import { Button } from "../ui/Button";
import { FormPage } from "../ui/FormPage";
import { DateInput, NumberInput, SelectInput, TextInput } from "../ui/inputs";
import { LedgerTable } from "../ui/LedgerTable";
import { LinesInput } from "../ui/LinesInput";
import { pricedFigures, readPricedLine, useLines } from "./documentLines";
import { DocumentStatus, RecordPage } from "./RecordPage";
import type { ScreenProps } from "./shared";

interface FormProps extends Pick<ScreenProps, "onSaved"> {
  readonly data: DashboardData;
  readonly onClose: () => void;
}

const NO_CONTACTS = "There are no contacts yet. Add one on the Contacts page first.";
export const contactHelp = (data: DashboardData) => (contactOptions(data).length === 0 ? { help: NO_CONTACTS } : {});

export function DealForm({ data, onSaved, onClose }: FormProps) {
  const [id] = useState(newId);
  const openStages = data.pipelineStages.filter((stage) => stage.category === "open");
  const [title, setTitle] = useState("");
  const [partyId, setPartyId] = useState("");
  const [stageId, setStageId] = useState(openStages[0]?.id ?? "");
  const [revenue, setRevenue] = useState("");
  const [chance, setChance] = useState("");
  const [closeDate, setCloseDate] = useState("");
  const usual = openStages.find((stage) => stage.id === stageId)?.defaultProbabilityBps;

  const save = () => {
    const typed = new Typed(data.scale);
    const input = {
      id,
      partyId,
      title,
      stageId,
      expectedRevenueMinor: typed.amount("expectedRevenueMinor", revenue),
      ...(chance.trim() === "" ? {} : { probabilityBps: typed.percent("probabilityBps", chance) }),
      ...(closeDate === "" ? {} : { expectedCloseDate: closeDate }),
    };
    typed.check();
    return runAction("crm.opportunity.create", input);
  };
  return (
    <FormPage title="New deal" action="Add deal" save={async () => save()} onSaved={() => onSaved(`${title.trim()} added`)} onClose={onClose}>
      {(error) => (
        <>
          <TextInput label="Name" help="What you hope to sell, such as Factory sensors." autoFocus maxLength={200} value={title} onChange={setTitle} {...error("title")} />
          <SelectInput label="Customer" choose="Choose a contact" options={contactOptions(data)} {...contactHelp(data)} value={partyId} onChange={setPartyId} {...error("partyId")} />
          <SelectInput label="Stage" choose="Choose a stage" options={openStages.map((stage) => ({ value: stage.id, label: stage.name }))} value={stageId} onChange={setStageId} {...error("stageId")} />
          <NumberInput label={`Expected amount, ${data.currency}`} value={revenue} onChange={setRevenue} {...error("expectedRevenueMinor")} />
          <NumberInput label="Chance of winning, %" optional {...(usual === undefined ? {} : { help: `Left empty, it is ${formatBps(usual)}, the usual for this stage.` })} value={chance} onChange={setChance} {...error("probabilityBps")} />
          <DateInput label="Expected to close on" optional value={closeDate} onChange={setCloseDate} {...error("expectedCloseDate")} />
        </>
      )}
    </FormPage>
  );
}

export function SalesOrderForm({ data, onSaved, onClose }: FormProps) {
  const [id] = useState(newId);
  const [partyId, setPartyId] = useState("");
  const [opportunityId, setOpportunityId] = useState("");
  const [orderDate, setOrderDate] = useState(localToday);
  const [validUntil, setValidUntil] = useState("");
  const input = useLines({ description: "", quantity: "1", unitPriceMinor: "", discountBps: "", taxRateBps: "0" });
  const figures = pricedFigures(input.lines, data.scale);
  const lost = new Set(data.pipelineStages.filter((stage) => stage.category === "lost").map((stage) => stage.id));
  const deals = data.opportunities.filter((deal) => deal.partyId === partyId && !lost.has(deal.stageId)).map((deal) => ({ value: deal.id, label: deal.title }));

  const save = async () => {
    const typed = new Typed(data.scale);
    const lines = input.lines.map((line, index) => ({
      description: line["description"] ?? "",
      ...readPricedLine(typed, line, index),
      discountBps: typed.percent(`lines.${index}.discountBps`, line["discountBps"] || "0"),
    }));
    typed.check();
    const saved = await runAction("crm.order.create", {
      id,
      partyId,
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
          <SelectInput
            label="Customer"
            choose="Choose a contact"
            autoFocus
            options={contactOptions(data)}
            {...contactHelp(data)}
            value={partyId}
            onChange={(next) => {
              setPartyId(next);
              setOpportunityId("");
            }}
            {...error("partyId")}
          />
          {deals.length > 0 && <SelectInput label="Deal" optional choose="No deal" options={deals} value={opportunityId} onChange={setOpportunityId} {...error("opportunityId")} />}
          <DateInput label="Order date" value={orderDate} onChange={setOrderDate} {...error("orderDate")} />
          <DateInput label="Offer valid until" optional value={validUntil} onChange={setValidUntil} {...error("validUntil")} />
          <LinesInput
            label="Lines"
            {...input}
            error={error}
            columns={[
              { key: "description", head: "Description", maxLength: 500 },
              { key: "quantity", head: "Quantity", num: true },
              { key: "unitPriceMinor", head: `Price, ${data.currency}`, num: true },
              { key: "discountBps", head: "Discount, %", num: true, optional: true },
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

/** One sales order with its lines, and what can be done with it now. */
export function SalesOrderPage({ order, data, can, busy, run, onSaved, onClose }: { readonly order: SalesOrderDto; readonly onClose: () => void } & ScreenProps) {
  const [cancelling, setCancelling] = useState(false);
  const name = saleName(order);
  const customer = data.parties.find((party) => party.id === order.partyId)?.name ?? "Unknown contact";
  const invoice = data.invoices.find((candidate) => candidate.id === order.invoiceId);
  const deal = data.opportunities.find((candidate) => candidate.id === order.opportunityId);
  const isOpen = ["draft", "sent", "confirmed"].includes(order.status);
  const price = moneyColumn("Price", order.lines.map((line) => line.unitPrice));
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
      facts={[
        ["Status", <DocumentStatus key="status" kind="salesOrder" status={order.status} />],
        ["Order date", order.orderDate],
        ["Valid until", order.validUntil],
        ["Deal", deal?.title],
        ["Invoice", invoice === undefined ? undefined : invoiceName(invoice)],
        ["Total", formatMinorUnits(order.total.minorUnits, order.total.currency, order.total.scale)],
      ]}
      actions={
        <>
          {can("crm:write") && ["draft", "sent"].includes(order.status) && (
            <DatedAction label="Confirm order" about={name} dateLabel="Confirmed on" busy={busy} onConfirm={(date) => run(`${name} confirmed`, () => runAction("crm.order.confirm", { orderId: order.id, confirmedDate: date }))} />
          )}
          {can("crm:invoice") && order.status === "confirmed" && (
            <DatedAction label="Post invoice" about={name} dateLabel="Invoice date" busy={busy} onConfirm={(date) => run(`Invoice for ${customer} posted`, () => runAction("crm.order.invoice_and_post", { orderId: order.id, issueDate: date }), true)} />
          )}
          {can("crm:write") && isOpen && (
            <Button kind="danger" disabled={busy} onClick={() => setCancelling(true)}>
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
          { head: price.head, num: true, cell: (line) => price.show(line.unitPrice) },
          { head: "Discount", num: true, cell: (line) => formatBps(line.discountBps) },
          { head: "Tax", num: true, cell: (line) => formatBps(line.taxRateBps) },
        ]}
      />
    </RecordPage>
  );
}
