import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SecurityContext } from "@ozeno/kernel";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { READS } from "../../src/reads.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "./seed-fixture.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";
import { wholeCompany } from "./whole-company.js";

/** The reads of specs/mcp-server.spec.md §4, through the official MCP client. */

const PASSWORD = "correct horse battery";
const HQ = { tenant: DEMO_TENANT_ID, company: DEMO_COMPANY_ID };
const OTHER = { tenant: "tenant-other", company: "company-other" };
type Scope = typeof HQ;
type Row = Readonly<Record<string, unknown>>;
interface Page {
  readonly rows: readonly Row[];
  readonly nextCursor?: string;
}

let test: TestDatabase;
let app: AppHandle;
const cookies = new Map<Scope, string>();
let created = 0;
let all: Client;
let foreign: Client;

const actor = (scope: Scope): SecurityContext => ({ tenantId: scope.tenant, companyId: scope.company, actorType: "human", actorId: "fixture" });

async function newAgent(permissions: readonly string[] = AGENT_PERMISSIONS, scope: Scope = HQ): Promise<Client> {
  const res = await call(app, "/api/v1/agents", { method: "POST", body: { name: `Agent ${++created}`, permissions }, cookie: cookies.get(scope), ...scope });
  expect(res.status).toBe(201);
  return mcpClient(app, ((await res.json()) as { token: string }).token);
}

async function ok(action: string, input: object, scope: Scope = HQ): Promise<void> {
  const res = await call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, cookie: cookies.get(scope), ...scope });
  expect([action, res.status, res.status === 200 ? "" : await res.text()]).toEqual([action, 200, ""]);
}

async function read<T = Row>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await callTool(client, name, args);
  expect([name, args, "error" in result ? result.error : undefined]).toEqual([name, args, undefined]);
  return (result as { value: T }).value;
}
const rowsOf = async (name: string, args: Record<string, unknown> = {}, client = all) => (await read<Page>(client, name, { limit: 100, ...args })).rows;

/** Every row, page by page. */
async function walk(client: Client, name: string, limit: number, args: Record<string, unknown> = {}): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | undefined;
  do {
    const page: Page = await read<Page>(client, name, { limit, ...args, ...(cursor === undefined ? {} : { cursor }) });
    expect(page.rows.length).toBeLessThanOrEqual(limit);
    expect(page.nextCursor === undefined || page.rows.length === limit).toBe(true);
    rows.push(...page.rows);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return rows;
}

