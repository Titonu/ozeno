import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Role } from "@ozeno/kernel/db";
import { ROLE_PERMISSIONS } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { readStockLevelList } from "../../src/trade-pages.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";
import { wholeCompany } from "./whole-company.js";

/** specs/page-loading.spec.md, PR D: products, stock, deliveries, deals and orders, over HTTP. */

const PASSWORD = "correct horse battery";
const TENANT = "tenant-trade";
const HQ = "trade-hq";
const OTHER = "trade-other";
/** The reader's date must be near the server's own. */
const TODAY = new Date().toISOString().slice(0, 10);
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];
const may = (role: Role, permission: string) => ROLE_PERMISSIONS[role].has(permission as never);
const readers = (permission: string) => ROLES.filter((role) => may(role, permission));
/** A cost and a purchase price that occur nowhere else. */
const SECRETS = /777777|7777\.77|666666|6666\.66/;
const withoutIds = (value: unknown) => JSON.stringify(value).replaceAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "an id");

type Json = Readonly<Record<string, unknown>>;
interface Money {
  readonly minorUnits: string;
}
interface Place {
  readonly productId: string;
  readonly sku: string;
  readonly name: string;
  readonly locationId: string;
  readonly locationCode: string;
  readonly locationName: string;
  readonly onHand: string;
  readonly reserved: string;
  readonly available: string;
}
interface Delivery extends Json {
  readonly orderId: string;
  readonly lineNo: number;
  readonly productId: string;
}
interface SalesOrder extends Json {
  readonly id: string;
  readonly number: string;
  readonly partyId: string;
  readonly opportunityId?: string;
  readonly orderDate: string;
  readonly status: string;
  readonly total: Money;
  readonly invoiceId?: string;
}
interface PurchaseOrder extends Json {
  readonly id: string;
  readonly number: string;
  readonly vendorPartyId: string;
  readonly orderDate: string;
  readonly status: string;
  readonly total?: Money;
  readonly lines: readonly (Json & { readonly lineId: string; readonly description: string })[];
}
interface Dashboard {
  readonly parties: readonly { readonly id: string; readonly name: string }[];
  readonly pipelineStages: readonly { readonly id: string; readonly name: string; readonly category: string }[];
  readonly opportunities: readonly (Json & { readonly id: string; readonly title: string; readonly partyId: string; readonly stageId: string })[];
  readonly weightedPipeline: { readonly totalWeighted: Money; readonly openCount: number } | null;
  readonly salesOrders: readonly SalesOrder[];
  readonly invoices?: readonly { readonly id: string; readonly number?: string; readonly direction: string }[];
  readonly inventory: { readonly products: readonly (Json & { readonly id: string; readonly sku: string; readonly name: string })[]; readonly valuationLayers?: readonly (Json & { readonly productId: string; readonly receivedDate: string })[] };
  readonly inventoryAvailability: readonly Place[];
  readonly deliveries: readonly Delivery[];
  readonly stockLevels: readonly Json[];
  readonly purchaseOrders: readonly PurchaseOrder[];
  readonly trialBalance?: { readonly accounts: readonly { readonly accountId: string; readonly netDebitMinusCredit: string }[] };
  readonly stockInterimAccountId?: string;
}
interface Page<Row> {
  readonly rows: readonly Row[];
  readonly nextCursor?: string;
  readonly total?: Json;
}

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
let agentToken = "";
let agent: Client;
const other = { sale: "", purchase: "" };
let big = "";

