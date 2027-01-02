import { randomUUID } from "node:crypto";
import type { SecurityContext } from "@ozeno/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "./seed-fixture.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** The daily brief over HTTP and MCP (specs/pulse-slice2.spec.md §3, §6). */

const PASSWORD = "correct horse battery";
const HQ = { tenant: DEMO_TENANT_ID, company: DEMO_COMPANY_ID };
const OTHER = { tenant: "tenant-other", company: "company-other" };
const ROLES = ["owner", "accountant", "sales", "warehouse", "viewer"] as const;
const LEDGER = ["cash", "cashAfterSettling", "costOfGoodsSold", "customersOwe", "goodsNotBilled", "grossMargin", "revenue", "suppliersAreOwed"];

interface Brief {
  readonly today: string;
  readonly findings: readonly { readonly check: string }[];
  readonly notChecked: readonly unknown[];
  readonly figures: Readonly<Record<string, unknown>>;
}

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
let foreignCookie: string;

const ctx: SecurityContext = { tenantId: HQ.tenant, companyId: HQ.company, actorType: "human", actorId: "fixture" };
const dayFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const ask = (role: string, query = `?today=${dayFromNow(0)}`, scope = HQ) => call(app, `/api/v1/brief${query}`, { cookie: cookies[role], ...scope });

async function briefFor(role: string): Promise<Brief> {
  const res = await ask(role);
  expect(res.status).toBe(200);
  return (await res.json()) as Brief;
}

async function agentBrief(permissions: readonly string[]) {
  const res = await call(app, "/api/v1/agents", { method: "POST", body: { name: `Agent ${permissions.length}`, permissions }, cookie: cookies["owner"], ...HQ });
  const { token } = (await res.json()) as { token: string };
  return callTool(await mcpClient(app, token), "pulse.brief.get");
}

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, log: () => undefined }));
  await provisionCompany(test, HQ.tenant, HQ.company, "HQ");
  await provisionCompany(test, OTHER.tenant, OTHER.company, "Other");
  for (const role of ROLES) {
    const email = `${role}@hq.test`;
    await grant(test, await createUser(test, email, PASSWORD), HQ.tenant, HQ.company, role);
    cookies[role] = await signIn(app, email, PASSWORD);
  }
  await grant(test, await createUser(test, "owner@other.test", PASSWORD), OTHER.tenant, OTHER.company, "owner");
  foreignCookie = await signIn(app, "owner@other.test", PASSWORD);
  await seedDemoWorkspace(test.app, ctx);
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("who sees what", () => {
  it.each([
    ["owner", [...LEDGER, "stockValue", "openDeals", "openPurchaseOrders"]],
    ["accountant", [...LEDGER, "stockValue", "openDeals", "openPurchaseOrders"]],
    ["viewer", [...LEDGER, "stockValue", "openDeals", "openPurchaseOrders"]],
    ["sales", ["openDeals"]],
    ["warehouse", ["openPurchaseOrders"]],
  ])("%s", async (role, figures) => {
    const brief = await briefFor(role);
    expect(Object.keys(brief.figures).sort()).toEqual([...figures].sort());
    if (!figures.includes("cash")) {
      expect([brief.findings, brief.notChecked]).toEqual([[], []]);
    }
  });

  it("nobody without a session, with an agent's token or from another company", async () => {
    const today = `?today=${dayFromNow(0)}`;
    expect((await call(app, `/api/v1/brief${today}`, { ...HQ })).status).toBe(401);
    expect((await call(app, `/api/v1/brief${today}`, { cookie: foreignCookie, ...HQ })).status).toBe(403);
    const agent = await call(app, "/api/v1/agents", { method: "POST", body: { name: "Not here", permissions: AGENT_PERMISSIONS }, cookie: cookies["owner"], ...HQ });
    const { token } = (await agent.json()) as { token: string };
    expect((await app.request(`/api/v1/brief${today}`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    const other = await call(app, `/api/v1/brief${today}`, { cookie: foreignCookie, ...OTHER });
    expect(((await other.json()) as Brief).figures).toMatchObject({ cash: { unknown: expect.any(String) as unknown }, openPurchaseOrders: 0 });
  });
});

describe("I-PULSE-15: the day", () => {
  it("is the reader's own, at most one day from the server's", async () => {
    for (const offset of [-1, 0, 1]) {
      const res = await ask("owner", `?today=${dayFromNow(offset)}`);
      expect([offset, res.status, ((await res.json()) as Brief).today]).toEqual([offset, 200, dayFromNow(offset)]);
    }
    for (const query of [`?today=${dayFromNow(-2)}`, `?today=${dayFromNow(2)}`, "?today=2026-02-30", "?today=", "", `?today=${dayFromNow(0)}&from=2026-01-01`]) {
      const res = await ask("owner", query);
      expect([query, res.status]).toEqual([query, 400]);
      expect(await res.json()).toHaveProperty("details.0.path", query.includes("from") ? [] : ["today"]);
    }
  });

  it("is the server's for an agent, which cannot choose another", async () => {
    const answer = await agentBrief(AGENT_PERMISSIONS);
    expect(answer).toMatchObject({ value: { today: dayFromNow(0) } });
  });
});

describe("the agent tool", () => {
  it("gives the same brief as the page, with amounts written out", async () => {
    const page = await briefFor("owner");
    const tool = ((await agentBrief(AGENT_PERMISSIONS)) as { value: Brief }).value;
    const written = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(written);
      }
      if (typeof value !== "object" || value === null) {
        return value;
      }
      if ("minorUnits" in value) {
        const { minorUnits, currency, scale } = value as { minorUnits: string; currency: string; scale: number };
        return { amount: (Number(minorUnits) / 10 ** scale).toFixed(scale), currency, minor: minorUnits };
      }
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, written(inner)]));
    };
    expect(tool).toEqual(written(page));
  });

  it("holds no cost, stock value or ledger figure without accounting:read", async () => {
    const answer = (await agentBrief(AGENT_PERMISSIONS.filter((permission) => permission !== "accounting:read"))) as { value: Brief };
    expect(Object.keys(answer.value.figures).sort()).toEqual(["openDeals", "openPurchaseOrders"]);
    expect([answer.value.findings, answer.value.notChecked]).toEqual([[], []]);
  });
});