const LISTS = READS.map(({ name }) => name).filter((name) => name.endsWith(".list"));
const count = async (sql: string) => (await test.owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, [HQ.company])).rows[0]!.n;
/** A price no other number in the demo data contains. */
const SECRET_PRICE = "9876543";
const SECRET_AMOUNT = "98765.43";

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, log: () => undefined }));
  for (const [scope, email] of [[HQ, "owner@hq.test"], [OTHER, "owner@other.test"]] as const) {
    await provisionCompany(test, scope.tenant, scope.company, `Company of ${email}`);
    await grant(test, await createUser(test, email, PASSWORD), scope.tenant, scope.company, "owner");
    cookies.set(scope, await signIn(app, email, PASSWORD));
  }
  await seedDemoWorkspace(test.app, actor(HQ));
  await ok("company.setup", { firstMonth: "2026-01", warehouseCode: "MAIN", warehouseName: "Main" }, OTHER);
  for (const productId of ["prod-bolt", "prod-sensor"]) {
    await ok("inventory.reorder_rule.set", { productId, minQty: "1000", targetQty: "2000" });
  }
  await ok("crm.contact.create", { kind: "person", name: "Theirs" }, OTHER);

  // Same names, different cases and other scripts: what ties and sorting get wrong.
  for (const name of ["Same Name", "Same Name", "Same Name", "same name", "Ärlig 'AB'", "文字", "100% _cotton_"]) {
    await test.owner.query("INSERT INTO ozeno.parties (tenant_id, company_id, id, kind, name, email, phone, is_active) VALUES ($1, $2, gen_random_uuid()::text, 'person', $3, 'canary@private.test', '+62 811 000 111', $3 <> 'same name')", [HQ.tenant, HQ.company, name]);
  }
  for (let n = 1; n <= 4; n++) {
    await ok("crm.opportunity.create", { partyId: "party-acme", title: "Same deal", expectedRevenueMinor: "100000" });
    await ok("crm.order.create", { partyId: n % 2 === 0 ? "party-acme" : "party-alice", orderDate: "2026-05-01", lines: [{ productId: "prod-sensor", description: "Sensor", quantity: "2", unitPriceMinor: "150000", taxRateBps: 1100 }, { description: "Visit", quantity: "1.5", unitPriceMinor: "12300", taxRateBps: 0 }] });
    await ok("purchase.order.create", { vendorPartyId: "party-vendor-1", orderDate: "2026-05-01", lines: [{ productId: "prod-bolt", quantity: "3", unitPriceMinor: SECRET_PRICE, taxRateBps: 0 }] });
    await ok("accounting.bill.post", { partyId: "party-vendor-1", issueDate: "2026-05-01", lines: [{ description: "Rent", quantity: "1", unitPriceMinor: "50000", taxRateBps: 0, accountId: "5200-inv-loss" }] });
  }
  const orders = await test.owner.query<{ id: string }>("SELECT id FROM ozeno.sales_orders WHERE company_id = $1 AND status = 'draft' ORDER BY number LIMIT 3", [HQ.company]);
  for (const { id } of orders.rows) {
    await ok("crm.order.confirm", { orderId: id, confirmedDate: "2026-05-02" });
  }
  await ok("crm.order.deliver_line", { orderId: orders.rows[0]!.id, lineNo: 1, quantity: "2", deliveryDate: "2026-05-03" });
  await ok("crm.order.deliver_line", { orderId: orders.rows[1]!.id, lineNo: 1, quantity: "0.5", deliveryDate: "2026-05-03" });
  const bills = await test.owner.query<{ id: string }>("SELECT id FROM ozeno.invoices WHERE company_id = $1 AND direction = 'vendor_bill' AND issue_date = '2026-05-01' ORDER BY number", [HQ.company]);
  const undone = randomUUID();
  const pay = (index: number, amountMinor: string, id: string = randomUUID()) => ok("accounting.payment.record", { id, invoiceId: bills.rows[index]!.id, amountMinor, paymentDate: "2026-05-04", accountId: "1010-cash" });
  await pay(0, "50000");
  await pay(1, "20000");
  await pay(2, "50000", undone);
  await ok("accounting.payment.reverse", { paymentId: undone, reversalDate: "2026-05-05" });
  await ok("accounting.invoice.void", { invoiceId: bills.rows[3]!.id, voidDate: "2026-05-05" });
  await test.owner.query("INSERT INTO ozeno.stock_reservations (tenant_id, company_id, id, product_id, location_id, quantity, reference_id, status) VALUES ($1, $2, 'res-1', 'prod-sensor', 'loc-wh-main', 4, 'x', 'active'), ($1, $2, 'res-2', 'prod-sensor', 'loc-wh-main', 3, 'x', 'active')", [HQ.tenant, HQ.company]);
  await test.owner.query("UPDATE ozeno.stock_reservations SET status = 'released' WHERE id = 'res-2'");
  // A year typed with two digits is stored as it is, and its list must still be able to page past it.
  for (const issueDate of ["0025-11-20", "0025-11-21"]) {
    await ok("accounting.opening_invoice.post", { direction: "vendor_bill", partyId: "party-vendor-1", description: "Old bill", issueDate, dueDate: "2026-01-31", postingDate: "2026-01-01", amountMinor: "1000" });
  }
  await ok("inventory.product.create", { sku: "OLD-1", name: "Retired part", uom: "unit", costingMethod: "fifo" });
  await test.owner.query("UPDATE ozeno.products SET is_active = false WHERE company_id = $1 AND sku = 'OLD-1'", [HQ.company]);
  await test.owner.query("UPDATE ozeno.accounts SET is_active = false WHERE company_id = $1 AND id = '5200-inv-loss'", [HQ.company]);
  await ok("crm.opportunity.create", { partyId: "party-alice", title: "Another deal", expectedRevenueMinor: "1" });
  await ok("purchase.order.create", { vendorPartyId: "party-acme", orderDate: "2026-05-20", lines: [{ productId: "prod-sensor", quantity: "1", unitPriceMinor: "1", taxRateBps: 0 }] });
  await ok("crm.order.create", { partyId: "party-alice", orderDate: "2026-05-02", lines: [{ productId: "prod-bolt", description: "Bolt", quantity: "1", unitPriceMinor: "500", taxRateBps: 0 }] });
  const bolts = await test.owner.query<{ id: string }>("SELECT id FROM ozeno.sales_orders WHERE company_id = $1 ORDER BY number DESC LIMIT 1", [HQ.company]);
  await ok("crm.order.confirm", { orderId: bolts.rows[0]!.id, confirmedDate: "2026-05-02" });
  all = await newAgent();
  foreign = await newAgent(AGENT_PERMISSIONS, OTHER);
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("what the reads say", () => {
  it("names the company, the day and the agent itself", async () => {
    expect(await read(all, "company.get")).toEqual({
      name: "Company of owner@hq.test",
      currency: "USD",
      decimals: 2,
      today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) as unknown,
      agent: { name: expect.stringMatching(/^Agent \d+$/) as unknown, permissions: [...AGENT_PERMISSIONS].sort() },
    });
  });

  it("gives the same figures as people see", async () => {
    interface Minor {
      readonly minorUnits: string;
    }
    // Worked out in memory from every record, so the agent's SQL is held to a second way of counting. The
    // lists people read run the same queries as the agent's, so comparing with them would prove less.
    const seen = await wholeCompany<{
      readonly invoices: readonly { readonly id: string; readonly status: string; readonly total: Minor; readonly unpaid: Minor }[];
      readonly accounts: readonly { readonly id: string }[];
      readonly trialBalance: { readonly accounts: readonly { readonly accountId: string; readonly netDebitMinusCredit: string }[] };
      readonly inventoryAvailability: readonly { readonly productId: string; readonly locationId: string; readonly onHand: string; readonly reserved: string; readonly available: string }[];
      readonly deliveries: readonly object[];
      readonly salesOrders: readonly { readonly id: string; readonly total: Minor }[];
    }>(test, { tenantId: HQ.tenant, companyId: HQ.company }, "owner");
    const minor = (money: unknown) => (money as { minor: string }).minor;

    const invoices = await rowsOf("accounting.invoice.list");
    const open = (status: string) => status !== "draft" && status !== "voided";
    expect(invoices.map((row) => [row["id"], row["status"], minor(row["total"]), row["unpaid"] === undefined ? undefined : minor(row["unpaid"])]).sort()).toEqual(
      seen.invoices.map((invoice) => [invoice.id, invoice.status, invoice.total.minorUnits, open(invoice.status) ? invoice.unpaid.minorUnits : undefined]).sort(),
    );
    expect(new Set(invoices.map((row) => row["status"]))).toEqual(new Set(["posted", "partially_paid", "paid", "voided"]));
    for (const status of ["draft", "posted", "partially_paid", "paid", "voided"]) {
      expect((await rowsOf("accounting.invoice.list", { status })).map((row) => row["id"])).toEqual(invoices.filter((row) => row["status"] === status).map((row) => row["id"]));
    }

    const nets = new Map(seen.trialBalance.accounts.map((row) => [row.accountId, row.netDebitMinusCredit]));
    const accounts = await rowsOf("accounting.account.list");
    expect(accounts).toHaveLength(seen.accounts.length);
    for (const { id, balance } of accounts) {
      const { side } = balance as { side: string };
      expect([id, side === "credit" ? `-${minor(balance)}` : minor(balance)]).toEqual([id, nets.get(id as string) ?? "0"]);
    }

    const stock = (await rowsOf("inventory.stock.list")).map(({ productId, placeId: locationId, onHand, reserved, available }) => ({ productId, locationId, onHand, reserved, available }));
    expect(stock).toContainEqual({ productId: "prod-sensor", locationId: "loc-wh-main", onHand: "22.5", reserved: "4", available: "18.5" });
    for (const row of seen.inventoryAvailability) {
      expect(stock).toContainEqual({ productId: row.productId, locationId: row.locationId, onHand: row.onHand, reserved: row.reserved, available: row.available });
    }
    expect(await rowsOf("inventory.delivery.list")).toHaveLength(seen.deliveries.length);
    expect((await rowsOf("crm.order.list")).map((row) => [row["id"], minor(row["total"])]).sort()).toEqual(seen.salesOrders.map((order) => [order.id, order.total.minorUnits]).sort());
  });

  it("writes money as decimal text with the text that actions take, and never as a number", async () => {
    const [order] = await rowsOf("purchase.order.list", { search: "PO 2" });
    expect(order!["total"]).toEqual({ amount: "296296.29", currency: "USD", minor: "29629629" });
    for (const name of LISTS) {
      for (const row of await rowsOf(name)) {
        const numbers = JSON.stringify(row).match(/"(\w+)":-?\d/g) ?? [];
        expect(numbers.filter((field) => !/"(lineNo|probabilityBps|defaultProbabilityBps)"/.test(field))).toEqual([]);
      }
    }
  });

  it("shows an entry with its lines, its contact and what it takes back", async () => {
    const entries = await rowsOf("accounting.journal.list", { from: "2026-05-05", to: "2026-05-05" });
    expect(entries.map((entry) => entry["reverses"])).toEqual([expect.stringMatching(/^Entry \d+$/), expect.stringMatching(/^Entry \d+$/)]);
    const lines = entries.flatMap((entry) => entry["lines"] as readonly Row[]);
    expect(lines).toContainEqual({ accountId: "2100-ap", account: "2100 Accounts Payable", contact: "Apex Industrial Supply", side: "credit", amount: "500.00", currency: "USD", minor: "50000" });
  });
});

