import { useState } from "react";
import { formatBps, formatMinorUnits } from "@ozeno/zenui";
import { runAction, type OpportunityDto, type PipelineStageDto, type SalesOrderDto } from "../api";
import { saleName } from "../documents";
import { moneyColumn } from "../money";
import { targetOf } from "../records";
import { inWords, statusOf } from "../status";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { FormPage } from "../ui/FormPage";
import { LedgerTable } from "../ui/LedgerTable";
import { DealForm, SalesOrderForm, SalesOrderPage } from "./SalesForms";
import type { ScreenProps } from "./shared";

/** Who set the chance of winning a deal. */
const CHANCE_SOURCES: ReadonlyMap<string, string> = new Map([
  ["stage_default", "Usual for this stage"],
  ["manual", "Set by a person"],
  ["ai_predicted", "Estimated by an agent"],
]);

type Page = "new-deal" | "new-order" | { readonly move: OpportunityDto } | { readonly order: string };

export function Sales(props: ScreenProps) {
  const { data, can, onSaved } = props;
  const [page, setPage] = useState<Page | null>(() => {
    const order = targetOf(props.target, "sales_order");
    return order === undefined ? null : { order };
  });
  const close = () => setPage(null);
  const stages = new Map(data.pipelineStages.map((stage) => [stage.id, stage.name]));
  const names = new Map(data.parties.map((party) => [party.id, party.name]));
  const customer = (id: string) => names.get(id) ?? "Unknown contact";
  const numbers = new Map(data.invoices.map((invoice) => [invoice.id, invoice.number]));
  // A won deal is final.
  const isWon = (deal: OpportunityDto) => data.pipelineStages.some((stage) => stage.id === deal.stageId && stage.category === "won");
  const expected = moneyColumn("Expected", data.opportunities.map((deal) => deal.expectedRevenue));
  const pipeline = data.weightedPipeline;
  const total = moneyColumn("Total", data.salesOrders.map((order) => order.total));
  const mayAdd = can("crm:write") && !data.needsSetup;
  if (page === "new-deal") {
    return <DealForm data={data} onSaved={onSaved} onClose={close} />;
  }
  if (page === "new-order") {
    return <SalesOrderForm data={data} onSaved={onSaved} onClose={close} />;
  }
  if (page !== null && "move" in page) {
    return <MoveDeal deal={page.move} stages={data.pipelineStages} onSaved={onSaved} onClose={close} />;
  }
  const opened = page === null ? undefined : data.salesOrders.find((order) => order.id === page.order);
  if (opened !== undefined) {
    return <SalesOrderPage key={opened.id} {...props} order={opened} onClose={close} />;
  }
  return (
    <>
      <h1 className="oz-title">Sales</h1>
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Deals</h2>
          {mayAdd && (
            <Button onClick={() => setPage("new-deal")}>
              New deal
            </Button>
          )}
        </div>
        {pipeline !== null && (
          <p className="tabular-nums">
            {formatMinorUnits(pipeline.totalWeighted.minorUnits, pipeline.totalWeighted.currency, pipeline.totalWeighted.scale)} expected from {pipeline.openCount} open {pipeline.openCount === 1 ? "deal" : "deals"}, weighted by chance
          </p>
        )}
        <LedgerTable
          label="Deals"
          rows={data.opportunities}
          rowKey={(deal) => deal.id}
          empty="No deals yet."
          columns={[
            { head: "Deal", cell: (deal) => deal.title },
            { head: "Customer", cell: (deal) => customer(deal.partyId) },
            { head: "Stage", cell: (deal) => stages.get(deal.stageId) ?? deal.stageId },
            {
              head: "Action",
              cell: (deal) =>
                can("crm:write") &&
                !isWon(deal) && (
                  <Button kind="link" aria-label={`Move ${deal.title}`} onClick={() => setPage({ move: deal })}>
                    Move
                  </Button>
                ),
            },
            { head: expected.head, num: true, cell: (deal) => expected.show(deal.expectedRevenue) },
            { head: "Chance", num: true, cell: (deal) => formatBps(deal.probabilityBps) },
            { head: "Chance set by", cell: (deal) => CHANCE_SOURCES.get(deal.probabilitySource) ?? inWords(deal.probabilitySource) },
          ]}
        />
      </section>
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Sales orders</h2>
          {mayAdd && (
            <Button onClick={() => setPage("new-order")}>
              New order
            </Button>
          )}
        </div>
        <LedgerTable
          label="Sales orders"
          rows={data.salesOrders}
          rowKey={(order) => order.id}
          mark={(order) => (statusOf("salesOrder", order.status).posted ? "posted" : null)}
          empty="No sales orders yet."
          columns={[
            {
              head: "Order",
              cell: (order) => (
                <Button kind="link" aria-label={`Open ${saleName(order)}`} onClick={() => setPage({ order: order.id })}>
                  {saleName(order)}
                </Button>
              ),
            },
            { head: "Customer", cell: (order) => customer(order.partyId) },
            { head: "Date", cell: (order) => order.orderDate },
            { head: "Status", cell: (order) => statusOf("salesOrder", order.status).word },
            // Only those who can read accounting get invoice numbers.
            ...(can("accounting:read") ? [{ head: "Invoice", cell: (order: SalesOrderDto) => (order.invoiceId === undefined ? "None" : (numbers.get(order.invoiceId) ?? "Not assigned")) }] : []),
            { head: total.head, num: true, cell: (order) => total.show(order.total) },
          ]}
        />
      </section>
    </>
  );
}

/** Any other stage can be chosen. A lost deal also needs the reason. */
function MoveDeal({ deal, stages, onSaved, onClose }: { readonly deal: OpportunityDto; readonly stages: readonly PipelineStageDto[]; readonly onClose: () => void } & Pick<ScreenProps, "onSaved">) {
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const stage = stages.find((candidate) => candidate.id === target);
  const lost = stage?.category === "lost";
  return (
    <FormPage
      title={`Move ${deal.title}`}
      intro={`It is in ${stages.find((candidate) => candidate.id === deal.stageId)?.name ?? deal.stageId} now.`}
      action="Move deal"
      save={() => runAction("crm.opportunity.advance", { opportunityId: deal.id, targetStageId: target, ...(lost ? { lostReason: reason } : {}) })}
      onSaved={() => onSaved(`${deal.title} moved to ${stage?.name ?? target}`)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <Field label="Stage" {...(stage?.category === "won" ? { help: "A won deal cannot be moved again." } : {})} {...error("targetStageId")}>
            {(control) => (
              <select {...control} required autoFocus value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="" disabled>
                  Choose a stage
                </option>
                {stages
                  .filter((candidate) => candidate.id !== deal.stageId)
                  .map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.name}
                    </option>
                  ))}
              </select>
            )}
          </Field>
          {lost && (
            <Field label="Why was it lost?" {...error("lostReason")}>
              {(control) => <input {...control} required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />}
            </Field>
          )}
        </>
      )}
    </FormPage>
  );
}
