import { useState } from "react";
import { formatBps, formatMinorUnits } from "@ozeno/zenui";
import {
  fetchDeals,
  fetchSalesOrder,
  fetchSalesOrders,
  runAction,
  type DealsQuery,
  type DealsTotalDto,
  type ListedDealDto,
  type ListedSalesOrderDto,
  type OrdersQuery,
  type WorkspaceDto,
} from "../api";
import { saleName } from "../documents";
import type { ListState } from "../loading";
import { amountUnder } from "../money";
import { targetOf, type RecordTarget } from "../records";
import { inWords, statusOf } from "../status";
import { useList } from "../useLoading";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { FormPage } from "../ui/FormPage";
import { LedgerTable } from "../ui/LedgerTable";
import { CannotList, isNarrowed, ListRows, SearchField, searchQuery } from "../ui/Sections";
import { LoadedRecord } from "./LoadedRecord";
import { DealForm, SalesOrderForm, SalesOrderPage } from "./SalesForms";
import type { ActionProps, MovedProps, RecordLinks } from "./shared";

/** Who set the chance of winning a deal. */
const CHANCE_SOURCES: ReadonlyMap<string, string> = new Map([
  ["stage_default", "Usual for this stage"],
  ["manual", "Set by a person"],
  ["ai_predicted", "Estimated by an agent"],
]);

const STATUSES: readonly string[] = ["draft", "sent", "confirmed", "invoiced", "cancelled"];

type Page = "new-deal" | "new-order" | { readonly move: ListedDealDto } | { readonly order: string };

const pageFor = (target: RecordTarget | undefined): Page | null => {
  const order = targetOf(target, "sales_order");
  return order === undefined ? null : { order };
};

/** What the sales orders list is asked for, from its fields. */
export const ordersQuery = (search: string, status: string): OrdersQuery => ({ ...searchQuery(search), ...(status === "" ? {} : { status }) });

export function Sales({ workspace, version, can, busy, run, onSaved, openRecord, mayOpenRecord, target, onRecordShown }: MovedProps & RecordLinks & ActionProps) {
  const [page, setPage] = useState<Page | null>(() => pageFor(target));
  // A link on a record opens another one here, without starting the page again.
  const [seenTarget, setSeenTarget] = useState(target);
  if (target !== seenTarget) {
    setSeenTarget(target);
    const next = pageFor(target);
    if (next !== null) {
      setPage(next);
    }
  }
  const [dealSearch, setDealSearch] = useState("");
  const [orderSearch, setOrderSearch] = useState("");
  const [status, setStatus] = useState("");

  const close = () => setPage(null);
  if (page === "new-deal") {
    return <DealForm workspace={workspace} onSaved={onSaved} onClose={close} />;
  }
  if (page === "new-order") {
    return <SalesOrderForm workspace={workspace} can={can} onSaved={onSaved} onClose={close} />;
  }
  if (page !== null && "move" in page) {
    return <MoveDeal deal={page.move} workspace={workspace} onSaved={onSaved} onClose={close} />;
  }
  if (page !== null) {
    return (
      <LoadedRecord key={page.order} page="Sales" id={page.order} read={fetchSalesOrder} version={version} onClose={close} onShown={onRecordShown}>
        {(order) => <SalesOrderPage order={order} workspace={workspace} version={version} can={can} busy={busy} run={run} onSaved={onSaved} onClose={close} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />}
      </LoadedRecord>
    );
  }
  return (
    <Sections
      workspace={workspace}
      version={version}
      can={can}
      dealSearch={dealSearch}
      orderSearch={orderSearch}
      status={status}
      onDealSearch={setDealSearch}
      onOrderSearch={setOrderSearch}
      onStatus={setStatus}
      onPage={setPage}
    />
  );
}

interface SectionsProps extends Pick<MovedProps, "workspace" | "version" | "can"> {
  readonly dealSearch: string;
  readonly orderSearch: string;
  readonly status: string;
  readonly onDealSearch: (text: string) => void;
  readonly onOrderSearch: (text: string) => void;
  readonly onStatus: (status: string) => void;
  readonly onPage: (page: Page) => void;
}

/** The list page. The sections are read here, so only while they are on screen. */
function Sections({ workspace, version, can, dealSearch, orderSearch, status, onDealSearch, onOrderSearch, onStatus, onPage }: SectionsProps) {
  const deals = useList(fetchDeals, searchQuery(dealSearch), version);
  const orders = useList(fetchSalesOrders, ordersQuery(orderSearch, status), version);
  const mayAdd = can("crm:write") && !workspace.needsSetup;
  return (
    <>
      <h1 className="oz-title">Sales</h1>
      <DealsView
        state={deals.state}
        search={dealSearch}
        workspace={workspace}
        mayMove={can("crm:write")}
        mayAdd={mayAdd}
        onSearch={onDealSearch}
        onNew={() => onPage("new-deal")}
        onMove={(deal) => onPage({ move: deal })}
        onMore={deals.more}
        onRetry={deals.retry}
      />
      <SalesOrdersView
        state={orders.state}
        search={orderSearch}
        status={status}
        currency={workspace.currency}
        showsInvoices={can("accounting:read")}
        mayAdd={mayAdd}
        onSearch={onOrderSearch}
        onStatus={onStatus}
        onNew={() => onPage("new-order")}
        onOpen={(id) => onPage({ order: id })}
        onMore={orders.more}
        onRetry={orders.retry}
      />
    </>
  );
}