describe("filters", () => {
  const ids = async (name: string, args: Record<string, unknown>) => (await rowsOf(name, args)).map((row) => row["id"]);
  it("search in any case, and take % and _ as they are", async () => {
    expect(await rowsOf("contact.list", { search: "SAME name" })).toHaveLength(4);
    expect(await rowsOf("contact.list", { search: "SAME name", isActive: false })).toHaveLength(1);
    expect(await rowsOf("contact.list", { search: "%" })).toHaveLength(1);
    expect(await rowsOf("contact.list", { search: "'AB'" })).toHaveLength(1);
    expect(await ids("accounting.account.list", { search: "1010" })).toEqual(["1010-cash"]);
    expect(await ids("inventory.product.list", { search: "bolt" })).toEqual(["prod-bolt"]);
    const numbered = await rowsOf("crm.order.list", { search: "SO 2" });
    expect(numbered.map((row) => row["name"])).toEqual(["SO 2"]);
  });

  it("keep to the contact, product, state and days asked for", async () => {
    expect((await rowsOf("crm.order.list", { partyId: "party-alice" })).map((row) => row["customer"])).toEqual(["Alice Tan", "Alice Tan", "Alice Tan"]);
    expect(await rowsOf("crm.order.list", { productId: "prod-sensor" })).toHaveLength(4);
    expect(await ids("crm.order.list", { to: "2026-04-30" })).toEqual(["so-demo-1"]);
    expect(await ids("purchase.order.list", { status: "confirmed" })).toEqual(["po-demo-1"]);
    expect((await rowsOf("purchase.order.list", { productId: "prod-sensor" })).map((row) => row["orderDate"])).toEqual(["2026-05-20"]);
    expect(await ids("crm.opportunity.list", { stageId: "proposal" })).toEqual(["opp-demo-1"]);
    expect(await ids("accounting.invoice.list", { direction: "customer_invoice" })).toEqual(["inv-seed-1"]);
    expect(await ids("accounting.period.list", { status: "open" })).toEqual(["fy2026", "fy2027"]);
    expect(new Set((await rowsOf("inventory.stock.list", { productId: "prod-bolt" })).map((row) => row["productId"]))).toEqual(new Set(["prod-bolt"]));
  });

  it("narrow every list that offers them", async () => {
    const has = (row: Row, text: string, ...fields: readonly string[]) => fields.some((field) => (row[field] as string).toLowerCase().includes(text));
    const cases: readonly (readonly [list: string, args: Record<string, unknown>, fits: (row: Row) => boolean])[] = [
      ["contact.list", { search: "tan" }, (row) => has(row, "tan", "name")],
      ["contact.list", { isActive: false }, (row) => row["isActive"] === false],
      ["crm.opportunity.list", { search: "another" }, (row) => has(row, "another", "title")],
      ["crm.opportunity.list", { search: "alice" }, (row) => has(row, "alice", "contact")],
      ["crm.opportunity.list", { stageId: "proposal" }, (row) => row["stageId"] === "proposal"],
      ["crm.opportunity.list", { partyId: "party-alice" }, (row) => row["contactId"] === "party-alice"],
      ["crm.order.list", { search: "alice" }, (row) => has(row, "alice", "customer")],
      ["crm.order.list", { status: "draft" }, (row) => row["status"] === "draft"],
      ["crm.order.list", { partyId: "party-alice" }, (row) => row["customerId"] === "party-alice"],
      ["crm.order.list", { from: "2026-05-02" }, (row) => (row["orderDate"] as string) >= "2026-05-02"],
      ["crm.order.list", { to: "2026-04-30" }, (row) => (row["orderDate"] as string) <= "2026-04-30"],
      ["inventory.product.list", { search: "bolt" }, (row) => has(row, "bolt", "code", "name")],
      ["inventory.product.list", { isActive: false }, (row) => row["isActive"] === false],
      ["inventory.stock.list", { search: "bin 1" }, (row) => has(row, "bin 1", "place")],
      ["inventory.stock.list", { productId: "prod-bolt" }, (row) => row["productId"] === "prod-bolt"],
      ["inventory.delivery.list", { search: "blt-100" }, (row) => has(row, "blt-100", "code")],
      ["inventory.delivery.list", { search: "acme" }, (row) => has(row, "acme", "customer")],
      ["inventory.delivery.list", { productId: "prod-bolt" }, (row) => row["productId"] === "prod-bolt"],
      ["purchase.order.list", { search: "acme" }, (row) => has(row, "acme", "supplier")],
      ["purchase.order.list", { status: "confirmed" }, (row) => row["status"] === "confirmed"],
      ["purchase.order.list", { partyId: "party-acme" }, (row) => row["supplierId"] === "party-acme"],
      ["purchase.order.list", { from: "2026-05-20" }, (row) => (row["orderDate"] as string) >= "2026-05-20"],
      ["purchase.order.list", { to: "2026-04-30" }, (row) => (row["orderDate"] as string) <= "2026-04-30"],
      ["accounting.invoice.list", { search: "acme" }, (row) => has(row, "acme", "contact")],
      ["accounting.invoice.list", { direction: "vendor_bill" }, (row) => row["direction"] === "vendor_bill"],
      ["accounting.invoice.list", { partyId: "party-acme" }, (row) => row["contactId"] === "party-acme"],
      ["accounting.invoice.list", { from: "2026-05-01" }, (row) => (row["issueDate"] as string) >= "2026-05-01"],
      ["accounting.invoice.list", { to: "2026-04-01" }, (row) => (row["issueDate"] as string) <= "2026-04-01"],
      ["accounting.account.list", { search: "tax" }, (row) => has(row, "tax", "code", "name")],
      ["accounting.account.list", { type: "asset" }, (row) => row["type"] === "asset"],
      ["accounting.account.list", { isActive: false }, (row) => row["isActive"] === false],
      ["accounting.journal.list", { search: "entry 2" }, (row) => row["name"] === "Entry 2"],
      ["accounting.journal.list", { from: "2026-05-05" }, (row) => (row["entryDate"] as string) >= "2026-05-05"],
      ["accounting.journal.list", { to: "2026-04-01" }, (row) => (row["entryDate"] as string) <= "2026-04-01"],
    ];
    for (const [list, args, fits] of cases) {
      const whole = await rowsOf(list);
      const expected = whole.filter(fits);
      expect([list, args, expected.length > 0 && expected.length < whole.length]).toEqual([list, args, true]);
      expect([list, args, await rowsOf(list, args)]).toEqual([list, args, expected]);
    }
  });

  it("refuse a filter they do not know, on every read", async () => {
    for (const { name } of READS) {
      expect([name, await callTool(all, name, { colour: "red" })]).toEqual([name, { error: expect.stringContaining("colour") as unknown }]);
    }
  });
});