const get = (path: string, role: string = "owner", company = HQ) => call(app, `/api/v1/${path}`, { cookie: cookies[role], tenant: TENANT, company });
/** What `role` could see when one answer held the whole company: the reference the reads are held to. */
const whole = <T = Json>(role = "owner", company = HQ, today?: string) => wholeCompany<T>(test, { tenantId: TENANT, companyId: company }, role as Role, today);
async function read<T = Json>(path: string, role?: string, company?: string): Promise<T> {
  const res = await get(path, role, company);
  const text = await res.text();
  expect([path, role, res.status, res.status === 200 ? "" : text]).toEqual([path, role, 200, ""]);
  return JSON.parse(text) as T;
}
async function act(action: string, input: unknown, company = HQ): Promise<void> {
  const res = await call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, cookie: cookies["owner"], tenant: TENANT, company });
  expect([action, res.status, await res.text()]).toEqual([action, 200, expect.any(String)]);
}
const books = (role?: string, company?: string) => whole<Dashboard>(role, company, TODAY);
/** Every page of a list, joined, at each size given. They must all agree. */
async function all<Row>(path: string, role: string, query = "", sizes: readonly number[] = [1, 2, 3, 100]): Promise<readonly Row[]> {
  let agreed: readonly Row[] | undefined;
  for (const limit of sizes) {
    const rows: Row[] = [];
    let cursor: string | undefined;
    do {
      const page: Page<Row> = await read(`${path}?limit=${limit}${query === "" ? "" : `&${query}`}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`, role);
      expect(page.rows.length).toBeLessThanOrEqual(limit);
      rows.push(...page.rows);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    if (agreed !== undefined) {
      expect([path, limit, rows]).toEqual([path, limit, agreed]);
    }
    agreed = rows;
  }
  return agreed!;
}
const by = <T>(...keys: readonly ((row: T) => string | number)[]) => (a: T, b: T) => {
  for (const key of keys) {
    const [x, y] = [key(a), key(b)];
    if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
};
/** Where a product can be taken from now, as the page worked it out from the whole company. */
const placesOf = (data: Dashboard, productId: string) =>
  data.inventoryAvailability
    .filter((row) => row.productId === productId && row.available !== "0")
    .sort(by((row) => row.locationCode))
    .map((row) => ({ locationId: row.locationId, location: row.locationName, available: row.available }));
const nameOf = (data: Dashboard, id: string) => data.parties.find((party) => party.id === id)!.name;

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, secureCookies: false, log: () => undefined }));
  for (const company of [HQ, OTHER]) {
    await provisionCompany(test, TENANT, company, company);
  }
  for (const role of ROLES) {
    const user = await createUser(test, `${role}@trade.test`, PASSWORD);
    await grant(test, user, TENANT, HQ, role);
    cookies[role] = await signIn(app, `${role}@trade.test`, PASSWORD);
  }
  await grant(test, await createUser(test, "owner@trade.test", PASSWORD), TENANT, OTHER, "owner");

  const stock = async (company: string) => {
    await act("company.setup", { firstMonth: "2026-07", warehouseCode: "MAIN", warehouseName: "Main" }, company);
    const [customer, supplier] = [randomUUID(), randomUUID()];
    await act("crm.contact.create", { id: customer, kind: "organization", name: "Apex Retail" }, company);
    await act("crm.contact.create", { id: supplier, kind: "organization", name: "Borealis Supply" }, company);
    const [bolt, nut, washer] = [randomUUID(), randomUUID(), randomUUID()];
    await act("inventory.product.create", { id: bolt, sku: "BOLT", name: "Bolt", uom: "unit", costingMethod: "fifo", barcode: "4006381333931" }, company);
    await act("inventory.product.create", { id: nut, sku: "NUT", name: "A nut", uom: "box", costingMethod: "avco" }, company);
    await act("inventory.product.create", { id: washer, sku: "WASHER", name: "Washer", uom: "unit", costingMethod: "fifo" }, company);
    await act("inventory.opening_stock.post", { productId: bolt, quantity: "40", unitCostMinor: "777777", postingDate: "2026-07-01" }, company);
    await act("inventory.opening_stock.post", { productId: nut, quantity: "5", unitCostMinor: "250", postingDate: "2026-07-02" }, company);
    await act("inventory.opening_stock.post", { productId: bolt, quantity: "2", unitCostMinor: "300", postingDate: "2026-07-03" }, company);
    // A second receipt of the same product on the same day, so only the order of receipt tells them apart.
    await act("inventory.opening_stock.post", { productId: bolt, quantity: "1", unitCostMinor: "310", postingDate: "2026-07-03" }, company);
    return { customer, supplier, bolt, nut, washer };
  };
  const hq = await stock(HQ);
  const theirs = await stock(OTHER);
  const sale = async (company: string, ids: typeof hq, lines: readonly Json[], more: Json = {}) => {
    const id = randomUUID();
    await act("crm.order.create", { id, partyId: ids.customer, orderDate: "2026-07-10", lines, ...more }, company);
    return id;
  };
  const purchase = async (company: string, ids: typeof hq, lines: readonly Json[]) => {
    const id = randomUUID();
    await act("purchase.order.create", { id, vendorPartyId: ids.supplier, orderDate: "2026-07-11", expectedDate: "2026-07-20", lines }, company);
    return id;
  };
  other.sale = await sale(OTHER, theirs, [{ productId: theirs.bolt, description: "Their bolts", quantity: "1", unitPriceMinor: "900", taxRateBps: 0 }]);
  other.purchase = await purchase(OTHER, theirs, [{ productId: theirs.bolt, quantity: "1", unitPriceMinor: "100", taxRateBps: 0 }]);

  // Deals: two open with chances that do not divide evenly, one won, one lost.
  const stages = (await read<{ pipelineStages: Dashboard["pipelineStages"] }>("workspace")).pipelineStages;
  const stage = (category: string) => stages.find((candidate) => candidate.category === category)!.id;
  const deal = async (title: string, revenue: string, chance?: number) => {
    const id = randomUUID();
    await act("crm.opportunity.create", { id, partyId: hq.customer, title, expectedRevenueMinor: revenue, ...(chance === undefined ? {} : { probabilityBps: chance }) });
    return id;
  };
  const shelving = await deal("Shelving for the shop", "100005", 3333);
  await deal("Annual supply", "33333", 1250);
  await act("crm.opportunity.advance", { opportunityId: await deal("Bolts for the bridge", "50000"), targetStageId: stage("won") });
  await act("crm.opportunity.advance", { opportunityId: await deal("Lost cause", "70000"), targetStageId: stage("lost"), lostReason: "Too dear" });
  await act("crm.contact.update", { contactId: hq.supplier, isActive: true });

  // Sales orders: a draft from a deal, one confirmed and partly delivered, one invoiced, one cancelled.
  await sale(HQ, hq, [{ description: "Advice", quantity: "2", unitPriceMinor: "5000", taxRateBps: 1000 }], { opportunityId: shelving });
  const confirmed = await sale(HQ, hq, [
    { productId: hq.bolt, description: "Bolts", quantity: "10", unitPriceMinor: "1500", taxRateBps: 0 },
    { productId: hq.nut, description: "Nuts", quantity: "2", unitPriceMinor: "800", taxRateBps: 0 },
    { productId: hq.washer, description: "Washers", quantity: "4", unitPriceMinor: "100", taxRateBps: 0 },
  ]);
  await act("crm.order.confirm", { orderId: confirmed, confirmedDate: "2026-07-12" });
  await act("crm.order.deliver_line", { id: randomUUID(), orderId: confirmed, lineNo: 1, quantity: "4", deliveryDate: "2026-07-13" });
  const invoiced = await sale(HQ, hq, [{ productId: hq.bolt, description: "More bolts", quantity: "3", unitPriceMinor: "1500", taxRateBps: 0 }]);
  await act("crm.order.confirm", { orderId: invoiced, confirmedDate: "2026-07-12" });
  await act("crm.order.invoice_and_post", { orderId: invoiced, issueDate: "2026-07-14" });
  await act("crm.order.cancel", { orderId: await sale(HQ, hq, [{ description: "Never mind", quantity: "1", unitPriceMinor: "100", taxRateBps: 0 }]) });

  // Purchase orders: one asked for, one received in part and not billed, one received and billed.
  await purchase(HQ, hq, [{ productId: hq.washer, quantity: "100", unitPriceMinor: "666666", taxRateBps: 0 }]);
  const lineOf = async (orderId: string, index: number) => (await books()).purchaseOrders.find((order) => order.id === orderId)!.lines[index]!.lineId;
  const part = await purchase(HQ, hq, [
    { productId: hq.washer, description: "Washers, zinc", quantity: "50", unitPriceMinor: "40", taxRateBps: 0 },
    { productId: hq.nut, quantity: "10", unitPriceMinor: "260", taxRateBps: 0 },
    { productId: hq.bolt, quantity: "10", unitPriceMinor: "310", taxRateBps: 0 },
  ]);
  await act("purchase.order.confirm", { orderId: part, confirmedDate: "2026-07-15" });
  await act("purchase.order.receive_line", { orderId: part, lineId: await lineOf(part, 1), quantity: "4", receiveDate: "2026-07-16" });
  const whole = await purchase(HQ, hq, [{ productId: hq.nut, quantity: "6", unitPriceMinor: "255", taxRateBps: 0 }]);
  await act("purchase.order.confirm", { orderId: whole, confirmedDate: "2026-07-15" });
  await act("purchase.order.receive_line", { orderId: whole, lineId: await lineOf(whole, 0), quantity: "6", receiveDate: "2026-07-17" });
  await act("purchase.order.bill_and_post", { orderId: whole, issueDate: "2026-07-18", lines: [{ lineId: await lineOf(whole, 0), billedQty: "6", billedUnitPriceMinor: "255" }] });

  await act("inventory.reorder_rule.set", { productId: hq.bolt, minQty: "100", targetQty: "200" });
  // Below its minimum until what is on order arrives, and that order is overdue: waiting, and late.
  await act("inventory.reorder_rule.set", { productId: hq.nut, minQty: "15", targetQty: "20" });
  const zinc = randomUUID();
  await act("inventory.product.create", { id: zinc, sku: "ZINC", name: "Zinc plate", uom: "unit", costingMethod: "fifo" });
  await act("inventory.reorder_rule.set", { productId: zinc, minQty: "5", targetQty: "10" });
  // One with enough and nothing on order, whose code comes first.
  const anvil = randomUUID();
  await act("inventory.product.create", { id: anvil, sku: "ANVIL", name: "Anvil", uom: "unit", costingMethod: "fifo" });
  await act("inventory.opening_stock.post", { productId: anvil, quantity: "9", unitCostMinor: "100", postingDate: "2026-07-04" });
  await act("inventory.reorder_rule.set", { productId: anvil, minQty: "1", targetQty: "5" });
  // An order with more lines than one page of a list holds.
  big = await sale(HQ, hq, Array.from({ length: 120 }, (_line, index) => ({ productId: anvil, description: `Anvil ${index + 1}`, quantity: "0.01", unitPriceMinor: "100", taxRateBps: 0 })));
  await act("crm.order.confirm", { orderId: big, confirmedDate: "2026-07-12" });
  await act("inventory.product.update", { productId: hq.washer, isActive: false });

  const made = await call(app, "/api/v1/agents", { method: "POST", body: { name: "Reader", permissions: AGENT_PERMISSIONS }, cookie: cookies["owner"], tenant: TENANT, company: HQ });
  agentToken = ((await made.json()) as { token: string }).token;
  agent = await mcpClient(app, agentToken);
}, 240_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

