import { readdirSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError, withDefaults, type BriefDto, type DashboardData, type EntryRecordDto, type FindingDto, type InvoiceRecordDto, type ListedEntryDto, type ListedInvoiceDto, type PartyDto, type ReportDto, type TrialBalanceDto, type WorkspaceDto } from "../src/api";
import type { CostLayerDto, DeliveryRowDto, ListedDealDto, ListedPurchaseOrderDto, ListedSalesOrderDto, PurchaseOrderRecordDto, SalesOrderRecordDto, StockLevelDto, StockRowDto } from "../src/api";
import type { ReactElement } from "react";
import { Accounting, AuditLogView, InvoicesView, JournalView, TrialBalanceSection } from "../src/screens/Accounting";
import { RecordView } from "../src/screens/LoadedRecord";
import { BillForm, EntryPage, InvoicePage, JournalForm } from "../src/screens/AccountingForms";
import { Agents, NewAgent } from "../src/screens/Agents";
import { Contacts, ContactsView } from "../src/screens/Contacts";
import { emptyList, type ListState, type Loaded } from "../src/loading";
import type { ContactsQuery } from "../src/api";
import { needsDashboard } from "../src/shell";
import { WORKSPACES } from "../src/Menu";
import { Inventory, ProductsView, StockValueView, StockView, ToDeliverView } from "../src/screens/Inventory";
import { StockLevelForm, StockLevels } from "../src/screens/StockLevels";
import { typedLevel } from "../src/typed";
import { Findings } from "../src/screens/Brief";
import { Login } from "../src/screens/Login";
import { Members } from "../src/screens/Members";
import { PurchaseOrderForm, PurchaseOrderPage } from "../src/screens/PurchaseForms";
import { PurchaseOrdersView, Purchasing } from "../src/screens/Purchasing";
import { DefaultAccountsForm, OpeningInvoiceForm, OpeningStockForm, searchProducts } from "../src/screens/OpeningForms";
import { DealForm, SalesOrderForm, SalesOrderPage } from "../src/screens/SalesForms";
import { Answer, periodWord, readyFor, ReportForm, Reports, titleOf, toQuestion } from "../src/screens/Reports";
import { DealsView, Sales, SalesOrdersView } from "../src/screens/Sales";
import { AccountForm, LimitsView, Settings } from "../src/screens/Settings";
import { Setup } from "../src/screens/Setup";
import { changedFields } from "../src/screens/shared";
import { DeliveryForm, inStock, withStock, WriteOffForm } from "../src/screens/StockForms";
import { loadError, Today, TodayPage } from "../src/screens/Today";

const money = { minorUnits: "1000", currency: "USD", scale: 2 };
/** What the server sends a role without `accounting:read`: no ledger, stock value or purchase prices. */
const limited = withDefaults({
  tenantId: "t",
  companyId: "c",
  currency: "USD",
  scale: 2,
  inventory: { products: [{ id: "p", sku: "S-1", name: "Sensor", uom: "unit", costingMethod: "fifo", isActive: true }], locations: [] },
  parties: [{ id: "v", kind: "organization", name: "Apex Supply", isActive: true }],
  opportunities: [{ id: "o", partyId: "p", title: "Deal", stageId: "proposal", expectedRevenue: money, probabilityBps: 5000, probabilitySource: "manual" }],
  inventoryAvailability: [
    { productId: "p", sku: "S-1", name: "Sensor", costingMethod: "fifo", locationId: "l", locationCode: "WH", locationName: "Main", onHand: "5", reserved: "0", available: "5" },
  ],
  purchaseOrders: [
    {
      id: "po-1",
      number: "7",
      vendorPartyId: "v",
      currency: "USD",
      scale: 2,
      orderDate: "2026-01-01",
      status: "received",
      lines: [{ lineId: "line-1", productId: "p", description: "Sensor", orderedQty: "5", receivedQty: "5", billedQty: "0", taxRateBps: 0 }],
    },
  ],
});
/** What the moved pages are handed in place of the dashboard. */
const workspaceOf = ({ tenantId, companyId, role, currency, scale, needsSetup, accounts, fiscalPeriods, settingAccounts }: DashboardData): WorkspaceDto => ({
  tenantId,
  companyId,
  role,
  currency,
  scale,
  needsSetup,
  accounts,
  fiscalPeriods,
  pipelineStages: [{ id: "proposal", name: "Proposal", sequence: 1, category: "open", defaultProbabilityBps: 5000 }],
  ...(settingAccounts === undefined ? {} : { settingAccounts }),
  tooLong: [],
});
const props = { data: limited, workspace: workspaceOf(limited), version: 0, busy: false, run: () => undefined, onSaved: async () => undefined, open: () => undefined, openRecord: () => undefined, mayOpenRecord: () => true };
const contactList = (rows: readonly PartyDto[], more: Partial<ListState<PartyDto, ContactsQuery>> = {}): ListState<PartyDto, ContactsQuery> => ({ ...emptyList<PartyDto, ContactsQuery>({}, false), rows, loaded: true, ...more });
const contactsView = (state: ListState<PartyDto, ContactsQuery>, area: string | null = "crm", search = "") => (
  <ContactsView state={state} search={search} area={area} onSearch={() => undefined} onNew={() => undefined} onEdit={() => undefined} onMore={() => undefined} onRetry={() => undefined} />
);
const ready = <T,>(value: T): Loaded<T> => ({ status: "ready", value, reloading: false });
const balanced: TrialBalanceDto = { totalDebits: "0", totalCredits: "0", isBalanced: true, accounts: [] };

const listOfRows = <Row, Query, Total = never>(rows: readonly Row[], total?: Total): ListState<Row, Query, Total> => ({ ...emptyList<Row, Query, Total>(undefined, false), rows, total, loaded: true });
const nothing = () => undefined;

const listedDeal: ListedDealDto = { ...limited.opportunities[0]!, contact: "Apex Supply", stage: "Proposal" };
const listedSale: ListedSalesOrderDto = { id: "s-1", number: "12", partyId: "v", orderDate: "2026-07-10", status: "confirmed", total: money, customer: "Apex Supply" };
const listedPurchase: ListedPurchaseOrderDto = { id: "po-1", number: "7", vendorPartyId: "v", orderDate: "2026-01-01", status: "received", supplier: "Apex Supply", firstItem: "Sensor", moreItems: 0 };
const mainPlace = { locationId: "l", location: "Main", available: "5" };
const toSend: DeliveryRowDto = { orderId: "s-1", orderNumber: "12", lineNo: 1, orderDate: "2026-07-10", customer: "Acme", productId: "p", sku: "S-1", product: "Sensor", uom: "unit", ordered: "8", delivered: "2", remaining: "6", places: [mainPlace] };
const stockRow: StockRowDto = { productId: "p", sku: "S-1", product: "Sensor", uom: "unit", locationId: "l", location: "Main", onHand: "5", reserved: "0", available: "5" };
const levelRow: StockLevelDto = { productId: "p", sku: "S-1", name: "Sensor", unit: "unit", minQty: "5", maxQty: "20", onHandQty: "2", onOrderQty: "0", toDeliverQty: "0", expectedQty: "2", state: "low", orderQty: "18" };
const layer: CostLayerDto = { id: "layer-1", productId: "p", moveId: "move-1", remainingQty: "5", unitCost: money, remainingValue: money, receivedDate: "2026-01-01", sku: "S-1", product: "Sensor" };

