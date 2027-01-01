import { useState } from "react";
import { formatBps, formatMinorUnits } from "@ozeno/zenui";
import { runAction, type OpportunityDto, type PipelineStageDto, type SalesOrderDto } from "../api";
import { DatedAction } from "../DatedAction";
import { moneyColumn } from "../money";
import { inWords, statusOf } from "../status";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { FormPage } from "../ui/FormPage";
import { LedgerTable } from "../ui/LedgerTable";
import type { ScreenProps } from "./shared";

/** Who set the chance of winning a deal. */
const CHANCE_SOURCES: ReadonlyMap<string, string> = new Map([
  ["stage_default", "Usual for this stage"],
  ["manual", "Set by a person"],
  ["ai_predicted", "Estimated by an agent"],
]);

export function Sales({ data, can, busy, run, onSaved }: ScreenProps) {
  const [moving, setMoving] = useState<OpportunityDto | null>(null);
  const stages = new Map(data.pipelineStages.map((stage) => [stage.id, stage.name]));
  const names = new Map(data.parties.map((party) => [party.id, party.name]));
  const customer = (id: string) => names.get(id) ?? id;
  const numbers = new Map(data.invoices.map((invoice) => [invoice.id, invoice.number]));
  // A won deal is final.
  const isWon = (deal: OpportunityDto) => data.pipelineStages.some((stage) => stage.id === deal.stageId && stage.category === "won");
  const expected = moneyColumn("Expected", data.opportunities.map((deal) => deal.expectedRevenue));
  const pipeline = data.weightedPipeline;
  if (moving !== null) {
    return <MoveDeal deal={moving} stages={data.pipelineStages} onSaved={onSaved} onClose={() => setMoving(null)} />;
  }
  return (
    <>
      <h1 className="oz-title">Sales</h1>
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Deals</h2>
          {pipeline !== null && (
            <span className="tabular-nums">
              {formatMinorUnits(pipeline.totalWeighted.minorUnits, pipeline.totalWeighted.currency, pipeline.totalWeighted.scale)} expected from {pipeline.openCount} open {pipeline.openCount === 1 ? "deal" : "deals"}, weighted by chance
            </span>
          )}
        </div>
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
                  <Button aria-label={`Move ${deal.title}`} onClick={() => setMoving(deal)}>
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
        <h2 className="oz-section">Sales orders</h2>
        <LedgerTable
          label="Sales orders"
          rows={data.salesOrders}
          rowKey={(order) => order.id}
          mark={(order) => (statusOf("salesOrder", order.status).posted ? "posted" : null)}
          empty="No sales orders yet."
          columns={[
            { head: "Order", cell: (order) => order.id },
            { head: "Customer", cell: (order) => customer(order.partyId) },
            { head: "Date", cell: (order) => order.orderDate },
            { head: "Status", cell: (order) => statusOf("salesOrder", order.status).word },
            // Only those who can read accounting get invoice numbers.
            ...(can("accounting:read") ? [{ head: "Invoice", cell: (order: SalesOrderDto) => (order.invoiceId === undefined ? "None" : (numbers.get(order.invoiceId) ?? "Not assigned")) }] : []),
            {
              head: "Action",
              cell: (order) =>
                order.status === "confirmed" && can("crm:invoice") ? (
                  <DatedAction label="Post invoice" about={order.id} dateLabel="Invoice date" busy={busy} onConfirm={(date) => run(`Invoice for ${customer(order.partyId)} posted`, () => runAction("crm.order.invoice_and_post", { orderId: order.id, issueDate: date }), true)} />
                ) : null,
            },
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