describe("products and stock", () => {
  it.each(ROLES)("gives %s the whole company's products by code, with costing and barcode and no cost (I-LOAD-01, I-LOAD-04)", async (role) => {
    const data = await books(role);
    const expected = [...data.inventory.products].sort(by((product) => product.sku)).map(({ id, sku, name, uom, costingMethod, barcode, isActive }) => ({ id, sku, name, uom, costingMethod, ...(barcode === undefined ? {} : { barcode }), isActive }));
    expect(expected.map((product) => product.sku)).toEqual(["ANVIL", "BOLT", "NUT", "WASHER", "ZINC"]);
    const rows = await all("lists/products", role);
    expect(rows).toEqual(expected);
    expect(withoutIds(rows)).not.toMatch(SECRETS);
  });

  it("keeps to what is in stock, active or searched for", async () => {
    const skus = async (query: string) => (await all<{ sku: string }>("lists/products", "owner", query)).map((product) => product.sku);
    const data = await books();
    const stocked = data.inventory.products.filter((product) => placesOf(data, product.id).length > 0).map((product) => product.sku).sort();
    expect(stocked.length).toBeGreaterThan(0);
    expect(await skus("inStock=true")).toEqual(stocked);
    expect(await skus("inStock=false")).toEqual(data.inventory.products.map((product) => product.sku).filter((sku) => !stocked.includes(sku)).sort());
    expect(await skus("isActive=false")).toEqual(["WASHER"]);
    expect(await skus("search=a%20nut")).toEqual(["NUT"]);
    for (const bad of ["inStock=maybe", "costingMethod=fifo", "limit=0", "limit=101"]) {
      expect([bad, (await get(`lists/products?${bad}`)).status]).toEqual([bad, 400]);
    }
  });

  it.each(ROLES)("gives %s the stock of each product in each place as the whole company has it", async (role) => {
    const data = await books(role);
    const expected = [...data.inventoryAvailability].sort(by((row) => row.sku, (row) => row.locationCode)).map((row) => ({ productId: row.productId, sku: row.sku, product: row.name, uom: data.inventory.products.find((product) => product.id === row.productId)!["uom"], locationId: row.locationId, location: row.locationName, onHand: row.onHand, reserved: row.reserved, available: row.available }));
    expect(expected.length).toBeGreaterThan(2);
    expect(await all("lists/stock", role)).toEqual(expected);
    const bolt = expected.find((row) => row.sku === "BOLT")!;
    expect(await all("lists/stock", role, `productId=${bolt.productId}`)).toEqual(expected.filter((row) => row.sku === "BOLT"));
  });

  it.each(ROLES)("gives %s the stock levels whole, for the reader's date", async (role) => {
    const data = await books(role);
    // The dashboard has them by code. The list puts the low ones first, then the late one, then the rest.
    const shown = (row: Json) => [row["sku"], row["state"], row["lateSince"] !== undefined];
    expect(data.stockLevels.map(shown)).toEqual([["ANVIL", "enough", false], ["BOLT", "low", false], ["NUT", "waiting", true], ["ZINC", "low", false]]);
    const ranked = [1, 3, 2, 0].map((index) => data.stockLevels[index]!);
    expect(await read(`lists/stock-levels?today=${TODAY}`, role)).toEqual({ rows: ranked, tooLong: false });
    expect(await read(`lists/stock-levels?today=${TODAY}&productId=${String(data.stockLevels[2]!["productId"])}`, role)).toEqual({ rows: [data.stockLevels[2]], tooLong: false });
    expect(await read(`lists/stock-levels?today=${TODAY}&search=bolt`, role)).toEqual({ rows: data.stockLevels.filter((row) => row["sku"] === "BOLT"), tooLong: false });
    // Over the limit it says so, and keeps the order (I-LOAD-07).
    const ctx = { tenantId: TENANT, companyId: HQ, actorType: "human" as const, actorId: "tester", permissions: ROLE_PERMISSIONS[role] };
    const cut = await tx(test, ctx, (db) => readStockLevelList(db, ctx, { today: TODAY }, 3));
    expect([cut.tooLong, cut.rows.map((row) => row.sku)]).toEqual([true, ["BOLT", "NUT", "ANVIL"]]);
    expect((await tx(test, ctx, (db) => readStockLevelList(db, ctx, { today: TODAY }, 4))).tooLong).toBe(false);
    for (const bad of ["", "today=yesterday", "today=2020-01-01", `today=${TODAY}&limit=5`]) {
      expect([bad, (await get(`lists/stock-levels?${bad}`, role)).status]).toEqual([bad, 400]);
    }
  });

  it.each(ROLES)("gives the cost of each receipt to %s only with accounting, by product then oldest (I-LOAD-04)", async (role) => {
    const res = await get("lists/cost-layers", role);
    if (!may(role, "accounting:read")) {
      expect(res.status).toBe(403);
      expect(withoutIds(await res.text())).not.toMatch(SECRETS);
      return;
    }
    const data = await books(role);
    const product = (id: string) => data.inventory.products.find((candidate) => candidate.id === id)!;
    // The dashboard has them oldest first, which a stable sort by code keeps within a product.
    const expected = [...data.inventory.valuationLayers!].sort(by((layer) => product(layer.productId).sku, (layer) => layer.receivedDate)).map((layer) => ({ ...layer, sku: product(layer.productId).sku, product: product(layer.productId).name }));
    // Two receipts of bolts on different days, so the date decides within the product.
    expect(expected.filter((layer) => layer.sku === "BOLT").map((layer) => [layer.receivedDate, (layer as Json)["remainingQty"]])).toEqual([["2026-07-01", expect.any(String)], ["2026-07-03", "2"], ["2026-07-03", "1"]]);
    expect(JSON.stringify(expected)).toMatch(SECRETS);
    expect(await all("lists/cost-layers", role)).toEqual(expected);
    expect(await all("lists/cost-layers", role, "search=nut")).toEqual(expected.filter((layer) => layer.sku === "NUT"));
  });

  it.each(ROLES)("gives %s what is left to deliver, with where each product is now", async (role) => {
    const data = await books(role);
    const expected = data.deliveries.map((line) => ({ ...line, places: placesOf(data, line.productId) }));
    // Bolts and nuts are in stock, washers are nowhere, and the invoiced order still waits for its bolts.
    expect(expected.slice(0, 4).map((line) => line.places.length)).toEqual([1, 1, 0, 1]);
    // The long order's 120 lines follow.
    expect(expected).toHaveLength(124);
    const rows = await all("lists/deliveries", role);
    expect(rows).toEqual(expected);
    expect(withoutIds(rows)).not.toMatch(/1500|15\.00/);
    expect(await all("lists/deliveries", role, "search=nuts")).toEqual([]);
    expect(await all("lists/deliveries", role, "search=a%20nut")).toEqual(expected.filter((line) => (line as Json)["sku"] === "NUT"));
  });
});