interface DealsViewProps {
  readonly state: ListState<ListedDealDto, DealsQuery, DealsTotalDto>;
  readonly search: string;
  readonly workspace: WorkspaceDto;
  readonly mayMove: boolean;
  readonly mayAdd: boolean;
  readonly onSearch: (text: string) => void;
  readonly onNew: () => void;
  readonly onMove: (deal: ListedDealDto) => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

export function DealsView({ state, search, workspace, mayMove, mayAdd, onSearch, onNew, onMove, onMore, onRetry }: DealsViewProps) {
  // A won deal is final.
  const won = new Set((workspace.pipelineStages ?? []).filter((stage) => stage.category === "won").map((stage) => stage.id));
  const { total } = state;
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Deals</h2>
        {mayAdd && <Button onClick={onNew}>New deal</Button>}
      </div>
      {total !== undefined && (
        <p className="tabular-nums">
          {formatMinorUnits(total.totalWeighted.minorUnits, total.totalWeighted.currency, total.totalWeighted.scale)} expected from {total.openCount} open {total.openCount === 1 ? "deal" : "deals"}, weighted by chance
        </p>
      )}
      <div className="oz-form">
        <SearchField label="Search deals" value={search} onChange={onSearch} />
      </div>
      <ListRows state={state} failedTitle="The deals could not be loaded" moreTitle="More deals could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Deals"
          rows={state.rows}
          rowKey={(deal) => deal.id}
          empty={isNarrowed(state.query) ? "No deals match." : "No deals yet."}
          columns={[
            { head: "Deal", cell: (deal) => deal.title },
            { head: "Customer", cell: (deal) => deal.contact },
            { head: "Stage", cell: (deal) => deal.stage },
            {
              head: "Action",
              cell: (deal) =>
                mayMove &&
                !won.has(deal.stageId) && (
                  <Button kind="link" aria-label={`Move ${deal.title}`} onClick={() => onMove(deal)}>
                    Move
                  </Button>
                ),
            },
            { head: `Expected, ${workspace.currency}`, num: true, cell: (deal) => amountUnder(workspace.currency, deal.expectedRevenue) },
            { head: "Chance", num: true, cell: (deal) => formatBps(deal.probabilityBps) },
            { head: "Chance set by", cell: (deal) => CHANCE_SOURCES.get(deal.probabilitySource) ?? inWords(deal.probabilitySource) },
          ]}
        />
      </ListRows>
    </section>
  );
}

interface SalesOrdersViewProps {
  readonly state: ListState<ListedSalesOrderDto, OrdersQuery>;
  readonly search: string;
  /** Empty for every status. */
  readonly status: string;
  readonly currency: string;
  /** Only those who can read accounting get invoice numbers. */
  readonly showsInvoices: boolean;
  readonly mayAdd: boolean;
  readonly onSearch: (text: string) => void;
  readonly onStatus: (status: string) => void;
  readonly onNew: () => void;
  readonly onOpen: (id: string) => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

export function SalesOrdersView({ state, search, status, currency, showsInvoices, mayAdd, onSearch, onStatus, onNew, onOpen, onMore, onRetry }: SalesOrdersViewProps) {
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Sales orders</h2>
        {mayAdd && <Button onClick={onNew}>New order</Button>}
      </div>
      <div className="oz-form">
        <SearchField label="Search sales orders" value={search} onChange={onSearch} />
        <Field label="Order status">
          {(control) => (
            <select {...control} value={status} onChange={(e) => onStatus(e.target.value)}>
              <option value="">All</option>
              {STATUSES.map((value) => (
                <option key={value} value={value}>
                  {statusOf("salesOrder", value).word}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <ListRows state={state} failedTitle="The sales orders could not be loaded" moreTitle="More sales orders could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Sales orders"
          rows={state.rows}
          rowKey={(order) => order.id}
          mark={(order) => (statusOf("salesOrder", order.status).posted ? "posted" : null)}
          empty={isNarrowed(state.query) ? "No sales orders match." : "No sales orders yet."}
          columns={[
            {
              head: "Order",
              cell: (order) => (
                <Button kind="link" aria-label={`Open ${saleName(order)}`} onClick={() => onOpen(order.id)}>
                  {saleName(order)}
                </Button>
              ),
            },
            { head: "Customer", cell: (order) => order.customer },
            { head: "Date", cell: (order) => order.orderDate },
            { head: "Status", cell: (order) => statusOf("salesOrder", order.status).word },
            ...(showsInvoices ? [{ head: "Invoice", cell: (order: ListedSalesOrderDto) => (order.invoiceId === undefined ? "None" : (order.invoiceNumber ?? "Not assigned")) }] : []),
            { head: `Total, ${currency}`, num: true, cell: (order) => amountUnder(currency, order.total) },
          ]}
        />
      </ListRows>
    </section>
  );
}

/** Any other stage can be chosen. A lost deal also needs the reason. */
export function MoveDeal({ deal, workspace, onSaved, onClose }: { readonly deal: ListedDealDto; readonly workspace: WorkspaceDto; readonly onClose: () => void } & Pick<MovedProps, "onSaved">) {
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  if (workspace.tooLong.includes("pipelineStages")) {
    return <CannotList title={`Move ${deal.title}`} what="deal stages" onClose={onClose} />;
  }
  const stages = workspace.pipelineStages ?? [];
  const stage = stages.find((candidate) => candidate.id === target);
  const lost = stage?.category === "lost";
  return (
    <FormPage
      title={`Move ${deal.title}`}
      intro={`It is in ${deal.stage} now.`}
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