/** The lists of the Sales, Purchasing and Inventory pages with a row in each, as they look once loaded. */
const salesLists = (can: (permission: string) => boolean) => (
  <>
    <DealsView state={listOfRows([listedDeal])} search="" workspace={workspaceOf(limited)} mayMove={can("crm:write")} mayAdd={can("crm:write")} onSearch={nothing} onNew={nothing} onMove={nothing} onMore={nothing} onRetry={nothing} />
    <SalesOrdersView state={listOfRows([listedSale])} search="" status="" currency="USD" showsInvoices={can("accounting:read")} mayAdd={can("crm:write")} onSearch={nothing} onStatus={nothing} onNew={nothing} onOpen={nothing} onMore={nothing} onRetry={nothing} />
  </>
);
const purchasingLists = (can: (permission: string) => boolean) => (
  <PurchaseOrdersView
    state={listOfRows([can("accounting:read") ? { ...listedPurchase, total: money } : listedPurchase], can("accounting:read") ? { interimNet: "-500" } : undefined)}
    search=""
    status=""
    workspace={workspaceOf(limited)}
    mayAdd={can("purchase:write")}
    onSearch={nothing}
    onStatus={nothing}
    onNew={nothing}
    onOpen={nothing}
    onMore={nothing}
    onRetry={nothing}
  />
);
const inventoryLists = (can: (permission: string) => boolean, deliveries: readonly DeliveryRowDto[] = [toSend]) => (
  <>
    <ToDeliverView state={listOfRows(deliveries)} search="" mayDeliver={can("inventory:write")} onSearch={nothing} onDeliver={nothing} onMore={nothing} onRetry={nothing} />
    <ProductsView state={listOfRows(limited.inventory.products)} search="" mayWrite={can("inventory:write")} onSearch={nothing} onNew={nothing} onEdit={nothing} onMore={nothing} onRetry={nothing} />
    <StockLevels levels={ready({ rows: [levelRow], tooLong: false })} search="" onSearch={nothing} onRetry={nothing} can={can} busy={false} run={nothing} onSet={nothing} />
    <StockView state={listOfRows([stockRow])} search="" mayWrite={can("inventory:write")} onSearch={nothing} onWriteOff={nothing} onMore={nothing} onRetry={nothing} />
    {can("accounting:read") && <StockValueView state={listOfRows([layer])} currency="USD" search="" onSearch={nothing} onMore={nothing} onRetry={nothing} />}
  </>
);

describe("screens for a role that may not read accounting", () => {
  it.each([
    ["Today", Today],
    ["Sales", Sales],
    ["Inventory", Inventory],
    ["Purchasing", Purchasing],
    ["Contacts", Contacts],
  ])("%s renders, with no claim about the ledger and no stock value", (_name, Screen) => {
    const html = renderToStaticMarkup(<Screen {...props} can={(permission) => permission !== "accounting:read"} />);
    expect(html).toContain("<h1");
    expect(html).not.toMatch(/balance|Every receipt has its bill|Stock value|oz-state--posted|Post bill/i);
  });

  it("their loaded lists make no such claim either", () => {
    const can = (permission: string) => permission !== "accounting:read";
    const shown = renderToStaticMarkup(
      <>
        {salesLists(can)}
        {purchasingLists(can)}
        {inventoryLists(can)}
      </>,
    );
    expect(shown).not.toMatch(/balance|Every receipt has its bill|billed but|not billed|Stock value|oz-state--posted|Post bill|>Invoice</i);
    expect(renderToStaticMarkup(purchasingLists(can))).not.toContain("Total");
  });

  it("asks for stock value only with both permissions", () => {
    const page = (can: (permission: string) => boolean) => renderToStaticMarkup(<Inventory {...props} can={can} />);
    expect(page(() => true)).toContain("Stock value by receipt");
    for (const missing of ["accounting:read", "inventory:read"]) {
      expect(page((permission) => permission !== missing)).not.toContain("Stock value");
    }
  });
});

const only = (...permissions: string[]) => (permission: string) => permissions.includes(permission);
const html = (element: ReactElement) => renderToStaticMarkup(element);

describe("setup", () => {
  it("is a form for the owner, and a pointer to the owner for everyone else", () => {
    expect(html(<Setup can={only("company:configure")} onSaved={props.onSaved} />)).toMatch(/<form.*Set up company/s);
    const other = html(<Setup can={only("accounting:write")} onSaved={props.onSaved} />);
    expect(other).toContain("Its owner has to finish setup");
    expect(other).not.toContain("<form");
  });
});

