import type { Client } from "@modelcontextprotocol/client";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { ROLE_PERMISSIONS, type Role } from "@ozeno/kernel/db";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/reorder-rules.spec.md §10, over HTTP and MCP: I-REORD-03 to 09. */

const PASSWORD = "correct horse battery";
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];
const HQ = { tenant: "tenant-hq", company: "company-hq" };
const OTHER = { tenant: "tenant-other", company: "company-other" };
type Scope = typeof HQ;

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
let bolt = "";
let agent: Client;

const run = (role: string, action: string, input: unknown, scope: Scope = HQ) => call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, cookie: cookies[role], ...scope });
async function ok(action: string, input: unknown, scope: Scope = HQ): Promise<Record<string, unknown>> {
  const res = await run("owner", action, input, scope);
  const body = (await res.json()) as Record<string, unknown>;
  expect([action, res.status, body["error"]]).toEqual([action, 200, undefined]);
  return body;
}
/** The stock levels of the list, or `undefined` for a role that is refused it. */
async function levels(role = "owner", scope: Scope = HQ): Promise<Record<string, unknown>[] | undefined> {
  const res = await call(app, `/api/v1/lists/stock-levels?today=${new Date().toISOString().slice(0, 10)}`, { cookie: cookies[role], ...scope });
  expect([role, res.status]).toEqual([role, ROLE_PERMISSIONS[role as Role].has("inventory:read") ? 200 : 403]);
  return ((await res.json()) as { rows?: Record<string, unknown>[] }).rows;
}

async function product(sku: string, scope: Scope = HQ): Promise<string> {
  return ((await ok("inventory.product.create", { id: randomUUID(), sku, name: `Part ${sku}`, uom: "unit", costingMethod: "fifo" }, scope))["product"] as { id: string }).id;
}

/** Everything but the proposal and audit bookkeeping. */
async function state(): Promise<string> {
  const tables = await test.owner.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'ozeno' AND tablename NOT IN ('schema_migrations', 'proposals', 'proposal_previews', 'proposal_subjects', 'audit_events') ORDER BY 1");
  const out: string[] = [];
  for (const { name } of tables.rows) {
    out.push(name, ...(await test.owner.query(`SELECT * FROM ozeno."${name}"`)).rows.map((row) => JSON.stringify(row)).sort());
  }
  return out.join("\n");
}
const ruleRows = async () => (await test.owner.query("SELECT product_id, min_qty::text, max_qty::text, multiple_qty::text, is_active FROM ozeno.reorder_rules ORDER BY 1")).rows as Record<string, unknown>[];
const proposals = async () => (await test.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno.proposals")).rows[0]!.n;

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, log: () => undefined }));
  for (const scope of [HQ, OTHER]) {
    await provisionCompany(test, scope.tenant, scope.company, scope.company);
  }
  for (const role of ROLES) {
    const id = await createUser(test, `${role}@reorder.test`, PASSWORD);
    await grant(test, id, HQ.tenant, HQ.company, role);
    await grant(test, id, OTHER.tenant, OTHER.company, role);
    cookies[role] = await signIn(app, `${role}@reorder.test`, PASSWORD);
  }
  for (const scope of [HQ, OTHER]) {
    await ok("company.setup", { firstMonth: "2026-01", warehouseCode: "MAIN", warehouseName: "Main" }, scope);
  }
  bolt = await product("BOLT");
  const res = await call(app, "/api/v1/agents", { method: "POST", body: { name: "Buyer", permissions: AGENT_PERMISSIONS }, cookie: cookies["owner"], ...HQ });
  agent = await mcpClient(app, ((await res.json()) as { token: string }).token);
});
afterAll(async () => {
  await disposeTestDatabase(test);
});