describe("deals and orders", () => {
  it.each(ROLES)("gives %s the deals by title, with the weighted total of the open ones (I-LOAD-01, I-LOAD-06)", async (role) => {
    const res = await get("lists/opportunities", role);
    if (!may(role, "crm:read")) {
      expect(res.status).toBe(403);
      return;
    }
    const data = await books(role);
    const stage = (id: string) => data.pipelineStages.find((candidate) => candidate.id === id)!;
    const expected = [...data.opportunities].sort(by((deal) => deal.title, (deal) => deal.id)).map((deal) => ({ ...deal, contact: nameOf(data, deal.partyId), stage: stage(deal.stageId).name }));
    expect(expected).toHaveLength(4);
    expect(await all("lists/opportunities", role)).toEqual(expected);
    const total = { totalWeighted: data.weightedPipeline!.totalWeighted, openCount: data.weightedPipeline!.openCount };
    expect(total.openCount).toBe(2);
    // 100005 at 33.33% and 33333 at 12.5%, each rounded half up: 33332 and 4167.
    expect(total.totalWeighted.minorUnits).toBe("37499");
    for (const query of ["limit=1", "limit=100", "limit=2&search=zzz"]) {
      expect((await read<Page<Json>>(`lists/opportunities?${query}`, role)).total).toEqual(total);
    }
    expect((await all<{ title: string }>("lists/opportunities", role, "notLost=true")).map((deal) => deal.title)).toEqual(expected.filter((deal) => stage(deal.stageId).category !== "lost").map((deal) => deal.title));
    expect(await all("lists/opportunities", role, `partyId=${randomUUID()}`)).toEqual([]);
    expect((await get("lists/opportunities?stage=won", role)).status).toBe(400);
  });

  it("has no total of deals for a company without one", async () => {
    expect(await read("lists/opportunities", "owner", OTHER)).toEqual({ rows: [] });
  });

  it.each(ROLES)("gives %s the sales orders newest first, and an invoice number only with accounting (I-LOAD-04)", async (role) => {
    const res = await get("lists/sales-orders", role);
    if (!may(role, "crm:read")) {
      expect(res.status).toBe(403);
      return;
    }
    const data = await books(role);
    const expected = [...data.salesOrders]
      .sort((a, b) => Number(b.number) - Number(a.number))
      .map((order) => {
        const number = data.invoices?.find((invoice) => invoice.id === order.invoiceId)?.number;
        return { id: order.id, number: order.number, partyId: order.partyId, customer: nameOf(data, order.partyId), orderDate: order.orderDate, status: order.status, total: order.total, ...(order.invoiceId === undefined ? {} : { invoiceId: order.invoiceId }), ...(number === undefined ? {} : { invoiceNumber: number }) };
      });
    expect(expected.map((order) => order.status)).toEqual(["confirmed", "cancelled", "invoiced", "confirmed", "draft"]);
    expect(expected.some((order) => "invoiceNumber" in order)).toBe(may(role, "accounting:read"));
    expect(await all("lists/sales-orders", role)).toEqual(expected);
    expect(await all("lists/sales-orders", role, "status=confirmed")).toEqual(expected.filter((order) => order.status === "confirmed"));
    expect(await all("lists/sales-orders", role, "search=SO%202")).toEqual(expected.filter((order) => order.number === "2"));
    expect((await get("lists/sales-orders?status=open", role)).status).toBe(400);
  });

  it.each(ROLES)("gives %s each sales order whole, with its names and what is left to deliver", async (role) => {
    const first = await get(`records/sales_order/${randomUUID()}`, role);
    if (!may(role, "crm:read")) {
      expect(first.status).toBe(403);
      return;
    }
    expect(first.status).toBe(404);
    const data = await books(role);
    for (const order of data.salesOrders) {
      const invoice = data.invoices?.find((candidate) => candidate.id === order.invoiceId);
      const deal = data.opportunities.find((candidate) => candidate.id === order.opportunityId);
      const record = await read(`records/sales_order/${order.id}`, role);
      expect(record).toEqual({
        ...order,
        customer: nameOf(data, order.partyId),
        ...(deal === undefined ? {} : { deal: deal.title }),
        ...(invoice === undefined ? {} : { invoice: { id: invoice.id, direction: invoice.direction, ...(invoice.number === undefined ? {} : { number: invoice.number }) } }),
        deliveries: data.deliveries.filter((line) => line.orderId === order.id).map((line) => ({ ...line, places: placesOf(data, line.productId) })),
      });
      expect("invoice" in record).toBe(may(role, "accounting:read") && order.invoiceId !== undefined);
    }
    expect(data.salesOrders.filter((order) => order.opportunityId !== undefined)).toHaveLength(1);
    // Every line of a long order, not the first hundred.
    expect((await read<{ deliveries: readonly Json[] }>(`records/sales_order/${big}`, role)).deliveries).toHaveLength(120);
  });

  it.each(ROLES)("gives %s the purchase orders newest first, and prices only with accounting (I-LOAD-04, I-LOAD-06)", async (role) => {
    const res = await get("lists/purchase-orders", role);
    if (!may(role, "purchase:read")) {
      expect(res.status).toBe(403);
      expect(withoutIds(await res.text())).not.toMatch(SECRETS);
      return;
    }
    const data = await books(role);
    const expected = [...data.purchaseOrders]
      .sort((a, b) => Number(b.number) - Number(a.number))
      .map((order) => ({ id: order.id, number: order.number, vendorPartyId: order.vendorPartyId, supplier: nameOf(data, order.vendorPartyId), orderDate: order.orderDate, status: order.status, firstItem: order.lines[0]!.description, moreItems: order.lines.length - 1, ...(order.total === undefined ? {} : { total: order.total }) }));
    expect(expected.map((order) => [order.firstItem, order.moreItems])).toEqual([["A nut", 0], ["Washers, zinc", 2], ["Washer", 0]]);
    const rows = await all<Json>("lists/purchase-orders", role);
    expect(rows).toEqual(expected);
    const page = await read<Page<Json>>("lists/purchase-orders?limit=1", role);
    if (may(role, "accounting:read")) {
      const interim = data.trialBalance!.accounts.find((account) => account.accountId === data.stockInterimAccountId)!.netDebitMinusCredit;
      // 4 boxes of nuts at 2.60 were received and not billed.
      expect([interim, page.total]).toEqual(["-1040", { interimNet: interim }]);
      expect(withoutIds(rows)).toMatch(SECRETS);
    } else {
      expect(page.total).toBeUndefined();
      expect(rows.some((order) => "total" in order)).toBe(false);
      expect(withoutIds(rows)).not.toMatch(SECRETS);
    }
    expect(await all("lists/purchase-orders", role, "status=rfq")).toEqual(expected.filter((order) => order.status === "rfq"));
    expect((await get("lists/purchase-orders?status=open", role)).status).toBe(400);
  });

  it.each(ROLES)("gives %s each purchase order whole, as the whole company has it", async (role) => {
    const first = await get(`records/purchase_order/${randomUUID()}`, role);
    if (!may(role, "purchase:read")) {
      expect(first.status).toBe(403);
      return;
    }
    expect(first.status).toBe(404);
    const data = await books(role);
    for (const order of data.purchaseOrders) {
      const record = await read(`records/purchase_order/${order.id}`, role);
      expect(record).toEqual({ ...order, supplier: nameOf(data, order.vendorPartyId) });
      expect(SECRETS.test(withoutIds(record))).toBe(may(role, "accounting:read") && order.status === "rfq");
    }
  });
});

