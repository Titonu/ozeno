import type { SecurityContext } from "@ozeno/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "./seed-fixture.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** Reports over HTTP and MCP, and what neither they nor the brief may do (specs/pulse-slice2.spec.md §5, §6). */

const PASSWORD = "correct horse battery";
const HQ = { tenant: DEMO_TENANT_ID, company: DEMO_COMPANY_ID };
const OTHER = { tenant: "tenant-other", company: "company-other" };
const ROLES = ["owner", "accountant", "sales", "warehouse", "viewer"] as const;
const ctx: SecurityContext = { tenantId: HQ.tenant, companyId: HQ.company, actorType: "human", actorId: "fixture" };

/** One question for each subject, with every figure it has, and the permissions it needs. */
const QUESTIONS = {
  ledger_lines: { needs: ["accounting:read"], dimensions: ["accountId"], measures: ["debit", "credit", "net", "line_count"] },
  invoices: { needs: ["accounting:read"], dimensions: ["partyId"], measures: ["grand_total", "amount_paid", "open_amount", "count"] },
  opportunities: { needs: ["crm:read"], dimensions: ["stageId"], measures: ["expected_revenue", "weighted_revenue", "count"] },
  purchase_orders: { needs: ["purchase:read", "accounting:read"], dimensions: ["vendorPartyId"], measures: ["grand_total", "count"] },
  inventory_valuation: { needs: ["accounting:read", "inventory:read"], dimensions: ["productId"], measures: ["value", "layer_count"] },
} as const;
type Subject = keyof typeof QUESTIONS;
const SUBJECTS = Object.keys(QUESTIONS) as Subject[];
const about = (dataset: Subject) => ({ dataset, dimensions: QUESTIONS[dataset].dimensions, measures: QUESTIONS[dataset].measures });

interface Report {
  readonly rows: readonly { readonly keys: Readonly<Record<string, string>>; readonly names: Readonly<Record<string, string>>; readonly values: Readonly<Record<string, unknown>> }[];
  readonly totals: readonly unknown[];
  readonly matched: number;
  readonly truncated: boolean;
}

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};

const report = (role: string, body: unknown, scope = HQ) => call(app, "/api/v1/reports", { method: "POST", body, cookie: cookies[role], ...scope });
let agents = 0;
async function agentToken(permissions: readonly string[]): Promise<string> {
  agents += 1;
  const res = await call(app, "/api/v1/agents", { method: "POST", body: { name: `Agent ${agents}`, permissions }, cookie: cookies["owner"], ...HQ });
  return ((await res.json()) as { token: string }).token;
}

/** Every row of every table, the audit log and the counters included. */
async function everything(): Promise<string> {
  const tables = await test.owner.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'ozeno' ORDER BY 1");
  const out: string[] = [];
  for (const { name } of tables.rows) {
    out.push(name, ...(await test.owner.query<{ row: string }>(`SELECT t::text AS row FROM ozeno."${name}" t ORDER BY 1`)).rows.map(({ row }) => row));
  }
  return out.join("\n");
}

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, log: () => undefined }));
  await provisionCompany(test, HQ.tenant, HQ.company, "HQ");
  await provisionCompany(test, OTHER.tenant, OTHER.company, "Other");
  for (const role of ROLES) {
    await grant(test, await createUser(test, `${role}@hq.test`, PASSWORD), HQ.tenant, HQ.company, role);
    cookies[role] = await signIn(app, `${role}@hq.test`, PASSWORD);
  }
  await grant(test, await createUser(test, "owner@other.test", PASSWORD), OTHER.tenant, OTHER.company, "owner");
  cookies["foreign"] = await signIn(app, "owner@other.test", PASSWORD);
  await seedDemoWorkspace(test.app, ctx);
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("I-PULSE-11: who gets which report", () => {
  it.each([
    ["owner", SUBJECTS],
    ["accountant", SUBJECTS],
    ["viewer", SUBJECTS],
    ["sales", ["opportunities"]],
    ["warehouse", []],
  ] as const)("%s", async (role, allowed: readonly Subject[]) => {
    for (const subject of SUBJECTS) {
      const res = await report(role, about(subject));
      expect([subject, res.status]).toEqual([subject, allowed.includes(subject) ? 200 : 403]);
      if (allowed.includes(subject)) {
        expect(((await res.json()) as Report).rows.length, subject).toBeGreaterThan(0);
      }
    }
  });

  it("an agent with any set of read permissions gets exactly its reports and figures", async () => {
    const reads = ["accounting:read", "crm:read", "inventory:read", "purchase:read"];
    for (let set = 1; set < 16; set += 1) {
      const permissions = reads.filter((_, index) => (set >> index) % 2 === 1);
      const has = (needs: readonly string[]) => needs.every((permission) => permissions.includes(permission));
      const client = await mcpClient(app, await agentToken(permissions));
      const { value } = (await callTool(client, "pulse.brief.get")) as { value: { figures: Record<string, unknown> } };
      const shown = ["cash", "stockValue", "openDeals", "openPurchaseOrders"].filter((figure) => figure in value.figures);
      expect([permissions, shown]).toEqual([
        permissions,
        [...(has(["accounting:read"]) ? ["cash"] : []), ...(has(["accounting:read", "inventory:read"]) ? ["stockValue"] : []), ...(has(["crm:read"]) ? ["openDeals"] : []), ...(has(["purchase:read"]) ? ["openPurchaseOrders"] : [])],
      ]);
      const listed = (await client.listTools()).tools.some(({ name }) => name === "pulse.report.run");
      expect([permissions, listed]).toEqual([permissions, has(["accounting:read"]) || has(["crm:read"])]);
      for (const subject of listed ? SUBJECTS : []) {
        const answer = await callTool(client, "pulse.report.run", about(subject));
        expect([permissions, subject, answer]).toEqual([permissions, subject, has(QUESTIONS[subject].needs) ? { value: expect.anything() as unknown } : { error: "Not allowed for this role" }]);
      }
    }
  }, 120_000);

  it("nobody without a session, with an agent's token or from another company", async () => {
    const question = about("invoices");
    expect((await call(app, "/api/v1/reports", { method: "POST", body: question, ...HQ })).status).toBe(401);
    const token = await agentToken(AGENT_PERMISSIONS);
    const byAgent = await app.request("/api/v1/reports", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(question) });
    expect(byAgent.status).toBe(403);
    expect((await report("foreign", question)).status).toBe(403);
    expect(await (await report("foreign", question, OTHER)).json()).toEqual({ rows: [], totals: [], matched: 0, truncated: false });
  });
});