describe("I-MCPS-04: no cost without accounting:read, and never a contact's details", () => {
  /** Every read the agent has, with every id that exists and one that does not. */
  async function everything(client: Client): Promise<string> {
    const out: string[] = [];
    const has = new Set((await client.listTools()).tools.map(({ name }) => name));
    const ids = async (sql: string) => [...(await test.owner.query<{ id: string }>(`SELECT id FROM ozeno.${sql}`)).rows.map(({ id }) => id), "no-such-id"];
    for (const name of LISTS.filter((list) => has.has(list))) {
      out.push(JSON.stringify(await walk(client, name, 100)), JSON.stringify(await callTool(client, name, { limit: 0 })), JSON.stringify(await callTool(client, name, { cursor: "x" })));
    }
    for (const [name, field, table] of [["crm.order.get", "orderId", "sales_orders"], ["purchase.order.get", "orderId", "purchase_orders"], ["accounting.invoice.get", "invoiceId", "invoices"]] as const) {
      for (const id of has.has(name) ? await ids(table) : []) {
        out.push(JSON.stringify(await callTool(client, name, { [field]: id })));
      }
    }
    return [...out, JSON.stringify(await callTool(client, "company.get")), JSON.stringify(await callTool(client, "pulse.brief.get"))].join("\n");
  }

  it("leaves purchase prices out, and shows them with the permission", async () => {
    const narrow = await everything(await newAgent(AGENT_PERMISSIONS.filter((permission) => permission !== "accounting:read")));
    expect(narrow).toContain("Titanium Bolt");
    for (const cost of [SECRET_PRICE, SECRET_AMOUNT, "296296.29", '"120.00"', '"1200.00"', '"100.00"', "standardCost", "unitCost", "valuation"]) {
      expect(narrow).not.toContain(cost);
    }
    expect(narrow).toContain("1500.00");
    const wide = await everything(all);
    expect(wide).toContain(SECRET_PRICE);
    expect(wide).toContain(SECRET_AMOUNT);
    for (const text of [narrow, wide]) {
      expect(text).toContain("Same Name");
      expect(text).not.toMatch(/"[^"]*(email|phone)[^"]*":|canary|@acme|@apexsupply|811 000/i);
    }
  });

  it("gives the supplier's places only to an agent that may see the stock", async () => {
    const buyer = await newAgent(["purchase:read"]);
    expect(await read(buyer, "purchase.order.get", { orderId: "po-demo-1" })).not.toHaveProperty("supplierPlaces");
    expect(await read(all, "purchase.order.get", { orderId: "po-demo-1" })).toHaveProperty("supplierPlaces", [{ id: "loc-vendor", name: "Vendor Virtual Location" }]);
  });
});

