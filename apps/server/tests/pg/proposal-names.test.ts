import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Role } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";
import { wholeCompany } from "./whole-company.js";

/** specs/page-loading.spec.md §3, "Names in a proposal": a person gets names for the ids of a preview, and no more than the dashboard gave. */

const PASSWORD = "correct horse battery";
const TENANT = "tenant-names";
const HQ = "names-hq";
const SCOPE = { tenantId: TENANT, companyId: HQ };
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];

type Json = Readonly<Record<string, unknown>>;
type Names = Readonly<Record<string, Readonly<Record<string, string>>>>;
interface Change {
  readonly record: Readonly<Record<string, string | null>>;
  readonly fields: readonly { readonly before: string | null; readonly after: string | null }[];
}
interface Proposal {
  readonly id: string;
  readonly preview: { readonly changes: readonly Change[] };
  readonly names?: Names;
}
type Named = readonly { readonly id: string; readonly name: string }[];
interface Whole {
  readonly accounts?: readonly { readonly id: string; readonly code: string; readonly name: string }[];
  readonly parties?: Named;
  readonly inventory?: { readonly products: Named; readonly locations: Named };
  readonly pipelineStages?: Named;
  readonly opportunities?: readonly { readonly id: string; readonly title: string }[];
  readonly deliveries?: readonly { readonly orderId: string; readonly orderNumber: string }[];
  readonly salesOrders?: readonly { readonly id: string; readonly number: string }[];
  readonly purchaseOrders?: readonly { readonly id: string; readonly number: string; readonly lines: readonly { readonly lineId: string; readonly description: string }[] }[];
  readonly invoices?: readonly { readonly id: string; readonly number?: string; readonly direction: string }[];
  readonly journalEntries?: readonly { readonly id: string; readonly number: string }[];
}

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
let token = "";
const made: Record<string, string> = {};
const ids = { confirmed: "", draft: "", purchase: "" };