describe("the answer", () => {
  it("has names next to ids, and is the same for an agent with amounts written out", async () => {
    const page = (await (await report("owner", about("invoices"))).json()) as Report;
    expect(Object.keys(page.rows[0]!.names)).toEqual(["partyId"]);
    expect(page.rows[0]!.values["grand_total"]).toEqual({ minorUnits: expect.stringMatching(/^\d+$/) as unknown, currency: "USD", scale: 2 });
    const tool = ((await callTool(await mcpClient(app, await agentToken(AGENT_PERMISSIONS)), "pulse.report.run", about("invoices"))) as { value: Report }).value;
    expect(tool.rows.map(({ keys, names }) => ({ keys, names }))).toEqual(page.rows.map(({ keys, names }) => ({ keys, names })));
    expect([tool.matched, tool.truncated, tool.totals.length]).toEqual([page.matched, page.truncated, page.totals.length]);
    const { minorUnits } = page.rows[0]!.values["grand_total"] as { minorUnits: string };
    expect(tool.rows[0]!.values["grand_total"]).toEqual({ amount: (Number(minorUnits) / 100).toFixed(2), currency: "USD", minor: minorUnits });
  });

  it("I-PULSE-15: a question it does not know is refused, and the field is named", async () => {
    const good = about("invoices");
    const between = (from: string, to: string) => ({ ...good, filters: [{ field: "issueDate", op: "between", from, to }] });
    for (const [question, field] of [
      [{ ...good, dataset: "users" }, ["dataset"]],
      [{ ...good, dimensions: ["password"] }, ["dimensions", 0]],
      [{ ...good, dimensions: ["accountId"] }, ["dimensions", 0]],
      [{ ...good, measures: ["sum(amount)"] }, ["measures", 0]],
      [{ ...good, measures: [] }, ["measures"]],
      [{ ...good, orderBy: { field: "1; DROP TABLE ozeno.accounts", direction: "asc" } }, ["orderBy", "field"]],
      [{ ...good, limit: 1001 }, ["limit"]],
      [{ ...good, sql: "SELECT 1" }, []],
      [between("0000-01-01", "2026-03-01"), ["filters", 0, "from"]],
      [between("2026-02-30", "2026-03-01"), ["filters", 0, "from"]],
      [between("2026-03-02", "2026-03-01"), ["filters", 0, "to"]],
    ] as const) {
      const res = await report("owner", question);
      expect([question, res.status]).toEqual([question, 400]);
      expect(await res.json()).toHaveProperty("details.0.path", field);
    }
    const harmless = await report("owner", { ...good, filters: [{ field: "partyId", op: "eq", value: "x' OR '1'='1" }] });
    expect(((await harmless.json()) as Report).matched).toBe(0);
    expect((await report("owner", { ...good, filters: [{ field: "partyId", op: "eq", value: "a\u0000b" }] })).status).toBe(400);
  });

  it("gives up after 5 seconds and says what to do, to people and agents", async () => {
    const client = await mcpClient(app, await agentToken(AGENT_PERMISSIONS));
    const owner = await test.owner.connect();
    try {
      // Nothing can read the invoices while this lasts, as if adding them up took forever.
      await owner.query("BEGIN; LOCK TABLE ozeno.invoices IN ACCESS EXCLUSIVE MODE");
      const [page, tool] = await Promise.all([report("owner", about("invoices")), callTool(client, "pulse.report.run", about("invoices"))]);
      const error = "This report took longer than 5 seconds. Choose a shorter period";
      expect([page.status, await page.json(), tool]).toEqual([422, { error }, { error }]);
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
    }
  }, 20_000);
});

it("I-PULSE-10: no brief or report changes a row, a counter or the audit log", async () => {
  const client = await mcpClient(app, await agentToken(AGENT_PERMISSIONS));
  const before = await everything();
  expect((await call(app, `/api/v1/brief?today=${new Date().toISOString().slice(0, 10)}`, { cookie: cookies["owner"], ...HQ })).status).toBe(200);
  expect(await callTool(client, "pulse.brief.get")).toHaveProperty("value");
  for (const subject of SUBJECTS) {
    expect((await report("owner", about(subject))).status).toBe(200);
    expect(await callTool(client, "pulse.report.run", about(subject))).toHaveProperty("value");
  }
  expect(await everything()).toBe(before);
});