describe("I-MCPS-05: no read reaches another company", () => {
  it("answers for a foreign id as for one that does not exist", async () => {
    for (const [name, field, id] of [["crm.order.get", "orderId", "so-demo-1"], ["purchase.order.get", "orderId", "po-demo-1"], ["accounting.invoice.get", "invoiceId", "inv-seed-1"]] as const) {
      const answer = (given: string) => callTool(foreign, name, { [field]: given }).then((result) => JSON.stringify(result).replace(given, "ID"));
      expect(await callTool(all, name, { [field]: id })).toHaveProperty("value");
      expect(await answer(id)).toContain("error");
      expect(await answer(id)).toBe(await answer("no-such-id"));
    }
  });

  it("gives its own rows only, also with a cursor or a filter from the other company", async () => {
    const own = async (table: string) => new Set((await test.owner.query<{ id: string }>(`SELECT id FROM ozeno.${table} WHERE company_id = $1`, [HQ.company])).rows.map(({ id }) => id));
    const theirs = new Set((await Promise.all(["parties", "opportunities", "sales_orders", "purchase_orders", "products", "invoices", "journal_entries"].map(own))).flatMap((set) => [...set]));
    for (const name of LISTS) {
      const { nextCursor } = await read<Page>(all, name, { limit: 1 });
      for (const args of [{}, ...(nextCursor === undefined ? [] : [{ cursor: nextCursor }])]) {
        for (const row of await rowsOf(name, args, foreign)) {
          expect([name, [row["id"], row["orderId"], row["productId"]].filter((id) => theirs.has(id as string))]).toEqual([name, []]);
        }
      }
    }
    expect((await rowsOf("contact.list", {}, foreign)).map((row) => row["name"])).toEqual(["Theirs"]);
    expect(await rowsOf("crm.order.list", { partyId: "party-acme" }, foreign)).toEqual([]);
    expect(await rowsOf("crm.order.list", { productId: "prod-sensor" }, foreign)).toEqual([]);
  });
});