describe("lists of records", () => {
  it("show names, never ids, and the buttons only to those who may change them", () => {
    const shown = html(
      <>
        {purchasingLists(only())}
        {salesLists(only())}
        {inventoryLists(only())}
      </>,
    );
    expect(shown).toContain("Apex Supply");
    expect(shown).toContain("PO 7");
    expect(shown).toContain("SO 12");
    expect(shown.replaceAll(/<[^>]*>/g, " ")).not.toMatch(/po-1|line-1|s-1\b|layer-1|move-1| v /);
    for (const [Screen, button, permission] of [
      [Contacts, "New contact", "purchase:write"],
      [Inventory, "New product", "inventory:write"],
      [Sales, "New deal", "crm:write"],
      [Sales, "New order", "crm:write"],
      [Purchasing, "New order", "purchase:write"],
      [Accounting, "New bill", "accounting:write"],
      [Accounting, "New entry", "accounting:write"],
      [Settings, "New account", "accounting:write"],
      [Settings, "Bring in an invoice or bill", "accounting:write"],
      [Settings, "Open next year", "accounting:close_period"],
    ] as const) {
      const data = { ...limited, fiscalPeriods: [{ id: "a", startDate: "2027-01-01", endDate: "2027-01-31", status: "open" }] };
      expect(html(<Screen {...props} workspace={workspaceOf(data)} can={only(permission)} />)).toContain(button);
      expect(html(<Screen {...props} workspace={workspaceOf(data)} can={only()} />)).not.toContain(button);
    }
  });

  it("offer to close only the oldest open period", () => {
    const periods = [
      { id: "a", startDate: "2027-01-01", endDate: "2027-01-31", status: "closed" },
      { id: "b", startDate: "2027-02-01", endDate: "2027-02-28", status: "open" },
      { id: "c", startDate: "2027-03-01", endDate: "2027-03-31", status: "open" },
    ];
    const shown = html(<Settings {...props} workspace={workspaceOf({ ...limited, fiscalPeriods: periods })} can={only("accounting:close_period")} />);
    expect(shown.match(/aria-label="Close [^"]+"/g)).toEqual(['aria-label="Close February 2027"']);
  });

  it("use neither Jade nor Indigo for records people keep", () => {
    for (const Screen of [Contacts, Inventory, Settings]) {
      expect(html(<Screen {...props} can={() => true} />)).not.toMatch(/--posted|--proposed|oz-proposed/);
    }
    expect(html(inventoryLists(() => true))).not.toMatch(/--posted|--proposed|oz-proposed/);
  });
});

describe("the contacts list", () => {
  const apex: PartyDto = { id: "id-apex", kind: "organization", name: "Apex Supply", isActive: true };
  const zed: PartyDto = { id: "id-zed", kind: "person", name: "Zed", email: "zed@x.test", isActive: false };

  it("keeps the server's order, shows no id, and offers Edit only to those who may change", () => {
    const shown = html(contactsView(contactList([zed, apex])));
    expect(shown.indexOf("Zed")).toBeLessThan(shown.indexOf("Apex Supply"));
    expect(shown).toMatch(/Search contacts<\/label><input/);
    expect(shown).toContain('aria-label="Edit Zed"');
    expect(shown).not.toMatch(/id-apex|id-zed|Show more|Loading/);
    expect(html(contactsView(contactList([apex]), null))).not.toMatch(/Edit|New contact/);
  });

  it("says Loading before the first rows, and that there are none only after an answer", () => {
    const loading = html(contactsView(emptyList({}, true)));
    expect(loading).toContain("Loading…");
    expect(loading).not.toMatch(/<table|No contacts/);
    expect(html(contactsView(contactList([])))).toContain("No contacts yet");
    expect(html(contactsView(contactList([], { query: { search: "q" } }), "crm", "q"))).toContain("No contacts match.");
  });

  it("offers Show more only when there is more", () => {
    expect(html(contactsView(contactList([apex], { hasMore: true })))).toContain("Show more");
    expect(html(contactsView(contactList([apex], { hasMore: true, loadingMore: true })))).toMatch(/disabled=""[^>]*>Loading…/);
  });

  it("I-LOAD-12: offers Try again after a failure, and keeps the rows when only more failed", () => {
    const error = new ApiError("The server did not answer", 500);
    const first = html(contactsView(contactList([], { loaded: false, failed: { during: "load", error } })));
    expect(first).toMatch(/could not be loaded.*The server did not answer.*Try again/s);
    expect(first).not.toMatch(/<table|Loading/);
    const more = html(contactsView(contactList([apex], { hasMore: true, failed: { during: "more", error } })));
    expect(more).toMatch(/Apex Supply.*More contacts could not be loaded.*Try again/s);
    expect(more).not.toContain("Show more");
  });
});

describe("the purchasing limits on Settings (I-LOAD-12)", () => {
  const view = (loaded: Parameters<typeof LimitsView>[0]["loaded"]) => renderToStaticMarkup(<LimitsView loaded={loaded} onRetry={() => undefined} onChange={() => undefined} />);

  it("say that they are loading, and offer to try again when they fail", () => {
    expect(view({ status: "loading" })).toContain("Loading…");
    const failed = view({ status: "failed", error: new Error("no") });
    expect(failed).toContain("Try again");
    expect(failed).not.toContain("Change limits");
    const ready = view({ status: "ready", reloading: false, value: { maxPriceVarianceBps: 500, allowUnreceivedBilling: false } });
    expect(ready).toContain("Change limits");
    expect(ready).not.toContain("Try again");
  });
});

describe("Settings with a list that is too long", () => {
  const shown = (...tooLong: string[]) => {
    const { accounts: _accounts, fiscalPeriods: _periods, ...rest } = workspaceOf({ ...limited, settingAccounts: { arAccountId: "a", apAccountId: "b", taxReceivableAccountId: "c" } });
    return html(<Settings {...props} workspace={{ ...rest, tooLong }} can={() => true} />);
  };

  it("says so in that section, in place of an empty list", () => {
    const accounts = shown("accounts");
    expect(accounts).toContain("There are more than 2,000 accounts, so they cannot be listed here.");
    expect(accounts).toContain("default accounts cannot be shown or changed here");
    expect(accounts).not.toMatch(/No accounts yet|Not chosen yet|Change default accounts/);
    const periods = shown("fiscalPeriods");
    expect(periods).toContain("There are more than 2,000 periods, so they cannot be listed here.");
    expect(periods).not.toMatch(/No periods yet|Open next year|more than 2,000 accounts/);
  });
});

it("I-LOAD-11: only the pages that have not moved ask for the dashboard", () => {
  expect(Object.fromEntries(WORKSPACES.map(({ id }) => [id, needsDashboard(id)]))).toEqual({
    today: false,
    approvals: true,
    accounting: false,
    sales: false,
    inventory: false,
    purchasing: false,
    contacts: false,
    reports: false,
    settings: false,
    agents: false,
    members: false,
  });
});

it("a change sends only what the person changed", () => {
  const before = { name: "Acme", email: null as string | null, isActive: true };
  expect(changedFields(before, { ...before })).toBeNull();
  expect(changedFields(before, { ...before, email: "a@b.test" })).toEqual({ email: "a@b.test" });
  expect(changedFields({ ...before, email: "a@b.test" }, before)).toEqual({ email: null });
});

const usd = (minorUnits: string) => ({ minorUnits, currency: "USD", scale: 2 });
const day = { today: "2026-04-30", period: { from: "2026-04-01", to: "2026-04-30" }, previous: { from: "2026-03-02", to: "2026-03-31" } };
const findings: readonly FindingDto[] = [
  { check: "ledger_unbalanced", state: "stopped", debits: usd("200"), credits: usd("100") },
  { check: "customers_late", state: "attention", amount: usd("40001"), oldestDays: 31 },
  { check: "suppliers_late", state: "attention", amount: usd("20000"), oldestDays: 1 },
  { check: "one_customer_owes_most", state: "attention", contact: { id: "party-7", name: "Acme" }, amount: usd("99900"), shareBps: 6250 },
  { check: "margin_fell", state: "attention", currency: "USD", beforeBps: 6000, nowBps: -1250 },
  { check: "purchase_prices_drifted", state: "attention", variance: usd("-601"), costOfGoodsSold: usd("30000") },
  { check: "payment_account_unmarked", state: "attention", account: { id: "acc-till", name: "1050 Till" } },
];
const brief: BriefDto = {
  ...day,
  findings,
  notChecked: [],
  figures: {
    cash: [usd("150000")],
    customersOwe: { total: [usd("100000"), { minorUnits: "500", currency: "EUR", scale: 2 }], late: [usd("40001")] },
    suppliersAreOwed: { total: [usd("20000")], late: [usd("0")] },
    cashAfterSettling: [usd("230000")],
    revenue: { now: [usd("50000")], before: [usd("100000")] },
    costOfGoodsSold: { now: [usd("56250")], before: [usd("40000")] },
    grossMargin: { now: [{ currency: "USD", bps: -1250 }], before: [{ currency: "USD", bps: 6000 }] },
    goodsNotBilled: [usd("7601")],
    stockValue: [usd("1000")],
    openDeals: [usd("501")],
    openPurchaseOrders: 1,
  },
};

describe("Today", () => {
  const today = (shown: BriefDto | null, failed: string | null = null, can: (permission: string) => boolean = () => true, balance: Loaded<TrialBalanceDto | null> = ready(balanced)) =>
    html(
      <TodayPage
        {...props}
        can={can}
        brief={shown === null ? (failed === null ? { status: "loading" } : { status: "failed", error: new ApiError(failed, 500) }) : ready(shown)}
        balance={balance}
        onRetryBrief={close}
        onRetryBalance={close}
      />,
    );

  it("says how many things need a look, in words, each with its mark and the page that handles it", () => {
    const page = today(brief);
    expect(page).toMatch(/<h1[^>]*>7 things need a look<\/h1>/);
    expect(page.match(/<li>/g)).toHaveLength(7);
    for (const words of ["The ledger does not balance", "Customers are late with USD 400.01", "31 days past", "1 day past", "Acme owes 62.5% of what customers owe", "fell from 60% to -12.5%", "-USD 6.01", "A payment used 1050 Till"]) {
      expect(page).toContain(words);
    }
    expect(page.match(/Open (Accounting|Purchasing|Settings)<\/button>/g)).toHaveLength(7);
    // I-PULSE-16: every finding has its own mark and word, and only the ledger's is the serious one.
    const marks = [...page.matchAll(/<li><span class="oz-state oz-state--(\w+)"><svg.*?<\/svg><span>([^<]+)<\/span>/g)].map(([, state, word]) => [state, word]);
    expect(marks).toEqual([["stopped", "Stopped"], ...Array.from({ length: 6 }, () => ["attention", "Needs a look"])]);
    expect(page).not.toMatch(/party-7|acc-till|40001|[a-z]_[a-z]/);
  });

  it("shows amounts in another currency with their code, and never adds them up", () => {
    expect(today(brief)).toContain("1,000.00, EUR 5.00");
  });

  it("says that nothing needs a look only to someone for whom it was checked", () => {
    const quiet = { ...brief, findings: [], notChecked: [{ check: "margin_fell" as const, reason: "No sales in both periods to compare" }] };
    expect(today(quiet)).toContain("Nothing needs a look");
    expect(today(quiet)).toContain("Not checked: change in gross margin. No sales in both periods to compare.");
    const sales = today({ ...day, findings: [], notChecked: [], figures: { openDeals: [usd("501")] } }, null, only("crm:read"));
    expect(sales).toMatch(/<h1[^>]*>Today<\/h1>/);
    expect(sales).toContain("5.01");
    expect(sales).not.toMatch(/needs? a look|balance|Stock value|Cash|Revenue/);
  });

  it("says that payments were not checked while no account is marked", () => {
    const page = today({ ...brief, findings: [], notChecked: [{ check: "payment_account_unmarked", reason: "Mark your bank and cash accounts in Settings" }] });
    expect(page).toContain("Not checked: accounts used for payments. Mark your bank and cash accounts in Settings.");
  });

  it("links only to pages the reader may open", () => {
    const page = today({ ...brief, findings: findings.slice(5) }, null, only("accounting:read"));
    expect(page).not.toContain("Open Purchasing");
  });

  it("shows why a figure is unknown instead of zero", () => {
    const page = today({ ...brief, figures: { cash: { unknown: "Mark your bank and cash accounts in Settings" } } });
    expect(page).toContain("Mark your bank and cash accounts in Settings");
    expect(page).not.toContain("0.00</td>");
  });

  it("blames the clock, not the reader, when the date is refused", () => {
    expect(loadError(new ApiError("Some values are missing", 400, undefined, { today: "Check this value" }))).toMatch(/clock/);
    expect(loadError(new ApiError("No access", 403, undefined, {}))).toBe("No access");
  });

  it("says when the brief could not be loaded, and keeps the rest of the page", () => {
    const page = today(null, "The server did not answer");
    expect(page).toContain("could not be loaded");
    expect(page).toMatch(/balance/);
    expect(page).not.toMatch(/needs? a look/);
    expect(page).toMatch(/Try again/);
  });

  it("I-LOAD-12: loads and fails the ledger line on its own", () => {
    const loading = today(brief, null, all, { status: "loading" });
    expect(loading).toContain("Loading…");
    expect(loading).not.toMatch(/The ledger balances|oz-state--posted/);
    const failed = today(brief, null, all, { status: "failed", error: new ApiError("The server did not answer", 500) });
    expect(failed).toContain("The trial balance could not be loaded");
    expect(failed).toContain("Try again");
    expect(failed).toContain("7 things need a look");
    expect(failed).not.toContain("The ledger balances");
    expect(today(brief, null, only("crm:read"), { status: "failed", error: new Error("x") })).not.toContain("trial balance");
  });
});

describe("Reports", () => {
  const contacts: ReportDto = {
    rows: [
      { keys: { partyId: "party-7", status: "partially_paid", period: "2026-01" }, names: { partyId: "Acme" }, values: { open_amount: usd("123456"), count: 1200 } },
      { keys: { partyId: "party-8", status: "posted", period: "2026-02" }, names: { partyId: "Bolt" }, values: { open_amount: { minorUnits: "-500", currency: "EUR", scale: 2 }, count: 1 } },
    ],
    totals: [{ open_amount: { minorUnits: "-500", currency: "EUR", scale: 2 }, count: 1 }, { open_amount: usd("999999"), count: 1300 }],
    matched: 240,
    truncated: true,
  };
  const question = { dataset: "invoices", dimensions: ["partyId", "status"], measures: ["open_amount", "count"], filters: [], timeGrain: "month", limit: 100 } as const;
  const none = () => undefined;

  it("I-PULSE-16: shows names, words and written amounts, never an id or a smallest-unit amount", () => {
    const page = html(<Answer question={question} report={contacts} currency="USD" onMore={none} />);
    for (const words of ["January 2026", "Acme", "Partly paid", "1,234.56", "1,200", "Unpaid, USD", "-EUR 5.00; USD 9,999.99", "EUR 1; USD 1,300"]) {
      expect(page).toContain(words);
    }
    expect(page).not.toMatch(/party-\d|123456|999999|2026-01|[a-z]_[a-z]|oz-state--|--posted|--proposed/);
  });

  it("says when the list is cut short, and offers the rest", () => {
    const cut = html(<Answer question={question} report={contacts} currency="USD" onMore={none} />);
    expect(cut).toContain("Showing 2 of 240 rows. The totals cover all of them.");
    expect(cut).toContain("Show up to 1,000");
    expect(html(<Answer question={{ ...question, limit: 1000 }} report={contacts} currency="USD" onMore={none} />)).not.toContain("Show up to");
    expect(html(<Answer question={question} report={{ rows: [], totals: [], matched: 0, truncated: false }} currency="USD" onMore={none} />)).toContain("Nothing matches");
  });

  it("offers only what the reader may ask, and opens on the first of it", () => {
    const asked = (...permissions: string[]) => readyFor(only(...permissions)).map(({ choices }) => choices.about);
    expect(asked("crm:read")).toEqual(["opportunities"]);
    expect(new Set(asked("accounting:read"))).toEqual(new Set(["invoices", "ledger_lines"]));
    expect(new Set(asked("accounting:read", "purchase:read", "inventory:read", "crm:read")).size).toBe(5);
    const sales = html(<Reports {...props} can={only("crm:read")} />);
    expect(sales).toContain("Deals by stage");
    expect(sales).not.toMatch(/Ledger|Invoices|Stock value|Purchase orders/);
    expect(html(<Reports {...props} can={only("accounting:read")} />)).toContain("Sales by month");
  });

  it("asks exactly what the form says", () => {
    const ready = readyFor(() => true).find(({ label }) => label === "Who owes you most")!.choices;
    expect(toQuestion({ ...ready, from: "2026-01-01" })).toEqual({
      dataset: "invoices",
      dimensions: ["partyId"],
      measures: ["open_amount", "count"],
      filters: [
        { field: "direction", op: "in", values: ["customer_invoice"] },
        { field: "status", op: "in", values: ["posted", "partially_paid"] },
        { field: "issueDate", op: "between", from: "2026-01-01" },
      ],
      orderBy: { field: "open_amount", direction: "desc" },
      limit: 100,
    });
    const form = html(<ReportForm can={() => true} value={{ ...ready, from: "2026-02-01", to: "2026-01-01" }} busy={false} onChange={none} onAsk={none} />);
    expect(form).toMatch(/<option value="Not fully paid" selected="">/);
    expect(form).toContain("This is before the first day");
  });

  it("says above the answer what was asked", () => {
    const titles = readyFor(() => true).map(({ choices }) => titleOf(toQuestion(choices)));
    expect(titles).toEqual([
      "Invoices to customers, by month",
      "Invoices to customers, not fully paid, by contact",
      "Bills from suppliers, not fully paid, by contact",
      "Ledger, expense, by account",
      "Deals, by stage",
      "Purchase orders, by supplier",
      "Stock value, by product",
    ]);
    const ready = readyFor(() => true)[2]!.choices;
    expect(titleOf(toQuestion({ ...ready, grain: "month", from: "2026-01-01", to: "2026-03-31" }))).toBe("Bills from suppliers, not fully paid, issue date from 2026-01-01 to 2026-03-31, by month and contact");
    expect(html(<Answer question={toQuestion(ready)} report={contacts} currency="USD" onMore={none} />)).toMatch(/<h2[^>]*>Bills from suppliers, not fully paid, by contact<\/h2>/);
  });

  it("names periods as people do", () => {
    expect(["2026-03-09", "2026-03", "2026-Q2", "2026", "(none)"].map(periodWord)).toEqual(["2026-03-09", "March 2026", "Q2 2026", "2026", "No date"]);
  });
});

const settlement = { entryId: "e-pay", date: "2026-07-20", amount: money };
const bill = {
  id: "i-1",
  number: "4",
  direction: "vendor_bill" as const,
  partyId: "v",
  currency: "USD",
  scale: 2,
  issueDate: "2026-07-10",
  status: "posted",
  lines: [{ description: "Rent", quantity: "1", unitPrice: money, discountBps: 0, taxRateBps: 0, net: money, revenueOrExpenseAccountId: "acc-1" }],
  settlements: [] as (typeof settlement & { reversedOn?: string })[],
  amountPaid: { ...money, minorUnits: "0" },
  total: money,
  unpaid: money,
  isMatched: false,
};
const books = withDefaults({
  ...limited,
  accounts: [
    { id: "acc-1", code: "6000", name: "Rent", type: "expense", isActive: true, isCash: false },
    { id: "acc-bank", code: "1000", name: "Bank", type: "asset", isActive: true, isCash: false },
    { id: "acc-ar", code: "1100", name: "Receivable", type: "asset", isActive: true, isCash: false },
    { id: "acc-old", code: "6900", name: "Old expense", type: "expense", isActive: false, isCash: false },
  ],
  settingAccounts: { arAccountId: "acc-ar", apAccountId: "x", taxReceivableAccountId: "x" },
  invoices: [bill],
  journalEntries: [
    { id: "e-1", number: "1", sourceType: "invoice", sourceId: "i-1", currency: "USD", entryDate: "2026-07-10", postedAt: "2026-07-10T00:00:00Z", status: "posted", lines: [] },
    { id: "e-pay", number: "2", sourceType: "payment", sourceId: "e-pay", currency: "USD", entryDate: "2026-07-20", postedAt: "2026-07-20T00:00:00Z", status: "posted", lines: [] },
  ],
});
const sale = {
  id: "s-1",
  number: "12",
  partyId: "v",
  currency: "USD",
  scale: 2,
  orderDate: "2026-07-10",
  status: "draft",
  lines: [{ description: "Work", quantity: "1", unitPrice: money, discountBps: 0, taxRateBps: 0 }],
  total: money,
};
const all = () => true;
const close = () => undefined;

/** The same documents as the server now answers with them, one record at a time. */
const billRecord: InvoiceRecordDto = { ...bill, contact: "Apex Supply", lines: bill.lines.map((line) => ({ ...line, account: "6000 Rent" })), settlements: [] };
const recordedPayment = { ...settlement, isRecorded: true };
const entryRecord: EntryRecordDto = { ...books.journalEntries[0]!, about: { kind: "invoice", direction: "vendor_bill", number: "4" }, lines: [] };
const listedBill: ListedInvoiceDto = { id: bill.id, number: bill.number, direction: "vendor_bill", partyId: bill.partyId, issueDate: bill.issueDate, status: bill.status, total: money, unpaid: money, contact: "Apex Supply" };
const listedEntry: ListedEntryDto = { id: "e-pay", number: "2", entryDate: "2026-07-20", about: { kind: "payment", direction: "vendor_bill", number: "4" }, amount: money };
const listOf = <Row, Query>(query: Query, rows: readonly Row[], more: Partial<ListState<Row, Query>> = {}): ListState<Row, Query> => ({ ...emptyList<Row, Query>(query, false), rows, loaded: true, ...more });
const pageProps = { workspace: workspaceOf(books), version: 0, onSaved: props.onSaved, openRecord: props.openRecord, mayOpenRecord: props.mayOpenRecord };
const invoicePage = (invoice: InvoiceRecordDto, can: (permission: string) => boolean = all) => <InvoicePage {...pageProps} can={can} invoice={invoice} onClose={close} />;
/** The three lists of the Accounting page with a row in each, as they look once loaded. */
const accountingLists = (can: (permission: string) => boolean) => (
  <>
    <TrialBalanceSection balance={ready(balanced)} workspace={workspaceOf(books)} onRetry={close} />
    <InvoicesView state={listOf({}, [listedBill], { hasMore: true })} search="" direction="all" status="" currency="USD" mayAdd={can("accounting:write")} onSearch={close} onDirection={close} onStatus={close} onNew={close} onOpen={close} onMore={close} onRetry={close} />
    <JournalView state={listOf({}, [listedEntry])} search="" currency="USD" mayAdd={can("accounting:write")} onSearch={close} onNew={close} onOpen={close} onMore={close} onRetry={close} />
    <AuditLogView state={listOf({}, [])} check={{ status: "unchecked" }} onCheck={close} onMore={close} onRetry={close} />
  </>
);

it("an account can be marked as bank or cash, but not receivables or an expense, and the list shows it", () => {
  const form = (id: string) => html(<AccountForm account={books.accounts.find((account) => account.id === id)!} data={books} onSaved={props.onSaved} onClose={close} />);
  expect(form("acc-bank")).toMatch(/Bank or cash<\/label><select[^>]*>.*?Yes/);
  for (const id of ["acc-ar", "acc-1"]) {
    expect(form(id)).not.toContain("Bank or cash");
  }
  const list = (isCash: boolean) => html(<Settings {...props} workspace={workspaceOf({ ...books, accounts: [{ ...books.accounts[1]!, isCash }] })} can={all} />);
  expect(list(true)).toMatch(/Bank or cash<\/th>.*<td>Yes<\/td>/);
  expect(list(false)).not.toContain("<td>Yes</td>");
});

const saleRecord = (changes: Partial<SalesOrderRecordDto> = {}): SalesOrderRecordDto => ({ ...sale, customer: "Apex Supply", ...changes });
const purchaseRecord = (changes: Partial<PurchaseOrderRecordDto> = {}): PurchaseOrderRecordDto => ({ ...limited.purchaseOrders[0]!, supplier: "Apex Supply", ...changes });
const recordProps = { workspace: workspaceOf(books), version: 0, busy: false, run: close, onSaved: props.onSaved, onClose: close, openRecord: props.openRecord, mayOpenRecord: props.mayOpenRecord };
const salePage = (order: SalesOrderRecordDto, can: (permission: string) => boolean = all) => <SalesOrderPage {...recordProps} can={can} order={order} />;
const purchasePage = (order: PurchaseOrderRecordDto, can: (permission: string) => boolean = all) => <PurchaseOrderPage {...recordProps} can={can} order={order} />;

describe("one sales order", () => {
  const page = (status: string, can: (permission: string) => boolean = all) => html(salePage(saleRecord({ status }), can));

  it("offers only what its status and the role allow", () => {
    const offers = (shown: string) => ["Confirm order", "Post invoice", "Cancel order"].filter((label) => shown.includes(label));
    expect(offers(page("draft"))).toEqual(["Confirm order", "Cancel order"]);
    expect(offers(page("confirmed"))).toEqual(["Post invoice", "Cancel order"]);
    for (const status of ["invoiced", "cancelled"]) {
      expect(offers(page(status)), status).toEqual([]);
    }
    expect(offers(page("confirmed", only("crm:invoice")))).toEqual(["Post invoice"]);
    expect(offers(page("draft", only()))).toEqual([]);
  });

  it("has no Jade until it is invoiced, never Indigo, and no id", () => {
    expect(page("confirmed")).not.toMatch(/--posted|--proposed|s-1/);
    expect(page("invoiced")).toContain("oz-state--posted");
  });
});

describe("one purchase order", () => {
  const order = limited.purchaseOrders[0]!;
  const page = (changes: Partial<PurchaseOrderRecordDto>) => html(purchasePage(purchaseRecord(changes)));

  it("can be cancelled until goods arrive, and billed only by those who see prices", () => {
    const fresh = order.lines.map((line) => ({ ...line, receivedQty: "0" }));
    expect(page({ status: "confirmed", lines: fresh })).toMatch(/Cancel order.*Receive 5/s);
    expect(page({ status: "received" })).not.toMatch(/Cancel order|Post bill/);
    expect(page({ status: "received", lines: order.lines.map((line) => ({ ...line, unitPrice: money })) })).toContain("Post bill for 5");
  });
});

describe("one invoice or bill", () => {
  const page = (changes: Partial<InvoiceRecordDto>, can: (permission: string) => boolean = all) => html(invoicePage({ ...billRecord, ...changes }, can));
  const offers = (shown: string) => ["Record payment", ">Void</button", ">Reverse</button"].filter((label) => shown.includes(label));

  it("can be voided only without payments and without a purchase order, and a payment reversed only once", () => {
    expect(offers(page({}))).toEqual(["Record payment", ">Void</button"]);
    expect(offers(page({ isMatched: true }))).toEqual(["Record payment"]);
    expect(offers(page({ status: "partially_paid", settlements: [recordedPayment] }))).toEqual(["Record payment", ">Reverse</button"]);
    expect(offers(page({ settlements: [{ ...recordedPayment, reversedOn: "2026-07-21" }] }))).toEqual(["Record payment", ">Void</button"]);
    expect(offers(page({ status: "paid", settlements: [recordedPayment] }))).toEqual([">Reverse</button"]);
    expect(offers(page({ status: "voided" }))).toEqual([]);
    expect(offers(page({ settlements: [recordedPayment] }, only("accounting:read")))).toEqual([]);
  });

  it("I-DISC-04: shows what each line comes to, and a discount only when there is one", () => {
    const plain = page({});
    expect(plain).toMatch(/>Amount, USD<\/th>/);
    expect(plain).not.toMatch(/>Discount<\/th>/);
    const price = { ...money, minorUnits: "900000" };
    const shown = page({ lines: [{ ...billRecord.lines[0]!, quantity: "2", unitPrice: price, discountBps: 1000, net: { ...money, minorUnits: "1620000" } }] });
    expect(shown).toMatch(/>Discount<\/th>/);
    expect(shown).toMatch(/>2<\/td>.*>9,000\.00<\/td>.*>10\.00%<\/td>.*>16,200\.00<\/td>/);
  });

  it("leaves a payment that came from the bank alone", () => {
    expect(offers(page({ status: "paid", settlements: [{ ...recordedPayment, isRecorded: false }] }))).toEqual([]);
  });
});

describe("the accounting page", () => {
  it("says what each entry is about, without an id", () => {
    const row = { seq: 1, entity: "invoice", recordId: "i-1", name: "Bill 4", action: "post", actorId: "user", hash: "sha256:abc", prevHash: "", createdAt: "2026-07-10T00:00:00Z" };
    const shown = html(
      <>
        {accountingLists(all)}
        <AuditLogView state={listOf({}, [row])} check={{ status: "unchecked" }} onCheck={close} onMore={close} onRetry={close} />
      </>,
    );
    expect(shown).toMatch(/>Bill 4<\/td>/);
    expect(shown).toContain("Payment of bill 4");
    expect(shown).not.toMatch(/>(?:i-1|e-1|e-pay|v)</);
  });
});

describe("forms for new documents", () => {
  it("offer only active records, and never an account that documents keep", () => {
    const shown = html(<JournalForm workspace={workspaceOf(books)} onSaved={props.onSaved} onClose={close} />);
    expect(shown).toContain("1000 Bank");
    expect(shown).not.toMatch(/1100 Receivable|6900 Old expense/);
  });

  it("use neither Jade nor Indigo for what a person types", () => {
    for (const form of [
      <SalesOrderForm workspace={workspaceOf(books)} can={all} onSaved={props.onSaved} onClose={close} />,
      <PurchaseOrderForm workspace={workspaceOf(books)} onSaved={props.onSaved} onClose={close} />,
      <JournalForm workspace={workspaceOf(books)} onSaved={props.onSaved} onClose={close} />,
    ]) {
      expect(html(form)).not.toMatch(/--posted|--proposed|oz-proposed/);
    }
  });
});

describe("stock going out", () => {
  const delivery: DeliveryRowDto = { ...toSend, orderId: "so-uuid", orderNumber: "5" };
  const noStock: DeliveryRowDto = { ...delivery, lineNo: 2, productId: "gone", product: "Cable", places: [] };
  const shop = { locationId: "l2", location: "Shop", available: "3" };
  const deliveryForm = (line: DeliveryRowDto) => html(<DeliveryForm line={line} scale={2} onSaved={props.onSaved} onClose={() => undefined} />);

  it("lists what to send without ids, and offers only what is in stock to those who may move it", () => {
    const shown = html(inventoryLists(only("inventory:write"), [delivery, noStock]));
    expect(shown).toMatch(/SO 5.*Acme.*S-1 Sensor.*>8<.*>6<.*>5</s);
    expect(shown.match(/aria-label="Deliver [^"]+"/g)).toEqual(['aria-label="Deliver Sensor, SO 5"']);
    expect(shown).not.toContain("so-uuid");
    const reader = html(inventoryLists(only(), [delivery, noStock]));
    expect(reader).toContain("SO 5");
    expect(reader).not.toMatch(/Deliver Sensor|Write off stock/);
  });

  it("starts a delivery with what is left, and asks for the place only when there is a choice", () => {
    const one = deliveryForm(delivery);
    expect(one).toContain('value="6"');
    expect(one).toContain("5 available at Main.");
    expect(one).not.toContain("<select");
    expect(deliveryForm({ ...delivery, places: [mainPlace, shop] })).toMatch(/<select.*Main.*Shop/s);
    expect(inStock([mainPlace])).toBe("5");
    expect(inStock([mainPlace, shop])).toBe("5 at Main and 3 at Shop");
    expect(inStock([])).toBe("None");
  });

  it("writes off only what is there", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{"rows":[]}', { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await searchProducts("se", { inStock: true });
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/v1/lists/products?limit=20&search=se&isActive=true&inStock=true");
    vi.unstubAllGlobals();
    expect(withStock([mainPlace, { ...shop, available: "0" }])).toEqual([mainPlace]);
    const form = html(<WriteOffForm scale={2} onSaved={props.onSaved} onClose={() => undefined} />);
    expect(form).toContain('role="combobox"');
    expect(form).not.toMatch(/<select|None in stock/);
  });

  it("offers Write off stock without waiting for the list, to those who may", () => {
    expect(html(<Inventory {...props} can={only("inventory:write")} />)).toContain("Write off stock");
    expect(html(<Inventory {...props} can={only("inventory:read")} />)).not.toContain("Write off stock");
  });

  it("shows on the order what was delivered, and no cancel once something was", () => {
    const line = { description: "Sensor", quantity: "8", unitPrice: money, discountBps: 0, taxRateBps: 0 };
    const order = (deliveredQty: string) => saleRecord({ id: "so-uuid", number: "5", status: "confirmed", lines: [{ ...line, productId: "p", deliveredQty }, { ...line, description: "Advice" }], deliveries: [delivery] });
    const page = (deliveredQty: string, ...permissions: string[]) => html(salePage(order(deliveredQty), only(...permissions)));
    expect(page("2", "crm:write")).toMatch(/>Delivered<.*>2<.*No delivery/s);
    expect(page("2", "crm:write")).not.toMatch(/Cancel order|Deliver Sensor/);
    expect(page("0", "crm:write", "inventory:write")).toMatch(/Cancel order.*Deliver Sensor, SO 5/s);
    // No lines to deliver are sent to someone who may not read stock, and none without a place can be delivered.
    const { deliveries: _deliveries, ...unread } = order("0");
    expect(html(salePage(unread, all))).not.toContain("Deliver Sensor");
    expect(html(salePage({ ...order("0"), deliveries: [{ ...delivery, places: [] }] }, all))).not.toContain("Deliver Sensor");
  });

  it("lets a sales line name a product or none", () => {
    const form = (can: (permission: string) => boolean) => html(<SalesOrderForm workspace={workspaceOf(books)} can={can} onSaved={props.onSaved} onClose={() => undefined} />);
    const field = /<input[^>]*aria-label="Product, line 1"[^>]*>/.exec(form(all))?.[0];
    expect(field).toContain('role="combobox"');
    expect(field).not.toContain("required");
    expect(form(only("crm:write"))).not.toContain("Product, line 1");
  });
});

/** The fixed roles, as `packages/kernel/src/db/permissions.ts` lists them. */
const ROLES: Readonly<Record<string, readonly string[]>> = {
  owner: ["crm:read", "crm:write", "crm:invoice", "accounting:read", "accounting:write", "accounting:close_period", "purchase:read", "purchase:write", "purchase:receive", "inventory:read", "inventory:write", "members:manage", "company:configure"],
  accountant: ["accounting:read", "accounting:write", "accounting:close_period", "purchase:read", "purchase:write", "purchase:receive", "crm:read", "crm:invoice", "inventory:read"],
  sales: ["crm:read", "crm:write", "crm:invoice", "inventory:read"],
  warehouse: ["inventory:read", "inventory:write", "purchase:read", "purchase:receive"],
  viewer: ["crm:read", "accounting:read", "purchase:read", "inventory:read"],
};

describe("buttons (specs/zenui-v2-1.spec.md, section 3)", () => {
  const periods = [
    { id: "a", startDate: "2027-01-01", endDate: "2027-01-31", status: "open" },
    { id: "b", startDate: "2027-02-01", endDate: "2027-02-28", status: "open" },
  ];
  const full = { ...books, fiscalPeriods: periods, invoices: [{ ...bill, status: "partially_paid", settlements: [settlement] }] };
  const goods = saleRecord({ status: "confirmed", lines: [{ ...sale.lines[0]!, productId: "p", deliveredQty: "2" }], deliveries: [toSend] });
  const priced = purchaseRecord({ status: "partially_received", lines: limited.purchaseOrders[0]!.lines.map((line) => ({ ...line, receivedQty: "2", unitPrice: money })) });
  /** Every screen and form page, as a role sees it. */
  const pages = (can: (permission: string) => boolean): Readonly<Record<string, string>> => ({
    Today: html(<TodayPage {...props} workspace={workspaceOf(full)} can={can} brief={ready(brief)} balance={ready(balanced)} onRetryBrief={close} onRetryBalance={close} />),
    Accounting: html(<Accounting {...props} workspace={workspaceOf(full)} can={can} />),
    "the accounting lists": html(accountingLists(can)),
    Sales: html(<Sales {...props} workspace={workspaceOf(full)} can={can} />),
    "the sales lists": html(salesLists(can)),
    Inventory: html(<Inventory {...props} workspace={workspaceOf(full)} can={can} />),
    "the inventory lists": html(inventoryLists(can)),
    Purchasing: html(<Purchasing {...props} workspace={workspaceOf(full)} can={can} />),
    "the purchasing list": html(purchasingLists(can)),
    Contacts: html(contactsView(contactList(full.parties, { hasMore: true }), can("crm:write") ? "crm" : can("purchase:write") ? "purchase" : null)),
    Reports: html(<Reports {...props} workspace={workspaceOf(full)} can={can} />),
    Settings: html(<Settings {...props} workspace={workspaceOf(full)} can={can} />),
    Setup: html(<Setup can={can} onSaved={props.onSaved} />),
    Agents: html(<Agents onError={close} onDone={close} />),
    "a new agent": html(<NewAgent name="Helper" token="ozeno_agent_x" address="https://erp.example/mcp" onCopy={close} onClose={close} />),
    Members: html(<Members onError={close} onDone={close} />),
    "a draft sales order": html(salePage(saleRecord(), can)),
    "a confirmed sales order": html(salePage(saleRecord({ status: "confirmed" }), can)),
    "a sales order with goods": html(salePage(goods, can)),
    "a delivery": html(<DeliveryForm line={toSend} scale={2} onSaved={props.onSaved} onClose={close} />),
    "a write-off": html(<WriteOffForm scale={2} onSaved={props.onSaved} onClose={close} />),
    "a stock level": html(<StockLevelForm scale={2} opened={levelRow} onSaved={props.onSaved} onClose={close} />),
    "a purchase order": html(purchasePage(priced, can)),
    "a bill": html(invoicePage({ ...billRecord, status: "partially_paid", settlements: [recordedPayment] }, can)),
    "a new sales order": html(<SalesOrderForm workspace={workspaceOf(full)} can={can} onSaved={props.onSaved} onClose={close} />),
    "a new purchase order": html(<PurchaseOrderForm workspace={workspaceOf(full)} onSaved={props.onSaved} onClose={close} />),
    "a new journal entry": html(<JournalForm workspace={workspaceOf(full)} onSaved={props.onSaved} onClose={close} />),
    "a new bill": html(<BillForm workspace={workspaceOf(full)} onSaved={props.onSaved} onClose={close} />),
    "a new deal": html(<DealForm workspace={workspaceOf(full)} onSaved={props.onSaved} onClose={close} />),
    "an opening invoice": html(<OpeningInvoiceForm data={full} onSaved={props.onSaved} onClose={close} />),
    "opening stock": html(<OpeningStockForm data={full} onSaved={props.onSaved} onClose={close} />),
    "default accounts": html(<DefaultAccountsForm data={full} onSaved={props.onSaved} onClose={close} />),
    "a journal entry": html(<EntryPage entry={entryRecord} onClose={close} />),
    "sign in": html(<Login onSignedIn={close} />),
  });
  const cases = Object.entries(ROLES).flatMap(([role, permissions]) => Object.entries(pages(only(...permissions))).map(([page, shown]) => ({ role, page, shown })));
  const buttons = (part: string) => part.match(/<button[^>]*>/g) ?? [];
  const parts = (shown: string, pattern: RegExp) => shown.match(pattern) ?? [];
  const TABLE = /<table[\s\S]*?<\/table>/g;
  const HEAD = /<div class="oz-section-head">[\s\S]*?<\/div>/g;

  it.each(cases)("I-UI-11: $page has at most one main button for the $role, outside tables and headings", ({ shown }) => {
    expect(buttons(shown).filter((button) => button.includes("oz-btn--main")).length).toBeLessThanOrEqual(1);
    for (const part of [...parts(shown, TABLE), ...parts(shown, HEAD)]) {
      expect(part).not.toContain("oz-btn--main");
    }
  });

  it.each(cases)("I-UI-12: on $page for the $role, a row action is a link and a heading has one button", ({ shown }) => {
    for (const cell of parts(shown, /<td[\s\S]*?<\/td>/g)) {
      for (const button of buttons(cell)) {
        expect(button).toMatch(/class="oz-act\b|oz-btn--danger/);
      }
    }
    for (const head of parts(shown, HEAD).filter((part) => part.includes("<h2"))) {
      expect(buttons(head).length).toBeLessThanOrEqual(1);
    }
  });

  it("the pages checked do hold row actions and heading buttons", () => {
    const owner = pages(only(...ROLES.owner!));
    expect(owner.Settings).toMatch(/<button[^>]*class="oz-act"[^>]*>Edit/);
    expect(owner["a purchase order"]).toMatch(/<td[^>]*><div class="oz-actions"><button[^>]*class="oz-act"[^>]*>Receive 3/);
    expect(owner["the inventory lists"]).toMatch(/class="oz-act"[^>]*>Deliver/);
    expect(owner["a sales order with goods"]).toMatch(/class="oz-act"[^>]*>Deliver/);
    expect(owner["a bill"]).toMatch(/class="oz-act oz-act--stop"[^>]*>Reverse/);
    expect(owner.Sales).toMatch(/<div class="oz-section-head"><h2[^>]*>Deals<\/h2><button[^>]*class="oz-btn oz-btn--plain"/);
  });

  // Static pages leave out what loads later and what a click opens, so the source is checked as well.
  it("I-UI-11: in the source, an ink button always sends a form, except Approve", () => {
    const folders = ["../src/", "../src/screens/", "../src/ui/"];
    const sources = folders.flatMap((folder) => readdirSync(new URL(folder, import.meta.url)).filter((name) => name.endsWith(".tsx")).map((name) => [name, readFileSync(new URL(folder + name, import.meta.url), "utf8")] as const));
    const ink = sources.flatMap(([name, source]) => [...source.matchAll(/<Button\b[^>]*?kind=(?:"main"|\{[^}]*"main"[^}]*\})[^>]*?>/g)].map((match) => ({ name, tag: match[0] })));
    expect(ink.length).toBeGreaterThan(5);
    const opens = ink.filter(({ tag }) => !tag.includes('type="submit"'));
    expect(opens.map(({ name }) => name)).toEqual(["Approvals.tsx"]);
  });

  it("asks the date of one order line at a time, and says which line", () => {
    const two = { ...priced, lines: [priced.lines[0]!, { ...priced.lines[0]!, lineId: "line-2" }] };
    const shown = html(purchasePage(two));
    expect(shown.match(/aria-label="Receive 3: Line \d, Sensor, PO 7"/g)).toEqual(['aria-label="Receive 3: Line 1, Sensor, PO 7"', 'aria-label="Receive 3: Line 2, Sensor, PO 7"']);
  });

  it("only a destructive row action that first asks is a red link", () => {
    expect(html(<Settings {...props} workspace={workspaceOf(full)} can={all} />)).toMatch(/<button[^>]*class="oz-act oz-act--stop"[^>]*>Close<\/button>/);
    expect(html(<Members onError={close} onDone={close} />)).not.toContain("oz-act--stop");
  });
});