describe("stock levels", () => {
  it("I-REORD-09: refuses bad levels and names the field", async () => {
    const other = await product("OLD");
    await ok("inventory.product.update", { productId: other, isActive: false });
    const cases: readonly [object, string][] = [
      [{ productId: bolt, minQty: "-1", targetQty: "5" }, "minQty"],
      [{ productId: bolt, minQty: "5", targetQty: "4.999999" }, "targetQty"],
      [{ productId: bolt, minQty: "5", targetQty: "x" }, "targetQty"],
      [{ productId: bolt, minQty: "1", targetQty: "5", multipleQty: "0" }, "multipleQty"],
      [{ productId: other, minQty: "1", targetQty: "5" }, "productId"],
    ];
    for (const [input, field] of cases) {
      const res = await run("owner", "inventory.reorder_rule.set", input);
      // A bad shape is named by the schema, a clash with a record by the command.
      const body = (await res.json()) as { field?: string; details?: { path: string[] }[] };
      expect([input, res.status >= 400 && res.status < 500, body.field ?? body.details?.[0]?.path[0]]).toEqual([input, true, field]);
    }
    expect(await ruleRows()).toEqual([]);
  });

  it("I-REORD-03 and 07: one row per product, whatever the order of set and remove, and nothing else moves", async () => {
    const untouched = await state();
    const level = { productId: bolt, minQty: "5", targetQty: "20", multipleQty: "6" };
    await Promise.all([ok("inventory.reorder_rule.set", level), ok("inventory.reorder_rule.set", level)]);
    await ok("inventory.reorder_rule.remove", { productId: bolt });
    expect((await run("owner", "inventory.reorder_rule.remove", { productId: bolt })).status).toBe(404);
    expect(await levels()).toEqual([]);
    await ok("inventory.reorder_rule.set", { productId: bolt, minQty: "5", targetQty: "20" });
    await ok("inventory.reorder_rule.set", level);
    // Set and remove at once: whichever runs last, there is still one row.
    const both = await Promise.all([run("owner", "inventory.reorder_rule.set", level), run("owner", "inventory.reorder_rule.remove", { productId: bolt })]);
    expect(both.map((res) => res.status)).toEqual([200, 200]);
    expect(await ruleRows()).toHaveLength(1);
    await ok("inventory.reorder_rule.set", level);
    expect(await ruleRows()).toEqual([{ product_id: bolt, min_qty: "5.000000", max_qty: "20.000000", multiple_qty: "6.000000", is_active: true }]);
    expect(await levels()).toMatchObject([{ sku: "BOLT", state: "low", onHandQty: "0", expectedQty: "0", orderQty: "24" }]);
    const withoutRules = (text: string) => text.split("\n").filter((line) => !line.includes('"min_qty"')).join("\n");
    expect(withoutRules(await state())).toBe(withoutRules(untouched));
  });

  it("I-REORD-04: only inventory:write changes, and inventory:read reads", async () => {
    for (const role of ROLES) {
      const may = ROLE_PERMISSIONS[role].has("inventory:write");
      const before = await ruleRows();
      const res = await run(role, "inventory.reorder_rule.set", { productId: bolt, minQty: "5", targetQty: "20", multipleQty: "6" });
      expect([role, res.status]).toEqual([role, may ? 200 : 403]);
      if (!may) {
        expect([role, (await run(role, "inventory.reorder_rule.remove", { productId: bolt })).status]).toEqual([role, 403]);
      }
      expect(await ruleRows()).toEqual(before);
      expect([role, (await levels(role))?.length]).toEqual([role, ROLE_PERMISSIONS[role].has("inventory:read") ? 1 : undefined]);
    }
  });

  it("I-REORD-05: another company sees and changes nothing", async () => {
    expect(await levels("owner", OTHER)).toEqual([]);
    const before = await ruleRows();
    expect((await run("owner", "inventory.reorder_rule.set", { productId: bolt, minQty: "1", targetQty: "2" }, OTHER)).status).toBeGreaterThanOrEqual(400);
    expect((await run("owner", "inventory.reorder_rule.remove", { productId: bolt }, OTHER)).status).toBe(404);
    expect(await ruleRows()).toEqual(before);
  });

  it("I-REORD-08: approving a first rule for a product commits it", async () => {
    const nut = await product("NUT");
    const result = await callTool(agent, "inventory.reorder_rule.set", { input: { productId: nut, minQty: "2", targetQty: "9" } });
    const { id } = (result as { value: { id: string } }).value;
    const res = await call(app, `/api/v1/proposals/${id}/approve`, { method: "POST", body: { version: 1 }, cookie: cookies["owner"], ...HQ });
    expect([res.status, ((await res.json()) as { status?: string }).status]).toEqual([200, "approved"]);
    expect(await ruleRows()).toMatchObject(expect.arrayContaining([expect.objectContaining({ product_id: nut, max_qty: "9.000000", is_active: true })]));
    await test.owner.query("DELETE FROM ozeno.reorder_rules WHERE product_id = $1", [nut]);
  });

  it("I-REORD-06 and 08: an agent reads, proposes both, and approval commits exactly the preview", async () => {
    const read = await callTool(agent, "inventory.reorder.list", { state: "low" });
    expect(read).toMatchObject({ value: { rows: [{ code: "BOLT", minimum: "5", target: "20", multiple: "6", toOrder: "24" }] } });
    for (const [action, input, subject] of [
      ["inventory.reorder_rule.set", { productId: bolt, minQty: "8", targetQty: "30" }, "BOLT Part BOLT: minimum 8, target 30"],
      ["inventory.reorder_rule.remove", { productId: bolt }, "BOLT Part BOLT"],
    ] as const) {
      const before = await ruleRows();
      const result = await callTool(agent, action, { input });
      const proposal = (result as { value: { id: string; subject: string } }).value;
      expect(proposal).toMatchObject({ subject });
      expect(await ruleRows()).toEqual(before);
      expect(JSON.stringify([read, result])).not.toMatch(/cost|price|amount|minor/i);
      const res = await call(app, `/api/v1/proposals/${proposal.id}/approve`, { method: "POST", body: { version: 1 }, cookie: cookies["owner"], ...HQ });
      expect([action, res.status, ((await res.json()) as { status?: string }).status]).toEqual([action, 200, "approved"]);
    }
    expect(await ruleRows()).toEqual([{ product_id: bolt, min_qty: "8.000000", max_qty: "30.000000", multiple_qty: null, is_active: false }]);
    await ok("inventory.reorder_rule.set", { productId: bolt, minQty: "8", targetQty: "30" });
    const count = await proposals();
    // A proposal that would change nothing is not kept.
    expect(await callTool(agent, "inventory.reorder_rule.set", { input: { productId: bolt, minQty: "8", targetQty: "30" } })).toMatchObject({ error: expect.stringContaining("changes nothing") as unknown });
    expect(await proposals()).toBe(count);
    await ok("inventory.reorder_rule.remove", { productId: bolt });
    expect(await callTool(agent, "inventory.reorder_rule.remove", { input: { productId: bolt } })).toHaveProperty("error");
    expect(await proposals()).toBe(count);
  });
});

