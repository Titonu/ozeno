import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ApiError,
  type CostLayerDto,
  type DealsQuery,
  type DealsTotalDto,
  type DeliveryRowDto,
  type ListedDealDto,
  type ListedPurchaseOrderDto,
  type ListedSalesOrderDto,
  type ProductDto,
  type PurchaseOrdersTotalDto,
  type StockLevelDto,
  type StockRowDto,
  type WorkspaceDto,
} from "../src/api";
import { createLoader, emptyList, readEveryPage, type ListState, type Loaded, type Page, type PageRequest } from "../src/loading";
import { WORKSPACES } from "../src/Menu";
import { Inventory, ProductsView, StockValueView, StockView, ToDeliverView } from "../src/screens/Inventory";
import { RecordView } from "../src/screens/LoadedRecord";
import { interimWords, PurchaseOrdersView, Purchasing } from "../src/screens/Purchasing";
import { DealsView, MoveDeal, ordersQuery, Sales, SalesOrdersView } from "../src/screens/Sales";
import { DealForm } from "../src/screens/SalesForms";
import { currentLevel, levelRefusal, StockLevelForm, StockLevels } from "../src/screens/StockLevels";
import { needsDashboard, openingRecord } from "../src/shell";
import { LinesInput } from "../src/ui/LinesInput";

const none = () => undefined;
const saved = async () => undefined;
const all = () => true;
const html = (element: ReactElement) => renderToStaticMarkup(element);
const words = (shown: string) => shown.replaceAll(/<[^>]*>/g, " ").replaceAll(/\s+/g, " ");

const money = { minorUnits: "123456", currency: "USD", scale: 2 };
const workspace: WorkspaceDto = {
  tenantId: "t",
  companyId: "c",
  role: "owner",
  currency: "USD",
  scale: 2,
  needsSetup: false,
  pipelineStages: [
    { id: "id-open", name: "Proposal", sequence: 1, category: "open", defaultProbabilityBps: 5000 },
    { id: "id-won", name: "Won", sequence: 2, category: "won", defaultProbabilityBps: 10000 },
  ],
  tooLong: [],
};
const pageProps = { workspace, version: 0, can: all, busy: false, run: none, onSaved: saved, openRecord: none, mayOpenRecord: all };

const listOf = <Row, Query, Total = never>(query: object, rows: readonly Row[], more: Partial<ListState<Row, Query, Total>> = {}): ListState<Row, Query, Total> => ({
  ...emptyList<Row, Query, Total>(query as Query, false),
  rows,
  loaded: true,
  ...more,
});
const error = new ApiError("The server did not answer", 500);

const deal: ListedDealDto = { id: "id-deal", partyId: "id-party", title: "Factory sensors", stageId: "id-open", expectedRevenue: money, probabilityBps: 5000, probabilitySource: "manual", contact: "Acme", stage: "Proposal" };
const sale: ListedSalesOrderDto = { id: "id-sale", number: "12", partyId: "id-party", orderDate: "2026-07-10", status: "invoiced", total: money, invoiceId: "id-inv", customer: "Acme" };
const purchase: ListedPurchaseOrderDto = { id: "id-po", number: "7", vendorPartyId: "id-party", orderDate: "2026-07-10", status: "confirmed", supplier: "Apex", firstItem: "Titanium Bolt", moreItems: 2, total: money };
const delivery: DeliveryRowDto = { orderId: "id-sale", orderNumber: "12", lineNo: 1, orderDate: "2026-07-10", customer: "Acme", productId: "id-p", sku: "S-1", product: "Sensor", uom: "unit", ordered: "8", delivered: "2", remaining: "6", places: [{ locationId: "id-l", location: "Main", available: "12" }] };
const product: ProductDto = { id: "id-p", sku: "S-1", name: "Sensor", uom: "unit", costingMethod: "avco", isActive: true };
const stock: StockRowDto = { productId: "id-p", sku: "S-1", product: "Sensor", uom: "unit", locationId: "id-l", location: "Main", onHand: "5", reserved: "1", available: "4" };
const level: StockLevelDto = { productId: "id-p", sku: "S-1", name: "Sensor", unit: "box", minQty: "5", maxQty: "20", multipleQty: "12", onHandQty: "2", onOrderQty: "0", toDeliverQty: "0", expectedQty: "2", state: "low", orderQty: "24" };
const layer: CostLayerDto = { id: "id-layer", productId: "id-p", moveId: "id-move", remainingQty: "5", unitCost: money, receivedDate: "2026-01-01", sku: "S-1", product: "Sensor" };