describe("stock levels (I-REORD-11)", () => {
  const level = { productId: "secret-id", unit: "unit", minQty: "5", maxQty: "20", onHandQty: "2", onOrderQty: "0", toDeliverQty: "0", expectedQty: "2" };
  // As the server sends them: low, then late, then the rest. The browser sorts nothing.
  const rows = [
    { ...level, productId: "id-c", sku: "C-1", name: "Short", state: "low" as const, orderQty: "18" },
    { ...level, productId: "id-b", sku: "B-1", name: "Overdue", state: "waiting" as const, lateSince: "2026-04-01" },
    { ...level, productId: "id-a", sku: "A-1", name: "Enough", state: "enough" as const },
  ];
  const section = (...permissions: string[]) => html(<StockLevels levels={ready({ rows, tooLong: false })} search="" onSearch={nothing} onRetry={nothing} can={only(...permissions)} busy={false} run={() => undefined} onSet={() => undefined} />);

  it("keeps the server's order, marks low and late with a mark and a word, and shows no id", () => {
    const shown = section("inventory:write");
    expect(shown.indexOf("Short")).toBeLessThan(shown.indexOf("Overdue"));
    expect(shown.indexOf("Overdue")).toBeLessThan(shown.indexOf("Enough"));
    expect(shown.match(/oz-state--attention/g)).toHaveLength(2);
    expect(shown).toMatch(/<svg.*>Low</s);
    expect(shown).toContain("Late since");
    expect(shown.replaceAll(/<[^>]*>/g, " ")).not.toMatch(/id-[abc]/);
    expect(shown).toContain("Set stock level");
  });

  it("offers no change without inventory:write", () => {
    expect(section("inventory:read")).not.toMatch(/Set stock level|Remove|Edit/);
  });

  it("reads zero as a level and nothing else odd", () => {
    expect([typedLevel("0"), typedLevel("1,200.5"), typedLevel("-1"), typedLevel("")]).toEqual(["0", "1200.5", null, null]);
  });
});