describe("I-REORD-10: the daily brief", () => {
  const finding = (brief: unknown) => (brief as { findings: { check: string }[]; notChecked: { check: string }[] });
  const ofStock = (brief: unknown) => [...finding(brief).findings, ...finding(brief).notChecked].filter(({ check }) => check === "stock_low");
  const brief = async (role: string) => (await call(app, "/api/v1/brief?today=" + new Date().toISOString().slice(0, 10), { cookie: cookies[role], ...HQ })).json() as Promise<unknown>;

  it("names low products to everyone who reads inventory, and says nothing when none is low", async () => {
    await ok("inventory.reorder_rule.set", { productId: bolt, minQty: "0", targetQty: "5" });
    expect(ofStock(await brief("warehouse"))).toEqual([]);
    await ok("inventory.reorder_rule.set", { productId: bolt, minQty: "3", targetQty: "5" });
    const expected = { check: "stock_low", state: "attention", low: 1, late: 0, first: [{ code: "BOLT", name: "Part BOLT", state: "low" }] };
    for (const role of ROLES) {
      expect([role, ofStock(await brief(role))]).toEqual([role, ROLE_PERMISSIONS[role].has("inventory:read") ? [expected] : []]);
    }
    const asked = (await callTool(agent, "pulse.brief.get")) as { value: unknown };
    expect(ofStock(asked.value)).toEqual([expected]);
  });

  it("is late on the same day for the page as for the brief, whatever the server's date", async () => {
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const part = await product("LATE");
    await ok("inventory.reorder_rule.set", { productId: part, minQty: "3", targetQty: "5" });
    const [supplier, order] = [randomUUID(), randomUUID()];
    await ok("purchase.contact.create", { id: supplier, kind: "organization", name: "Supplier" });
    await ok("purchase.order.create", { id: order, vendorPartyId: supplier, orderDate: day(-3), expectedDate: day(0), lines: [{ productId: part, quantity: "10", unitPriceMinor: "100", taxRateBps: 0 }] });
    await ok("purchase.order.confirm", { orderId: order, confirmedDate: day(-2) });
    const late = async (today: string) => {
      const rows = ((await (await call(app, `/api/v1/lists/stock-levels?today=${today}`, { cookie: cookies["owner"], ...HQ })).json()) as { rows: { sku: string; lateSince?: string }[] }).rows;
      const counted = ((await (await call(app, `/api/v1/brief?today=${today}`, { cookie: cookies["owner"], ...HQ })).json()) as { findings: { check: string; late?: number }[] }).findings.find(({ check }) => check === "stock_low")?.late;
      return [rows.find((row) => row.sku === "LATE")?.lateSince, counted];
    };
    expect(await late(day(0))).toEqual([undefined, 0]);
    expect(await late(day(1))).toEqual([day(0), 1]);
  });
});
