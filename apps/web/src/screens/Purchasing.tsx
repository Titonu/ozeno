import { useState } from "react";
import { formatMinorUnits } from "@ozeno/zenui";
import { fetchPurchaseOrder, fetchPurchaseOrders, type ListedPurchaseOrderDto, type OrdersQuery, type PurchaseOrdersTotalDto, type WorkspaceDto } from "../api";
import { itemsInWords, purchaseName } from "../documents";
import type { ListState } from "../loading";
import { amountUnder } from "../money";
import { targetOf, type RecordTarget } from "../records";
import { statusOf } from "../status";
import { useList } from "../useLoading";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { LedgerTable } from "../ui/LedgerTable";
import { isNarrowed, ListRows, SearchField, searchQuery } from "../ui/Sections";
import { LoadedRecord } from "./LoadedRecord";
import { PurchaseOrderForm, PurchaseOrderPage } from "./PurchaseForms";
import type { ActionProps, MovedProps, RecordLinks } from "./shared";

const STATUSES: readonly string[] = ["rfq", "sent", "confirmed", "partially_received", "received", "billed", "cancelled"];

type Page = "new" | { readonly order: string };

const pageFor = (target: RecordTarget | undefined): Page | null => {
  const order = targetOf(target, "purchase_order");
  return order === undefined ? null : { order };
};

export function Purchasing({ workspace, version, can, busy, run, onSaved, openRecord, mayOpenRecord, target, onRecordShown }: MovedProps & RecordLinks & ActionProps) {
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
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");

  const close = () => setPage(null);
  if (page === "new") {
    return <PurchaseOrderForm workspace={workspace} onSaved={onSaved} onClose={close} />;
  }
  if (page !== null) {
    return (
      <LoadedRecord key={page.order} page="Purchasing" id={page.order} read={fetchPurchaseOrder} version={version} onClose={close} onShown={onRecordShown}>
        {(order) => <PurchaseOrderPage order={order} version={version} can={can} busy={busy} run={run} onSaved={onSaved} onClose={close} openRecord={openRecord} mayOpenRecord={mayOpenRecord} />}
      </LoadedRecord>
    );
  }
  return (
    <Sections
      workspace={workspace}
      version={version}
      mayAdd={can("purchase:write") && !workspace.needsSetup}
      search={search}
      status={status}
      onSearch={setSearch}
      onStatus={setStatus}
      onPage={setPage}
    />
  );
}

interface SectionsProps extends Pick<MovedProps, "workspace" | "version"> {
  readonly mayAdd: boolean;
  readonly search: string;
  readonly status: string;
  readonly onSearch: (text: string) => void;
  readonly onStatus: (status: string) => void;
  readonly onPage: (page: Page) => void;
}

/** The list page. The orders are read here, so only while they are on screen. */
function Sections({ workspace, version, mayAdd, search, status, onSearch, onStatus, onPage }: SectionsProps) {
  const orders = useList(fetchPurchaseOrders, { ...searchQuery(search), ...(status === "" ? {} : { status }) }, version);
  return (
    <>
      <h1 className="oz-title">Purchasing</h1>
      <PurchaseOrdersView
        state={orders.state}
        search={search}
        status={status}
        workspace={workspace}
        mayAdd={mayAdd}
        onSearch={onSearch}
        onStatus={onStatus}
        onNew={() => onPage("new")}
        onOpen={(id) => onPage({ order: id })}
        onMore={orders.more}
        onRetry={orders.retry}
      />
    </>
  );
}

/** The account holds a credit for goods received before their bill, and a debit for the reverse. */
export function interimWords(interimNet: string, currency: string, scale: number): string {
  if (interimNet === "0") {
    return "Every receipt has its bill";
  }
  const label = interimNet.startsWith("-") ? "Received but not billed" : "Billed but not received";
  return `${label}: ${formatMinorUnits(interimNet.replace(/^-/, ""), currency, scale)}`;
}

interface PurchaseOrdersViewProps {
  readonly state: ListState<ListedPurchaseOrderDto, OrdersQuery, PurchaseOrdersTotalDto>;
  readonly search: string;
  /** Empty for every status. */
  readonly status: string;
  readonly workspace: WorkspaceDto;
  readonly mayAdd: boolean;
  readonly onSearch: (text: string) => void;
  readonly onStatus: (status: string) => void;
  readonly onNew: () => void;
  readonly onOpen: (id: string) => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

export function PurchaseOrdersView({ state, search, status, workspace, mayAdd, onSearch, onStatus, onNew, onOpen, onMore, onRetry }: PurchaseOrdersViewProps) {
  const { currency, scale } = workspace;
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Purchase orders</h2>
        {mayAdd && <Button onClick={onNew}>New order</Button>}
      </div>
      {/* Only those who can read accounting are sent the total. */}
      {state.total !== undefined && <p className="tabular-nums">{interimWords(state.total.interimNet, currency, scale)}</p>}
      <div className="oz-form">
        <SearchField label="Search purchase orders" value={search} onChange={onSearch} />
        <Field label="Order status">
          {(control) => (
            <select {...control} value={status} onChange={(e) => onStatus(e.target.value)}>
              <option value="">All</option>
              {STATUSES.map((value) => (
                <option key={value} value={value}>
                  {statusOf("purchaseOrder", value).word}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <ListRows state={state} failedTitle="The purchase orders could not be loaded" moreTitle="More purchase orders could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Purchase orders"
          rows={state.rows}
          rowKey={(row) => row.id}
          mark={(row) => (statusOf("purchaseOrder", row.status).posted ? "posted" : null)}
          empty={isNarrowed(state.query) ? "No purchase orders match." : "No purchase orders yet."}
          columns={[
            {
              head: "Order",
              cell: (row) => (
                <Button kind="link" aria-label={`Open ${purchaseName(row)}`} onClick={() => onOpen(row.id)}>
                  {purchaseName(row)}
                </Button>
              ),
            },
            { head: "Supplier", cell: (row) => row.supplier },
            { head: "Items", cell: (row) => itemsInWords(row.firstItem, row.moreItems) },
            { head: "Date", cell: (row) => row.orderDate },
            { head: "Status", cell: (row) => statusOf("purchaseOrder", row.status).word },
            ...(state.rows.some((row) => row.total !== undefined)
              ? [{ head: `Total, ${currency}`, num: true, cell: (row: ListedPurchaseOrderDto) => (row.total === undefined ? "" : amountUnder(currency, row.total)) }]
              : []),
          ]}
        />
      </ListRows>
    </section>
  );
}