const as = (role: string, path: string) => call(app, path, { cookie: cookies[role], tenant: TENANT, company: HQ });
async function act(action: string, input: unknown): Promise<void> {
  const res = await call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, cookie: cookies["owner"], tenant: TENANT, company: HQ });
  expect([action, res.status, await res.text()]).toEqual([action, 200, expect.any(String)]);
}
const byToken = (path: string, body?: unknown) =>
  app.request(path, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function propose(name: string, action: string, input: unknown): Promise<void> {
  const res = await byToken("/api/v1/proposals", { action, input });
  const body = (await res.json()) as Proposal;
  // The agent's own answer to its proposal never holds names.
  expect([name, res.status, "names" in body]).toEqual([name, 201, false]);
  made[name] = body.id;
}

/** The names the page worked out from the whole dashboard until now (`namesIn` in apps/web/src/preview.ts). */
function namesIn(data: Whole): Readonly<Record<string, ReadonlyMap<string, string>>> {
  const lines = new Map<string, Set<string>>();
  for (const line of (data.purchaseOrders ?? []).flatMap((order) => order.lines)) {
    lines.set(line.lineId, (lines.get(line.lineId) ?? new Set()).add(line.description));
  }
  const named = (rows: Named | undefined) => new Map((rows ?? []).map((row) => [row.id, row.name]));
  return {
    account: new Map((data.accounts ?? []).map((account) => [account.id, `${account.code} ${account.name}`])),
    party: named(data.parties),
    product: named(data.inventory?.products),
    location: named(data.inventory?.locations),
    stage: named(data.pipelineStages),
    opportunity: new Map((data.opportunities ?? []).map((deal) => [deal.id, deal.title])),
    purchaseLine: new Map([...lines].flatMap(([id, words]) => (words.size === 1 ? [[id, [...words][0]!] as const] : []))),
    // Warehouse staff know a sales order only from its deliveries.
    order: new Map([
      ...(data.deliveries ?? []).map((line) => [line.orderId, `SO ${line.orderNumber}`] as const),
      ...(data.salesOrders ?? []).map((order) => [order.id, `SO ${order.number}`] as const),
      ...(data.purchaseOrders ?? []).map((order) => [order.id, `PO ${order.number}`] as const),
    ]),
    invoice: new Map((data.invoices ?? []).map((invoice) => [invoice.id, `${invoice.direction === "vendor_bill" ? "Bill" : "Invoice"} ${invoice.number ?? "draft"}`])),
    entry: new Map((data.journalEntries ?? []).map((entry) => [entry.id, `Entry ${entry.number}`])),
  };
}
const valuesOf = (proposal: Proposal) => new Set(proposal.preview.changes.flatMap((change) => [...Object.values(change.record), ...change.fields.flatMap((field) => [field.before, field.after])]).filter((value): value is string => value !== null));

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, secureCookies: false, log: () => undefined }));
  await provisionCompany(test, TENANT, HQ, HQ);
  for (const role of ROLES) {
    await grant(test, await createUser(test, `${role}@names.test`, PASSWORD), TENANT, HQ, role);
    cookies[role] = await signIn(app, `${role}@names.test`, PASSWORD);
  }
  await act("company.setup", { firstMonth: "2026-07", warehouseCode: "MAIN", warehouseName: "Main" });
  const [customer, supplier, bolt] = [randomUUID(), randomUUID(), randomUUID()];
  await act("crm.contact.create", { id: customer, kind: "organization", name: "Apex Retail" });
  await act("crm.contact.create", { id: supplier, kind: "organization", name: "Borealis Supply" });
  await act("inventory.product.create", { id: bolt, sku: "BOLT", name: "Titanium Bolt", uom: "unit", costingMethod: "fifo" });
  await act("inventory.opening_stock.post", { productId: bolt, quantity: "40", unitCostMinor: "300", postingDate: "2026-07-01" });
  const sale = async () => {
    const id = randomUUID();
    await act("crm.order.create", { id, partyId: customer, orderDate: "2026-07-10", lines: [{ productId: bolt, description: "Bolts", quantity: "10", unitPriceMinor: "1500", taxRateBps: 0 }] });
    return id;
  };
  ids.confirmed = await sale();
  await act("crm.order.confirm", { orderId: ids.confirmed, confirmedDate: "2026-07-12" });
  ids.draft = await sale();
  ids.purchase = randomUUID();
  await act("purchase.order.create", { id: ids.purchase, vendorPartyId: supplier, orderDate: "2026-07-11", lines: [{ productId: bolt, description: "Bolts from Borealis", quantity: "10", unitPriceMinor: "310", taxRateBps: 0 }] });
  await act("purchase.order.confirm", { orderId: ids.purchase, confirmedDate: "2026-07-12" });
  const deal = randomUUID();
  await act("crm.opportunity.create", { id: deal, partyId: customer, title: "Shelving for the shop", expectedRevenueMinor: "100000" });

  const owner = await wholeCompany<Whole>(test, SCOPE, "owner");
  const stages = owner.pipelineStages as unknown as readonly { readonly id: string; readonly category: string }[];
  const agent = await call(app, "/api/v1/agents", { method: "POST", body: { name: "Proposer", permissions: AGENT_PERMISSIONS }, cookie: cookies["owner"], tenant: TENANT, company: HQ });
  token = ((await agent.json()) as { token: string }).token;
  await propose("delivery", "crm.order.deliver_line", { id: randomUUID(), orderId: ids.confirmed, lineNo: 1, quantity: "4", deliveryDate: "2026-07-13" });
  await propose("receipt", "purchase.order.receive_line", { orderId: ids.purchase, lineId: owner.purchaseOrders![0]!.lines[0]!.lineId, quantity: "5", receiveDate: "2026-07-14" });
  await propose("bill", "accounting.bill.post", { id: randomUUID(), partyId: supplier, issueDate: "2026-07-15", lines: [{ description: "Rent", quantity: "1", unitPriceMinor: "50000", taxRateBps: 0, accountId: owner.accounts!.find((account) => account.code === "6000")!.id }] });
  await propose("deal", "crm.opportunity.advance", { opportunityId: deal, targetStageId: stages.find((stage) => stage.category === "won")!.id });
  await propose("order", "crm.order.confirm", { orderId: ids.draft, confirmedDate: "2026-07-16" });
}, 240_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