describe("I-MCPS-06: pages", () => {
  it("give every row once, in the same order at any size", async () => {
    const totals: Readonly<Record<string, number>> = {
      "contact.list": await count("ozeno.parties WHERE company_id = $1"),
      "crm.stage.list": await count("ozeno.pipeline_stages WHERE company_id = $1"),
      "crm.opportunity.list": await count("ozeno.opportunities WHERE company_id = $1"),
      "crm.order.list": await count("ozeno.sales_orders WHERE company_id = $1"),
      "inventory.product.list": await count("ozeno.products WHERE company_id = $1"),
      // Three products in the one place that holds no other. The warehouse around it holds sensors.
      "inventory.stock.list": 4,
      "inventory.reorder.list": 2,
      "inventory.delivery.list": await count("ozeno.sales_order_lines l JOIN ozeno.sales_orders o ON o.id = l.order_id AND o.company_id = l.company_id WHERE l.company_id = $1 AND product_id IS NOT NULL AND delivered_qty < quantity AND o.status IN ('confirmed', 'invoiced')"),
      "purchase.order.list": await count("ozeno.purchase_orders WHERE company_id = $1"),
      "accounting.invoice.list": await count("ozeno.invoices WHERE company_id = $1"),
      "accounting.account.list": await count("ozeno.accounts WHERE company_id = $1"),
      "accounting.journal.list": await count("ozeno.journal_entries WHERE company_id = $1"),
      "accounting.period.list": await count("ozeno.fiscal_periods WHERE company_id = $1"),
    };
    expect(Object.keys(totals).sort()).toEqual([...LISTS].sort());
    for (const name of LISTS) {
      const whole = await walk(all, name, 100);
      expect([name, whole.length]).toEqual([name, totals[name]]);
      expect(totals[name]).toBeGreaterThan(1);
      expect(new Set(whole.map((row) => JSON.stringify(row))).size).toBe(whole.length);
      for (const limit of [1, 2, 3, whole.length]) {
        expect([name, limit, await walk(all, name, limit)]).toEqual([name, limit, whole]);
      }
    }
  });

  it("are newest first for documents, and keep their filter", async () => {
    const numbers = (await rowsOf("crm.order.list")).map((row) => Number((row["name"] as string).slice(3)));
    expect(numbers).toEqual([...numbers].sort((a, b) => b - a));
    const dates = (await rowsOf("accounting.invoice.list")).map((row) => row["issueDate"] as string);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(await walk(all, "contact.list", 1, { search: "same name" })).toHaveLength(4);
    expect(await walk(all, "accounting.invoice.list", 1, { status: "paid" })).toHaveLength(1);
  });

  it("hold 50 rows when no size is given", async () => {
    await test.owner.query("INSERT INTO ozeno.parties (tenant_id, company_id, id, kind, name) SELECT $1, $2, 'many-' || n, 'person', 'Many ' || n FROM generate_series(1, 51) n", [HQ.tenant, HQ.company]);
    const page = await read<Page>(all, "contact.list", { search: "Many" });
    expect([page.rows.length, typeof page.nextCursor]).toEqual([50, "string"]);
  });

  it("neither skip nor repeat a row when one is added meanwhile", async () => {
    const first = await read<Page>(all, "purchase.order.list", { limit: 2 });
    const before = (await rowsOf("purchase.order.list")).map((row) => row["id"]);
    await ok("purchase.order.create", { vendorPartyId: "party-vendor-1", orderDate: "2026-05-09", lines: [{ productId: "prod-bolt", quantity: "1", unitPriceMinor: "1", taxRateBps: 0 }] });
    const rest = await rowsOf("purchase.order.list", { cursor: first.nextCursor });
    expect([...first.rows, ...rest].map((row) => row["id"])).toEqual(before);
  });

  it("refuse a size out of range and a cursor that is not theirs, in plain words", async () => {
    for (const limit of [0, 101, 1.5, -1, "5"]) {
      expect(await callTool(all, "contact.list", { limit })).toEqual({ error: expect.stringContaining("limit") as unknown });
    }
    const encoded = (...position: unknown[]) => Buffer.from(JSON.stringify(position)).toString("base64url");
    const { nextCursor } = await read<Page>(all, "crm.order.list", { limit: 1 });
    const refused = { error: expect.stringContaining("This cursor is not from this list. Start again without one") as unknown };
    expect(await callTool(all, "contact.list", { cursor: nextCursor })).toEqual(refused);
    for (const cursor of ["nonsense", encoded(), encoded("invoice"), encoded("invoice", "2026-02-31", "x"), encoded("invoice", "0000-01-01", "x"), encoded("invoice", "2026-01-01'", "x"), encoded("invoice", 1, 2), encoded("invoice", "2026-01-01", "a\0b"), encoded("invoice", "2026-01-01", "x", "y")]) {
      expect([cursor, await callTool(all, "accounting.invoice.list", { cursor })]).toEqual([cursor, refused]);
    }
    for (const number of ["1; DROP TABLE x", "-1", "99999999999999999999"]) {
      expect(await callTool(all, "crm.order.list", { cursor: encoded("sales_order", number) })).toEqual(refused);
    }
  });
});