describe("every list here", () => {
  it("chooses and orders its rows as the agent's read does (I-LOAD-03)", async () => {
    const same: readonly (readonly [string, string, (row: Json) => unknown, (row: Json) => unknown])[] = [
      ["lists/products", "inventory.product.list", (row) => row["id"], (row) => row["id"]],
      ["lists/stock", "inventory.stock.list", (row) => [row["productId"], row["locationId"]], (row) => [row["productId"], row["placeId"]]],
      ["lists/opportunities", "crm.opportunity.list", (row) => row["id"], (row) => row["id"]],
      ["lists/sales-orders", "crm.order.list", (row) => row["id"], (row) => row["id"]],
      ["lists/purchase-orders", "purchase.order.list", (row) => row["id"], (row) => row["id"]],
    ];
    for (const [path, tool, mine, theirs] of same) {
      const page = await read<Page<Json>>(`${path}?limit=2`);
      const answer = await callTool(agent, tool, { limit: 2 });
      const listed = ("value" in answer ? answer.value : undefined) as Page<Json>;
      expect([path, listed.rows.map(theirs), listed.nextCursor]).toEqual([path, page.rows.map(mine), page.nextCursor]);
      expect([path, page.rows.length]).toEqual([path, 2]);
    }
  });

  it("shows nothing of another company, and answers for its records as for none (I-LOAD-05)", async () => {
    expect((await read<Json>(`records/sales_order/${other.sale}`, "owner", OTHER))["id"]).toBe(other.sale);
    expect((await read<Json>(`records/purchase_order/${other.purchase}`, "owner", OTHER))["id"]).toBe(other.purchase);
    for (const [kind, id] of [["sales_order", other.sale], ["purchase_order", other.purchase]] as const) {
      const missing = await get(`records/${kind}/missing`);
      const foreign = await get(`records/${kind}/${id}`);
      expect([missing.status, foreign.status]).toEqual([404, 404]);
      expect(await foreign.json()).toEqual(await missing.json());
    }
    for (const path of ["lists/sales-orders", "lists/purchase-orders"]) {
      expect([path, (await read<Page<Json>>(path, "owner", OTHER)).rows.length]).toEqual([path, 1]);
      expect([path, (await get(path, "sales", OTHER)).status]).toEqual([path, 403]);
    }
    expect(withoutIds(await read("lists/cost-layers", "owner", OTHER))).toMatch(SECRETS);
  });

  const PATHS = ["lists/products", "lists/stock", `lists/stock-levels?today=${TODAY}`, "lists/cost-layers", "lists/deliveries", "lists/opportunities", "lists/sales-orders", "lists/purchase-orders"];

  it("is for signed-in people: an agent's token and no sign-in are refused", async () => {
    for (const path of [...PATHS, `records/sales_order/${other.sale}`, `records/purchase_order/${other.purchase}`]) {
      const asAgent = await app.request(`/api/v1/${path}`, { headers: { authorization: `Bearer ${agentToken}` } });
      expect([path, asAgent.status, (await call(app, `/api/v1/${path}`, { tenant: TENANT, company: HQ })).status]).toEqual([path, 403, 401]);
    }
  });

  it("gives no cost or purchase price to a role without accounting, in any answer (I-LOAD-04)", async () => {
    const orders = (await books()).purchaseOrders;
    for (const role of ROLES.filter((candidate) => !may(candidate, "accounting:read"))) {
      for (const path of [...PATHS, ...orders.map((order) => `records/purchase_order/${order.id}`), "lists/purchase-orders?search=666666", "lists/products?search=777777"]) {
        expect([role, path, SECRETS.test(withoutIds(await (await get(path, role)).text()))]).toEqual([role, path, false]);
      }
    }
    expect(readers("accounting:read")).toEqual(["owner", "accountant", "viewer"]);
  });

  it("changes no row, counter or audit event (I-LOAD-09)", async () => {
    const state = async () =>
      (
        await test.owner.query<{ state: string }>(
          "SELECT (SELECT count(*) FROM ozeno.audit_events)::text || '/' || (SELECT md5(string_agg(to_jsonb(n)::text, ',' ORDER BY to_jsonb(n)::text)) FROM ozeno.number_counters n) || '/' || (SELECT count(*) FROM ozeno.stock_moves)::text || '/' || (SELECT md5(string_agg(to_jsonb(o)::text, ',' ORDER BY o.id)) FROM ozeno.sales_orders o) AS state",
        )
      ).rows[0]!.state;
    const before = await state();
    const data = await books();
    for (const role of ROLES) {
      for (const path of [...PATHS, `records/sales_order/${data.salesOrders[0]!.id}`, `records/purchase_order/${data.purchaseOrders[0]!.id}`]) {
        await get(path, role);
      }
    }
    expect(await state()).toBe(before);
  });

  it("neither hides nor repeats an order when one is added between two pages (I-LOAD-02)", async () => {
    const before = await all<SalesOrder>("lists/sales-orders", "owner", "", [100]);
    const first = await read<Page<SalesOrder>>("lists/sales-orders?limit=2");
    await act("crm.order.create", { id: randomUUID(), partyId: before[0]!.partyId, orderDate: "2026-07-20", lines: [{ description: "Late", quantity: "1", unitPriceMinor: "100", taxRateBps: 0 }] });
    const rest = await read<Page<SalesOrder>>(`lists/sales-orders?limit=100&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect([...first.rows, ...rest.rows].map((order) => order.id)).toEqual(before.map((order) => order.id));
  });
});