describe("names in a proposal", () => {
  it.each(ROLES)("gives %s the names the dashboard gave for the ids of each preview, and no other (I-LOAD-04)", async (role) => {
    const known = namesIn(await wholeCompany<Whole>(test, SCOPE, role));
    let seen = 0;
    for (const [name, id] of Object.entries(made)) {
      const res = await as(role, `/api/v1/proposals/${id}`);
      if (res.status === 404) {
        continue;
      }
      const proposal = (await res.json()) as Proposal;
      const values = valuesOf(proposal);
      const expected = Object.fromEntries(
        Object.entries(known).flatMap(([kind, names]) => {
          const held = [...names].filter(([key]) => values.has(key));
          return held.length === 0 ? [] : [[kind, Object.fromEntries(held)]];
        }),
      );
      expect([name, proposal.names]).toEqual([name, expected]);
      seen += 1;
    }
    // A viewer can run no action, so sees no proposal at all.
    expect([role, seen > 0]).toEqual([role, role !== "viewer"]);
  });

  it("names every kind of record for the owner, in the words the page has always used", async () => {
    const read = async (name: string) => ((await (await as("owner", `/api/v1/proposals/${made[name]!}`)).json()) as Proposal).names!;
    const delivery = await read("delivery");
    expect(Object.values(delivery["product"]!)).toEqual(["Titanium Bolt"]);
    expect(delivery["order"]).toEqual({ [ids.confirmed]: "SO 1" });
    expect(Object.values(delivery["location"]!).length).toBeGreaterThan(0);
    const receipt = await read("receipt");
    expect(receipt["order"]).toEqual({ [ids.purchase]: "PO 1" });
    expect(Object.values(receipt["purchaseLine"]!)).toEqual(["Bolts from Borealis"]);
    const bill = await read("bill");
    expect(Object.values(bill["party"]!)).toEqual(["Borealis Supply"]);
    expect(Object.values(bill["account"]!).some((account) => account.startsWith("6000 "))).toBe(true);
    const deal = await read("deal");
    expect(Object.values(deal["opportunity"]!)).toEqual(["Shelving for the shop"]);
    expect(Object.values(deal["stage"]!).length).toBe(2);
  });

  it("tells warehouse staff the number of a sales order only while it is on their delivery list", async () => {
    const delivery = (await (await as("warehouse", `/api/v1/proposals/${made["delivery"]!}`)).json()) as Proposal;
    expect(delivery.names!["order"]).toEqual({ [ids.confirmed]: "SO 1" });
    // The draft order is not to be delivered yet. Sales sees its number; the warehouse cannot read the proposal at all.
    const order = `/api/v1/proposals/${made["order"]!}`;
    expect((await as("warehouse", order)).status).toBe(404);
    expect(((await (await as("sales", order)).json()) as Proposal).names!["order"]).toEqual({ [ids.draft]: "SO 2" });
    // Sales cannot read purchasing, so the receipt is hidden from them whole.
    expect((await as("sales", `/api/v1/proposals/${made["receipt"]!}`)).status).toBe(404);
  });

  it("gives the names again with a preview that changed, and keeps an id that two lines share (I-LOAD-04)", async () => {
    // A second order line under the same id with other words: the id then names nothing.
    const before = ((await (await as("owner", `/api/v1/proposals/${made["receipt"]!}`)).json()) as Proposal & { preview: { version: number } });
    const [lineId] = Object.keys(before.names!["purchaseLine"]!);
    const other = randomUUID();
    const supplier = Object.keys(((await (await as("owner", `/api/v1/proposals/${made["bill"]!}`)).json()) as Proposal).names!["party"]!)[0]!;
    // Stored directly, with the rules that number an order off: no action can give two lines one id.
    const client = await test.owner.connect();
    try {
      await client.query("SET session_replication_role = replica");
      await client.query("INSERT INTO ozeno.purchase_orders (tenant_id, company_id, id, number, vendor_party_id, currency, scale, order_date, status) SELECT tenant_id, company_id, $1, 99, $2, currency, scale, order_date, 'rfq' FROM ozeno.purchase_orders WHERE id = $3", [other, supplier, ids.purchase]);
      await client.query("INSERT INTO ozeno.purchase_order_lines (tenant_id, company_id, order_id, line_id, line_no, product_id, description, ordered_qty, received_qty, billed_qty, unit_price, tax_rate_bps, account_id) SELECT tenant_id, company_id, $1, line_id, line_no, product_id, 'Other words', ordered_qty, 0, 0, unit_price, tax_rate_bps, account_id FROM ozeno.purchase_order_lines WHERE order_id = $2", [other, ids.purchase]);
    } finally {
      await client.query("SET session_replication_role = origin");
      client.release();
    }
    expect(((await (await as("owner", `/api/v1/proposals/${made["receipt"]!}`)).json()) as Proposal).names!["purchaseLine"]).toBeUndefined();
    await test.owner.query("DELETE FROM ozeno.purchase_order_lines WHERE order_id = $1", [other]);
    await test.owner.query("DELETE FROM ozeno.purchase_orders WHERE id = $1", [other]);
    expect(Object.keys(((await (await as("owner", `/api/v1/proposals/${made["receipt"]!}`)).json()) as Proposal).names!["purchaseLine"]!)).toEqual([lineId]);

    // Someone receives part of the order meanwhile, so approving the receipt would give another result.
    await act("purchase.order.receive_line", { orderId: ids.purchase, lineId, quantity: "1", receiveDate: "2026-07-14" });
    const refused = await call(app, `/api/v1/proposals/${made["receipt"]!}/approve`, { method: "POST", body: { version: before.preview.version }, cookie: cookies["warehouse"], tenant: TENANT, company: HQ });
    const answer = (await refused.json()) as { proposal: Proposal };
    expect(refused.status).toBe(409);
    expect(answer.proposal.names!["order"]).toEqual({ [ids.purchase]: "PO 1" });
    expect(answer.proposal.names!["purchaseLine"]).toEqual({ [lineId!]: "Bolts from Borealis" });
  });

  it("stops naming a sales order for the warehouse once nothing of it is left to deliver (I-LOAD-04)", async () => {
    const path = `/api/v1/proposals/${made["delivery"]!}`;
    const holdsOrder = async (role: string) => valuesOf((await (await as(role, path)).json()) as Proposal).has(ids.confirmed);
    expect(((await (await as("warehouse", path)).json()) as Proposal).names!["order"]).toEqual({ [ids.confirmed]: "SO 1" });
    // Someone delivers the whole order. The waiting proposal still points to it.
    await act("crm.order.deliver_line", { id: randomUUID(), orderId: ids.confirmed, lineNo: 1, quantity: "10", deliveryDate: "2026-07-13" });
    expect(await holdsOrder("warehouse")).toBe(true);
    const after = (await (await as("warehouse", path)).json()) as Proposal;
    expect(after.names!["order"]).toBeUndefined();
    expect(Object.values(after.names!["product"]!)).toEqual(["Titanium Bolt"]);
    // The owner reads orders, so still sees the number.
    expect(((await (await as("owner", path)).json()) as Proposal).names!["order"]).toEqual({ [ids.confirmed]: "SO 1" });
  });

  it("finds no name for the id of another company's record (I-LOAD-05)", async () => {
    const OTHER = "names-other";
    await provisionCompany(test, TENANT, OTHER, OTHER);
    const owner = await createUser(test, "owner@names.test", PASSWORD);
    await grant(test, owner, TENANT, OTHER, "owner");
    const theirs = { cookie: cookies["owner"], tenant: TENANT, company: OTHER };
    expect((await call(app, "/api/v1/actions/company.setup", { method: "POST", body: { firstMonth: "2026-07", warehouseCode: "MAIN", warehouseName: "Main" }, ...theirs })).status).toBe(200);
    const secret = randomUUID();
    expect((await call(app, "/api/v1/actions/crm.contact.create", { method: "POST", body: { id: secret, kind: "organization", name: "Hidden Partner" }, ...theirs })).status).toBe(200);
    // An agent here writes that id into a contact's name, so it is among the values of the preview.
    await propose("foreign", "crm.contact.create", { id: randomUUID(), kind: "organization", name: secret });
    const proposal = (await (await as("owner", `/api/v1/proposals/${made["foreign"]!}`)).json()) as Proposal;
    expect(valuesOf(proposal).has(secret)).toBe(true);
    expect(JSON.stringify(proposal.names)).not.toContain("Hidden Partner");
    expect(proposal.names).toEqual({});
    delete made["foreign"];
  });

  it("gives an agent no names, by its token, and leaves the list without them", async () => {
    for (const id of Object.values(made)) {
      const mine = (await (await byToken(`/api/v1/proposals/${id}`)).json()) as Json;
      expect([mine["id"], "names" in mine]).toEqual([id, false]);
    }
    // Nor at /mcp, where the agent reads its proposals.
    const client = await mcpClient(app, token);
    const read = await callTool(client, "proposal.get", { proposalId: made["bill"]! });
    const value = ("value" in read ? read.value : undefined) as Json;
    expect([value["id"], "names" in value]).toEqual([made["bill"], false]);
    expect(JSON.stringify(await callTool(client, "proposal.list", {}))).not.toContain('"names"');
    const list = (await (await as("owner", "/api/v1/proposals")).json()) as { proposals: readonly Json[] };
    expect(list.proposals.length).toBe(6);
    expect(list.proposals.some((proposal) => "names" in proposal)).toBe(false);
  });
});