describe("I-MCPS-07: the tools are enough to propose every action", () => {
  it("finds every id by reading, and a person can approve each proposal", async () => {
    const seen = new Set<unknown>();
    const remember = (value: unknown): void => {
      if (typeof value === "object" && value !== null) {
        Object.values(value).forEach(remember);
      } else {
        seen.add(value);
      }
    };
    const look = async <T = Row>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
      const answer = await read<T>(all, name, args);
      remember(answer);
      return answer;
    };
    /** The first row of a list that fits, found by what a person would recognise. */
    const find = async (name: string, args: Record<string, unknown> = {}, fits: (row: Row) => boolean = () => true): Promise<Row> => {
      const row = (await look<Page>(name, { limit: 100, ...args })).rows.find(fits);
      expect([name, args, row === undefined ? "nothing found" : "found"]).toEqual([name, args, "found"]);
      return row!;
    };
    const contact = async (search: string) => (await find("contact.list", { search }))["id"];
    const product = async (search: string) => (await find("inventory.product.list", { search }))["id"];
    const account = async (search: string) => (await find("accounting.account.list", { search }))["id"];
    const place = async (search: string) => (await find("inventory.stock.list", { search }))["placeId"];
    const day = { entry: "2026-06-01", later: "2026-06-02" };

    /** In an order in which each finds what the ones before it made. */
    const steps: readonly (readonly [action: string, input: () => Promise<Record<string, unknown>>])[] = [
      ["crm.contact.create", async () => ({ kind: "organization", name: "Nusantara Retail" })],
      ["purchase.contact.create", async () => ({ kind: "organization", name: "Borneo Parts" })],
      ["inventory.product.create", async () => ({ sku: "HNG-1", name: "Hinge", uom: "unit", costingMethod: "fifo" })],
      ["inventory.product.update", async () => ({ productId: await product("HNG-1"), name: "Steel hinge" })],
      ["accounting.account.create", async () => ({ code: "6100", name: "Travel", type: "expense" })],
      ["accounting.account.update", async () => ({ accountId: await account("Travel"), name: "Travel and hotels" })],
      ["inventory.opening_stock.post", async () => ({ productId: await product("Steel hinge"), quantity: "20", unitCostMinor: "500", postingDate: "2026-01-01" })],
      ["inventory.reorder_rule.set", async () => ({ productId: await product("Steel hinge"), minQty: "5", targetQty: "40" })],
      ["inventory.reorder_rule.remove", async () => ({ productId: (await find("inventory.reorder.list", { search: "HNG-1" }))["productId"] })],
      ["inventory.stock.write_off", async () => ({ productId: await product("Steel hinge"), quantity: "1", writeOffDate: day.entry, reason: "Bent", sourceLocationId: (await find("inventory.stock.list", { search: "Steel hinge" }, (row) => row["onHand"] === "20"))["placeId"] })],
      ["crm.opportunity.create", async () => ({ partyId: await contact("Nusantara"), title: "Doors", expectedRevenueMinor: "900000", stageId: (await find("crm.stage.list", {}, (row) => row["category"] === "open"))["id"] })],
      ["crm.opportunity.advance", async () => ({ opportunityId: (await find("crm.opportunity.list", { search: "Doors" }))["id"], targetStageId: (await find("crm.stage.list", {}, (row) => row["name"] === "Qualified"))["id"] })],
      ["crm.order.create", async () => ({ partyId: await contact("Nusantara"), opportunityId: (await find("crm.opportunity.list", { search: "Doors" }))["id"], orderDate: day.entry, lines: [{ productId: await product("Steel hinge"), description: "Hinge", quantity: "2", unitPriceMinor: "90000", taxRateBps: 0 }] })],
      ["crm.order.confirm", async () => ({ orderId: (await find("crm.order.list", { search: "Nusantara", status: "draft" }))["id"], confirmedDate: day.entry })],
      [
        "crm.order.deliver_line",
        async () => {
          const line = await find("inventory.delivery.list", { search: "Nusantara" });
          const from = await find("inventory.stock.list", { productId: line["productId"] }, (row) => row["available"] !== "0");
          return { orderId: line["orderId"], lineNo: line["lineNo"], quantity: line["remaining"], deliveryDate: day.later, sourceLocationId: from["placeId"] };
        },
      ],
      ["crm.order.invoice_and_post", async () => ({ orderId: (await find("crm.order.list", { search: "Nusantara", status: "confirmed" }))["id"], issueDate: day.later })],
      ["crm.order.cancel", async () => ({ orderId: (await find("crm.order.list", { status: "draft" }))["id"] })],
      ["purchase.order.create", async () => ({ vendorPartyId: await contact("Borneo"), orderDate: day.entry, lines: [{ productId: await product("Steel hinge"), quantity: "10", unitPriceMinor: "500", taxRateBps: 0 }] })],
      ["purchase.order.confirm", async () => ({ orderId: (await find("purchase.order.list", { search: "Borneo" }))["id"], confirmedDate: day.entry })],
      [
        "purchase.order.receive_line",
        async () => {
          const { id, lines, supplierPlaces } = await look<{ id: string; lines: readonly Row[]; supplierPlaces: readonly Row[] }>("purchase.order.get", { orderId: (await find("purchase.order.list", { search: "Borneo" }))["id"] });
          return { orderId: id, lineId: lines[0]!["lineId"], quantity: lines[0]!["ordered"], receiveDate: day.later, vendorLocationId: supplierPlaces[0]!["id"], destLocationId: await place("Bin 1") };
        },
      ],
      [
        "purchase.order.bill_and_post",
        async () => {
          const { id, lines } = await look<{ id: string; lines: readonly Row[] }>("purchase.order.get", { orderId: (await find("purchase.order.list", { search: "Borneo" }))["id"] });
          return { orderId: id, issueDate: day.later, lines: [{ lineId: lines[0]!["lineId"], billedQty: lines[0]!["received"], billedUnitPriceMinor: (lines[0]!["unitPrice"] as { minor: string }).minor }] };
        },
      ],
      ["purchase.order.cancel", async () => ({ orderId: (await find("purchase.order.list", { status: "rfq" }))["id"] })],
      ["accounting.bill.post", async () => ({ partyId: await contact("Borneo"), issueDate: day.entry, lines: [{ description: "Advice", quantity: "1", unitPriceMinor: "7000", taxRateBps: 0, accountId: await account("Travel") }] })],
      [
        "accounting.payment.record",
        async () => {
          const bill = await find("accounting.invoice.list", { search: "Borneo", direction: "vendor_bill" }, (row) => (row["total"] as { minor: string }).minor === "7000");
          return { invoiceId: bill["id"], amountMinor: (bill["unpaid"] as { minor: string }).minor, paymentDate: day.later, accountId: (await find("accounting.account.list", { type: "asset", search: "bank" }))["id"] };
        },
      ],
      [
        "accounting.payment.reverse",
        async () => {
          const { payments } = await look<{ payments: readonly Row[] }>("accounting.invoice.get", { invoiceId: (await find("accounting.invoice.list", { search: "Borneo", status: "paid" }))["id"] });
          return { paymentId: payments[0]!["paymentId"], reversalDate: day.later };
        },
      ],
      ["accounting.invoice.void", async () => ({ invoiceId: (await find("accounting.invoice.list", { search: "Borneo", status: "posted" }, (row) => (row["total"] as { minor: string }).minor === "7000"))["id"], voidDate: day.later })],
      ["accounting.journal.post", async () => ({ entryDate: day.entry, memo: "Bank fee", lines: [{ accountId: await account("Travel"), side: "debit", amountMinor: "500" }, { accountId: await account("Operating Bank"), side: "credit", amountMinor: "500" }] })],
      ["accounting.opening_invoice.post", async () => ({ direction: "customer_invoice", partyId: await contact("Nusantara"), description: "Old invoice", issueDate: "2025-11-20", dueDate: "2025-12-20", postingDate: "2026-01-01", amountMinor: "77777" })],
    ];
    const proposes = (await all.listTools()).tools.filter((tool) => tool.description?.startsWith("Proposes: ")).map((tool) => tool.name);
    expect(steps.map(([action]) => action).sort()).toEqual([...proposes].sort());

    const idsIn = (value: unknown, key = ""): unknown[] =>
      Array.isArray(value) ? value.flatMap((item) => idsIn(item)) : typeof value === "object" && value !== null ? Object.entries(value).flatMap(([name, inner]) => idsIn(inner, name)) : key.endsWith("Id") ? [value] : [];
    for (const [action, prepare] of steps) {
      const input = await prepare();
      expect([action, idsIn(input).filter((id) => typeof id !== "string" || !seen.has(id))]).toEqual([action, []]);
      const result = await callTool(all, action, { input });
      expect([action, "error" in result ? result.error : ""]).toEqual([action, ""]);
      const { id, preview } = (result as { value: { id: string; preview: { version: number } } }).value;
      const res = await call(app, `/api/v1/proposals/${id}/approve`, { method: "POST", body: { version: preview.version }, cookie: cookies.get(HQ), ...HQ });
      expect([action, res.status, res.status === 200 ? "" : await res.text()]).toEqual([action, 200, ""]);
    }
  }, 120_000);
});

it("I-DISC-04: an agent reads an invoice with the quantity, price and discount of its order", async () => {
  const id = "4d1f5a0e-3c5b-4b0e-9a53-6a1d0c7e2b11";
  const line = { description: "Gateway", quantity: "2", unitPriceMinor: "900000", discountBps: 1000, taxRateBps: 1100 };
  await ok("crm.order.create", { id, partyId: "party-acme", orderDate: "2026-04-05", lines: [line] });
  await ok("crm.order.confirm", { orderId: id, confirmedDate: "2026-04-06" });
  await ok("crm.order.invoice_and_post", { orderId: id, issueDate: "2026-04-07" });
  const { invoiceId } = await read<{ invoiceId: string }>(all, "crm.order.get", { orderId: id });
  const invoice = await read(all, "accounting.invoice.get", { invoiceId });
  expect(invoice).toMatchObject({
    total: { minor: "1798200" },
    lines: [{ quantity: "2", unitPrice: { minor: "900000" }, discountBps: 1000, taxRateBps: 1100, net: { minor: "1620000" } }],
  });
});