describe("bank or cash", () => {
  const till = randomUUID();
  const act = (action: string, input: unknown) => call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, cookie: cookies["owner"], ...HQ });
  const marked = async () => (await test.owner.query<{ id: string }>("SELECT id FROM ozeno.accounts WHERE company_id = $1 AND is_cash", [HQ.company])).rows.map(({ id }) => id).sort();

  it("is known for an asset account only, and never for receivables, input tax or stock", async () => {
    expect(await marked()).toEqual(["1010-cash"]);
    const created = await act("accounting.account.create", { id: till, code: "1050", name: "Till", type: "asset", isCash: true });
    expect([created.status, await marked()]).toEqual([200, ["1010-cash", till].sort()]);
    const expense = await act("accounting.account.create", { code: "6990", name: "Rent", type: "expense", isCash: true });
    expect([expense.status, await expense.json()]).toEqual([409, { error: expect.any(String) as unknown, field: "isCash" }]);
    for (const accountId of ["1100-ar", "1400-inventory", "4000-rev"]) {
      const res = await act("accounting.account.update", { accountId, isCash: true });
      expect([accountId, res.status, await res.json()]).toEqual([accountId, 409, { error: expect.any(String) as unknown, field: "isCash" }]);
    }
    expect((await act("accounting.account.update", { accountId: till, isCash: false })).status).toBe(200);
    expect(await marked()).toEqual(["1010-cash"]);
    await expect(test.owner.query("UPDATE ozeno.accounts SET is_cash = true WHERE id = '4000-rev'")).rejects.toThrow(/check constraint/);
  });

  it("can be proposed by an agent, and shows in the change a person approves", async () => {
    const res = await call(app, "/api/v1/agents", { method: "POST", body: { name: "Marker", permissions: ["accounting:read", "accounting:write"] }, cookie: cookies["owner"], ...HQ });
    const client = await mcpClient(app, ((await res.json()) as { token: string }).token);
    const answer = await callTool(client, "accounting.account.update", { input: { accountId: till, isCash: true } });
    expect(answer).toMatchObject({ value: { status: "pending" } });
    expect(JSON.stringify(answer)).toContain("is_cash");
    expect(await marked()).toEqual(["1010-cash"]);
  });

  it("unknown cash is never zero", async () => {
    await act("accounting.account.update", { accountId: "1010-cash", isCash: false });
    const { figures, findings, notChecked } = await briefFor("owner");
    expect(notChecked).toContainEqual({ check: "payment_account_unmarked", reason: "Mark your bank and cash accounts in Settings" });
    expect(figures).toMatchObject({ cash: { unknown: "Mark your bank and cash accounts in Settings" }, cashAfterSettling: { unknown: expect.any(String) as unknown } });
    expect(findings.map(({ check }) => check)).not.toContain("payment_account_unmarked");
  });
});