type Any = ListState<never, object, never>;
const deals = (state: ListState<ListedDealDto, DealsQuery, DealsTotalDto>) => <DealsView state={state} search="" workspace={workspace} mayMove mayAdd onSearch={none} onNew={none} onMove={none} onMore={none} onRetry={none} />;
const sales = (state: ListState<ListedSalesOrderDto, object>, showsInvoices = true) => <SalesOrdersView state={state} search="" status="" currency="USD" showsInvoices={showsInvoices} mayAdd onSearch={none} onStatus={none} onNew={none} onOpen={none} onMore={none} onRetry={none} />;
const purchases = (state: ListState<ListedPurchaseOrderDto, object, PurchaseOrdersTotalDto>) => (
  <PurchaseOrdersView state={state} search="" status="" workspace={workspace} mayAdd onSearch={none} onStatus={none} onNew={none} onOpen={none} onMore={none} onRetry={none} />
);
const search = { search: "", onSearch: none, onMore: none, onRetry: none };

const sections: readonly { readonly name: string; readonly draw: (state: Any) => ReactElement; readonly row: object; readonly empty: string; readonly narrowed: string }[] = [
  { name: "deals", draw: deals, row: deal, empty: "No deals yet.", narrowed: "No deals match." },
  { name: "sales orders", draw: (state) => sales(state), row: sale, empty: "No sales orders yet.", narrowed: "No sales orders match." },
  { name: "purchase orders", draw: purchases, row: purchase, empty: "No purchase orders yet.", narrowed: "No purchase orders match." },
  { name: "to deliver", draw: (state) => <ToDeliverView {...search} state={state} mayDeliver onDeliver={none} />, row: delivery, empty: "Nothing to deliver. Confirmed sales orders with products appear here.", narrowed: "Nothing to deliver matches." },
  { name: "products", draw: (state) => <ProductsView {...search} state={state} mayWrite onNew={none} onEdit={none} />, row: product, empty: "No products yet. Add what you keep in stock.", narrowed: "No products match." },
  { name: "stock by location", draw: (state) => <StockView {...search} state={state} mayWrite onWriteOff={none} />, row: stock, empty: "Nothing to count yet.", narrowed: "No stock matches." },
  { name: "stock value", draw: (state) => <StockValueView {...search} state={state} currency="USD" />, row: layer, empty: "No stock has been received yet.", narrowed: "No receipts match." },
];

describe("the long lists of Sales, Purchasing and Inventory", () => {
  it.each(sections)("$name: loading, empty, rows and Show more", ({ draw, row, empty, narrowed }) => {
    const rows = [row as never];
    const loading = html(draw(emptyList<never, object>({}, true)));
    expect(loading).toContain("Loading…");
    expect(loading).not.toMatch(/<table|Show more|Try again/);
    expect(html(draw(listOf({}, [])))).toContain(empty);
    expect(html(draw(listOf({ search: "q" }, [])))).toContain(narrowed);
    const shown = html(draw(listOf({}, rows)));
    expect(shown).toContain("<table");
    expect(shown).toContain('type="search"');
    expect(shown).not.toMatch(/Show more|Loading…|Try again/);
    expect(words(shown)).not.toMatch(/id-/);
    expect(html(draw(listOf({}, rows, { hasMore: true })))).toContain("Show more");
    expect(html(draw(listOf({}, rows, { hasMore: true, loadingMore: true })))).toMatch(/disabled=""[^>]*>Loading…/);
  });

  it.each(sections)("I-LOAD-12: $name offers Try again after a failure", ({ draw, row }) => {
    const first = html(draw(listOf({}, [], { loaded: false, failed: { during: "load", error } })));
    expect(first).toMatch(/could not be loaded.*The server did not answer.*Try again/s);
    expect(first).not.toMatch(/<table|Loading|Show more/);
    const more = html(draw(listOf({}, [row as never], { hasMore: true, failed: { during: "more", error } })));
    expect(more).toMatch(/<table.*could not be loaded.*Try again/s);
    expect(more).not.toContain("Show more");
  });

  it("each page asks for its sections at once", () => {
    expect(html(<Sales {...pageProps} />).match(/Loading…/g)).toHaveLength(2);
    expect(html(<Purchasing {...pageProps} />).match(/Loading…/g)).toHaveLength(1);
    expect(html(<Inventory {...pageProps} />).match(/Loading…/g)).toHaveLength(5);
  });

  it("offers no new deal or order before setup", () => {
    const before = { ...workspace, needsSetup: true };
    expect(html(<Sales {...pageProps} workspace={before} />)).not.toMatch(/New deal|New order/);
    expect(html(<Purchasing {...pageProps} workspace={before} />)).not.toContain("New order");
  });
});