describe("low stock in the brief", () => {
  const first = [{ code: "C-1", name: "Gear", state: "low" as const }, { code: "A-1", name: "Bolt", state: "late" as const }, { code: "B-1", name: "Nut", state: "late" as const }];
  const said = (low: number, late: number) =>
    html(<Findings brief={{ ...brief, findings: [{ check: "stock_low", state: "attention", low, late, first: first.slice(0, low + late) }], notChecked: [] }} pageName={() => "Inventory"} onOpen={() => undefined} />).replaceAll(/<[^>]*>/g, " ");

  it("counts low and late, names the first three and links to Inventory", () => {
    expect(said(1, 0)).toContain("1 product is low");
    expect(said(0, 2)).toContain("2 products are waiting for a late order");
    expect(said(4, 1)).toContain("4 products are low and 1 is waiting for a late order");
    expect(said(4, 1)).toContain("Low: C-1 Gear. Late: A-1 Bolt, B-1 Nut. 2 more not named.");
    expect(said(1, 0)).toContain("Open Inventory");
  });
});

describe("Where it stands, and opening a record from another page (specs/record-page.spec.md section 3)", () => {
  const title = (shown: string) => /<h1[^>]*>(.*?)<\/h1>/.exec(shown)?.[1];
  const STRIP = '<h2 id="oz-strip-title" class="oz-section">Where it stands</h2>';

  it("is on the page of a sales order, a purchase order and an invoice, between the title and the facts", () => {
    const pages = [
      html(salePage(saleRecord())),
      html(purchasePage(purchaseRecord())),
      html(invoicePage(billRecord)),
    ];
    for (const shown of pages) {
      expect(shown.match(/Where it stands/g)).toHaveLength(1);
      expect(shown.indexOf("</h1>")).toBeLessThan(shown.indexOf(STRIP));
      expect(shown.indexOf(STRIP)).toBeLessThan(shown.indexOf('<dl class="oz-facts'));
    }
    // The Trail is part of the same three pages, after the record's own facts and lines.
    for (const shown of pages) {
      expect(shown.match(/<h2 id="oz-trail-title" class="oz-section">Trail<\/h2>/g)).toHaveLength(1);
      expect(shown).toMatch(/<div class="oz-record"><div class="oz-record-main"><dl class="oz-facts.*<\/div><section class="oz-trail"/s);
    }
    // A journal entry has no chain and no trail.
    const entry = html(<EntryPage entry={entryRecord} onClose={close} />);
    expect(entry).not.toContain("Where it stands");
    expect(entry).not.toContain("oz-trail");
  });

  it("starts a screen on the record it was opened for, and on its list for any other", () => {
    const sales = (target?: { kind: "sales_order" | "invoice"; id: string }) => html(<Sales {...props} can={all} {...(target === undefined ? {} : { target })} />);
    // The page reads the record itself: until it arrives, neither the list nor a claim about the record is shown.
    const opened = sales({ kind: "sales_order", id: sale.id });
    expect(opened).toContain("Back to sales");
    expect(opened).toContain("Loading…");
    expect(opened).not.toMatch(/<h1|<table|no longer available/);
    expect(title(sales())).toBe("Sales");
    expect(title(sales({ kind: "invoice", id: sale.id }))).toBe("Sales");

    const buying = html(<Purchasing {...props} can={all} target={{ kind: "purchase_order", id: "po-1" }} />);
    expect(buying).toMatch(/Back to purchasing.*Loading…/s);
    expect(buying).not.toMatch(/<h1|<table|no longer available/);
    expect(title(html(<Purchasing {...props} can={all} />))).toBe("Purchasing");

    // Accounting reads the record itself: until it arrives, neither the list nor a claim about the record is shown.
    const accounting = (kind: "invoice" | "journal_entry" | "sales_order", id: string) => html(<Accounting {...props} can={all} target={{ kind, id }} />);
    for (const shown of [accounting("invoice", bill.id), accounting("journal_entry", "e-pay")]) {
      expect(shown).toContain("Back to accounting");
      expect(shown).toContain("Loading…");
      expect(shown).not.toMatch(/<h1|<table|no longer available/);
    }
    expect(title(accounting("sales_order", bill.id))).toBe("Accounting");

    const record = <T,>(value: T, draw: (value: T) => ReactElement) => title(html(<RecordView page="Accounting" state={ready(value)} onRetry={close} onClose={close}>{draw}</RecordView>));
    expect(record(saleRecord(), salePage)).toBe("SO 12, Apex Supply");
    expect(record(purchaseRecord(), purchasePage)).toBe("PO 7, Apex Supply");
    expect(record(billRecord, invoicePage)).toBe("Bill 4, Apex Supply");
    expect(record(entryRecord, (entry) => <EntryPage entry={entry} onClose={close} />)).toBe("Entry 1, Bill 4");
  });
});
