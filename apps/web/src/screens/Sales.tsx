import { formatBps, formatMinorUnits } from "@ozeno/zenui";
import { advanceOpportunity, convertSalesOrderToInvoice } from "../api";
import { DatedAction } from "../DatedAction";
import { moneyColumn } from "../money";
import { inWords, statusOf } from "../status";
import { Button } from "../ui/Button";
import { LedgerTable } from "../ui/LedgerTable";
import type { ScreenProps } from "./shared";

/** Who set the chance of winning a deal. */
const CHANCE_SOURCES: ReadonlyMap<string, string> = new Map([
  ["stage_default", "Usual for this stage"],
  ["manual", "Set by a person"],
  ["ai_predicted", "Estimated by an agent"],
]);

export function Sales({ data, can, busy, run }: ScreenProps) {
  const stages = new Map(data.pipelineStages.map((stage) => [stage.id, stage.name]));
  const stageName = (id: string) => stages.get(id) ?? inWords(id);
  const expected = moneyColumn("Expected", data.opportunities.map((deal) => deal.expectedRevenue));
  const pipeline = data.weightedPipeline;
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
            { head: "Customer", cell: (deal) => deal.partyId },
            { head: "Stage", cell: (deal) => stageName(deal.stageId) },
            { head: expected.head, num: true, cell: (deal) => expected.show(deal.expectedRevenue) },
            { head: "Chance", num: true, cell: (deal) => formatBps(deal.probabilityBps) },
            { head: "Chance set by", cell: (deal) => CHANCE_SOURCES.get(deal.probabilitySource) ?? inWords(deal.probabilitySource) },
            {
              head: "Action",
              cell: (deal) => {
                if (deal.stageId === "won" || !can("crm:write")) {
                  return null;
                }
                const next = deal.stageId === "proposal" ? "negotiation" : "won";
                return (
                  <Button disabled={busy} aria-label={`Move ${deal.title} to ${stageName(next)}`} onClick={() => run(`${deal.title} moved to ${stageName(next)}`, () => advanceOpportunity(deal.id, next))}>
                    Move to {stageName(next)}
                  </Button>
                );
              },
            },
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
            { head: "Customer", cell: (order) => order.partyId },
            { head: "Date", cell: (order) => order.orderDate },
            { head: "Status", cell: (order) => statusOf("salesOrder", order.status).word },
            { head: "Invoice", cell: (order) => order.invoiceId ?? "None" },
            {
              head: "Action",
              cell: (order) =>
                order.status === "confirmed" && can("crm:invoice") ? (
                  <DatedAction label="Post invoice" about={order.id} dateLabel="Invoice date" busy={busy} onConfirm={(date) => run(`Invoice for ${order.id} posted`, () => convertSalesOrderToInvoice(order.id, date), true)} />
                ) : null,
            },
          ]}
        />
      </section>
    </>
  );
}