describe("the deals", () => {
  const total = (openCount: number): DealsTotalDto => ({ totalWeighted: money, openCount });

  it("say what is expected from all open deals, as the server added it up", () => {
    expect(words(html(deals(listOf({}, [deal], { total: total(3) }))))).toContain("USD 1,234.56 expected from 3 open deals, weighted by chance");
    expect(words(html(deals(listOf({}, [], { total: total(1) }))))).toContain("expected from 1 open deal, weighted by chance");
    expect(html(deals(listOf({}, [])))).not.toContain("expected from");
  });

  it("offer to move only a deal that is not won, and name its stage from the row", () => {
    const shown = html(deals(listOf({}, [deal, { ...deal, id: "id-2", title: "Done", stageId: "id-won", stage: "Won" }])));
    expect(shown.match(/aria-label="Move [^"]+"/g)).toEqual(['aria-label="Move Factory sensors"']);
    expect(words(shown)).toMatch(/Factory sensors Acme Proposal .*Done Acme Won/);
  });

  it("say that stages cannot be listed, in place of an empty choice", () => {
    const tooLong: WorkspaceDto = { ...workspace, tooLong: ["pipelineStages"] };
    for (const form of [<DealForm workspace={tooLong} onSaved={saved} onClose={none} />, <MoveDeal deal={deal} workspace={tooLong} onSaved={saved} onClose={none} />]) {
      const shown = html(form);
      expect(shown).toContain("There are more than 2,000 deal stages");
      expect(shown).not.toMatch(/<select|<form|type="submit"/);
    }
    expect(html(<MoveDeal deal={deal} workspace={workspace} onSaved={saved} onClose={none} />)).toContain("It is in Proposal now.");
  });
});

describe("the sales orders", () => {
  it("show the invoice number only to those who read accounting", () => {
    const cell = (order: ListedSalesOrderDto) => html(sales(listOf({}, [order])));
    expect(cell({ ...sale, invoiceNumber: "44" })).toContain(">44</td>");
    expect(cell(sale)).toContain(">Not assigned</td>");
    const { invoiceId: _invoiceId, ...uninvoiced } = sale;
    expect(cell(uninvoiced)).toContain(">None</td>");
    expect(html(sales(listOf({}, [{ ...sale, invoiceNumber: "44" }]), false))).not.toMatch(/>Invoice<|>44</);
  });

  it("offer each status in its word, and send only what is set", () => {
    expect([...html(sales(listOf({}, []))).matchAll(/<option value="([^"]*)"[^>]*>([^<]*)</g)].map(([, value]) => value)).toEqual(["", "draft", "sent", "confirmed", "invoiced", "cancelled"]);
    expect(ordersQuery("  ", "")).toEqual({});
    expect(ordersQuery(" 12 ", "sent")).toEqual({ search: "12", status: "sent" });
  });
});

describe("the purchase orders", () => {
  it("word what was received and billed from the balance the server sent", () => {
    expect(interimWords("0", "USD", 2)).toBe("Every receipt has its bill");
    expect(interimWords("-500", "USD", 2)).toBe("Received but not billed: USD 5.00");
    expect(interimWords("500", "USD", 2)).toBe("Billed but not received: USD 5.00");
    for (const [interimNet, sentence] of [
      ["0", "Every receipt has its bill"],
      ["-500", "Received but not billed: USD 5.00"],
      ["500", "Billed but not received: USD 5.00"],
    ] as const) {
      expect(html(purchases(listOf({}, [purchase], { total: { interimNet } })))).toContain(sentence);
    }
    expect(html(purchases(listOf({}, [purchase])))).not.toMatch(/receipt has|not billed|not received/);
  });

  it("name the items, and show totals only when rows carry them", () => {
    expect(html(purchases(listOf({}, [purchase])))).toContain(">Titanium Bolt and 2 more</td>");
    expect(html(purchases(listOf({}, [{ ...purchase, moreItems: 0 }])))).toContain(">Titanium Bolt</td>");
    expect(html(purchases(listOf({}, [purchase])))).toContain(">Total, USD</th>");
    const { total: _total, ...unpriced } = purchase;
    expect(html(purchases(listOf({}, [unpriced])))).not.toContain("Total");
  });
});

describe("the stock sections", () => {
  it("say where a line is in stock, and offer Deliver only then", () => {
    const row = (places: DeliveryRowDto["places"]) => html(<ToDeliverView {...search} state={listOf({}, [{ ...delivery, places }])} mayDeliver onDeliver={none} />);
    expect(row(delivery.places)).toContain(">12</td>");
    expect(row([...delivery.places, { locationId: "id-s", location: "Shop", available: "3" }])).toContain(">12 at Main and 3 at Shop</td>");
    expect(row([])).toContain(">None</td>");
    expect(row([])).not.toContain("Deliver Sensor");
  });

  const levels = (loaded: Parameters<typeof StockLevels>[0]["levels"], typed = "") => html(<StockLevels levels={loaded} search={typed} onSearch={none} onRetry={none} can={all} busy={false} run={none} onSet={none} />);

  it("load, fail, and say when there are none or too many stock levels", () => {
    expect(levels({ status: "loading" })).toContain("Loading…");
    const failed = levels({ status: "failed", error });
    expect(failed).toMatch(/The stock levels could not be loaded.*Try again/s);
    expect(failed).not.toContain("<table");
    const ready = (rows: readonly StockLevelDto[], tooLong = false): Parameters<typeof StockLevels>[0]["levels"] => ({ status: "ready", reloading: false, value: { rows, tooLong } });
    expect(levels(ready([]))).toContain("No stock levels yet.");
    expect(levels(ready([]), "q")).toContain("No stock levels match.");
    expect(levels(ready([level]))).not.toMatch(/2,000|Show more/);
    expect(levels(ready([level], true))).toContain("There are more than 2,000 stock levels, so not all of them are shown.");
  });

  it("open the form of a level with what it holds", () => {
    const form = html(<StockLevelForm scale={2} opened={level} onSaved={saved} onClose={none} />);
    expect(form).toContain('value="S-1 Sensor"');
    expect(form).toContain("Minimum, box");
    for (const value of ["5", "20", "12"]) {
      expect(form).toContain(`value="${value}"`);
    }
    expect(html(<StockLevelForm scale={2} opened={undefined} onSaved={saved} onClose={none} />)).not.toMatch(/value="(5|20|12)"/);
  });
});

describe("a stock level is replaced only when the stored one is known", () => {
  const read = (rows: readonly StockLevelDto[]): Loaded<{ readonly rows: readonly StockLevelDto[]; readonly tooLong: boolean }> => ({ status: "ready", reloading: false, value: { rows, tooLong: false } });

  it("refuses while the chosen product's level is loading or could not be loaded", () => {
    for (const state of [{ status: "loading" }, { status: "failed", error }] as const) {
      for (const opened of [undefined, { ...level, productId: "id-other" }]) {
        const current = currentLevel("id-p", opened, state);
        expect(current).toEqual({ known: false });
        expect(levelRefusal(current)).toContain("has not been read yet");
      }
    }
  });

  it("allows it once the read answers, with or without a level, and at once for the row that was opened", () => {
    expect(currentLevel("id-p", undefined, read([level]))).toEqual({ known: true, level });
    expect(currentLevel("id-p", undefined, read([]))).toEqual({ known: true, level: undefined });
    expect(currentLevel("id-p", level, { status: "loading" })).toEqual({ known: true, level });
    // What the read says wins over the row, which may be older.
    expect(currentLevel("id-p", level, read([{ ...level, multipleQty: "6" }]))).toEqual({ known: true, level: { ...level, multipleQty: "6" } });
    expect(levelRefusal(currentLevel("id-p", undefined, read([])))).toBeUndefined();
  });
});

describe("a choice read from every page", () => {
  const pages: Readonly<Record<string, Page<string>>> = { first: { rows: ["a", "b"], nextCursor: "2" }, "2": { rows: ["c"], nextCursor: "3" }, "3": { rows: ["d"] } };

  it("joins the pages in order", async () => {
    const asked: PageRequest[] = [];
    const rows = await readEveryPage(async (page) => {
      asked.push(page);
      return pages[page.cursor ?? "first"]!;
    });
    expect(rows).toEqual(["a", "b", "c", "d"]);
    expect(asked).toEqual([{ limit: 100 }, { limit: 100, cursor: "2" }, { limit: 100, cursor: "3" }]);
  });

  it("fails as a whole when one page fails", async () => {
    await expect(readEveryPage(async (page) => (page.cursor === undefined ? pages["first"]! : Promise.reject(error)))).rejects.toBe(error);
  });

  it("drops the answer for an earlier customer or product", async () => {
    const answers: ((page: Page<string>) => void)[] = [];
    const seen: Loaded<readonly string[]>[] = [];
    const reader = () => createLoader(() => readEveryPage(() => new Promise<Page<string>>((answer) => answers.push(answer))), (state) => seen.push(state));
    const settled = () => new Promise((resolve) => setTimeout(resolve));
    // As when the choice changes: the loader of the earlier one is disposed, and a new one reads.
    const earlier = reader();
    earlier.load();
    earlier.dispose();
    const later = reader();
    later.load();
    answers[1]!({ rows: ["later"] });
    await settled();
    answers[0]!({ rows: ["earlier"] });
    await settled();
    expect(seen.at(-1)).toEqual({ status: "ready", value: ["later"], reloading: false });
    expect(JSON.stringify(seen)).not.toContain("earlier");
  });
});

describe("a product cell in the lines of a document", () => {
  it("shows the name that was chosen, and never the id", () => {
    const shown = html(
      <LinesInput
        label="Lines"
        lines={[{ key: "k", productId: "id-p", productIdLabel: "S-1 Sensor" }]}
        onChange={none}
        newLine={() => ({})}
        error={(field) => (field === "lines.0.productId" ? { error: "Choose a product" } : {})}
        columns={[{ key: "productId", head: "Product", search: async () => [] }]}
        totals={[]}
      />,
    );
    const field = /<input[^>]*role="combobox"[^>]*>/.exec(shown)![0];
    expect(field).toContain('aria-label="Product, line 1"');
    expect(field).toContain('aria-invalid="true"');
    expect(field).toMatch(/aria-describedby="[^"]+productId"/);
    expect(field).toContain("required");
    expect(field).toContain('value="S-1 Sensor"');
    expect(shown).not.toContain('value="id-p"');
  });
});

describe("one order on its way", () => {
  it.each(["Sales", "Purchasing"])("%s: loads, says when it is gone, and offers Try again otherwise", (page) => {
    const view = (state: Loaded<string>) => html(<RecordView page={page} state={state} onRetry={none} onClose={none}>{(value) => <p>{value}</p>}</RecordView>);
    const back = `Back to ${page.toLowerCase()}`;
    expect(view({ status: "loading" })).toContain("Loading…");
    expect(view({ status: "loading" })).toContain(back);
    const gone = view({ status: "failed", error: new ApiError("Not found", 404) });
    expect(gone).toContain(back);
    expect(gone).toContain("This record is no longer available.");
    expect(gone).not.toMatch(/Try again|Not found/);
    expect(view({ status: "failed", error })).toMatch(/This record could not be loaded.*Try again/s);
  });
});

it("I-LOAD-11: only Approvals asks for the dashboard, and opening an order does not", () => {
  expect(WORKSPACES.filter(({ id }) => needsDashboard(id)).map(({ id }) => id)).toEqual(["approvals"]);
  expect([openingRecord("sales_order", "today"), openingRecord("purchase_order", "today")].map(({ page, readsDashboard }) => [page, readsDashboard])).toEqual([
    ["sales", false],
    ["purchasing", false],
  ]);
});
