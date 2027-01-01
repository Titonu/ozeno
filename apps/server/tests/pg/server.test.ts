import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { CurrencyCode, SecurityContext } from "@ozeno/kernel";
import { createMoney } from "@ozeno/kernel";
import { createSalesOrder, confirmSalesOrderCommand, sendSalesOrderCommand } from "@ozeno/crm/pg";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { loadAuditChain, withCompanyRead } from "@ozeno/kernel/db";
import { createOzenoApp } from "../../src/app.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "../../src/seed.js";

let test: TestDatabase;
let app: ReturnType<typeof createOzenoApp>["app"];

const demo = { "x-tenant-id": DEMO_TENANT_ID, "x-company-id": DEMO_COMPANY_ID, "x-actor-id": "tester" };

const demoCtx: SecurityContext = {
  tenantId: DEMO_TENANT_ID,
  companyId: DEMO_COMPANY_ID,
  actorType: "human",
  actorId: "system-seed",
  grantedPermissions: new Map(),
};

async function call(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = demo): Promise<Response> {
  return app.request(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

type Trial = { readonly totalDebits: string; readonly totalCredits: string; readonly accounts: readonly { readonly accountId: string; readonly debitTotal: string; readonly creditTotal: string }[] };

function accountTotals(trial: Trial, accountId: string): { debit: string; credit: string } {
  const row = trial.accounts.find((a) => a.accountId === accountId);
  return { debit: row?.debitTotal ?? "0", credit: row?.creditTotal ?? "0" };
}

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app }).app;
  await seedDemoWorkspace(test.app, demoCtx);
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

describe("I-API-01: tenant and company scope gate", () => {
  it("answers 400 for missing or blank scope headers and 403 for an unprovisioned company", async () => {
    expect((await call("GET", "/api/v1/dashboard", undefined, {})).status).toBe(400);
    expect((await call("GET", "/api/v1/dashboard", undefined, { "x-tenant-id": "   ", "x-company-id": DEMO_COMPANY_ID })).status).toBe(400);
    expect((await call("GET", "/api/v1/dashboard", undefined, { "x-tenant-id": "bad id", "x-company-id": DEMO_COMPANY_ID })).status).toBe(400);
    expect((await call("GET", "/api/v1/dashboard", undefined, { "x-tenant-id": DEMO_TENANT_ID, "x-company-id": "company-other" })).status).toBe(403);
    expect((await call("GET", "/api/v1/dashboard", undefined, { "x-tenant-id": "tenant-other", "x-company-id": DEMO_COMPANY_ID })).status).toBe(403);
  });

  it("returns 403 from every action for a company that is not provisioned, without writing anything", async () => {
    const before = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.audit_events");
    const res = await call("POST", "/api/v1/crm/opportunities/opp-demo-1/advance", { targetStageId: "qualified" }, { "x-tenant-id": "tenant-nobody", "x-company-id": "company-nobody" });
    expect(res.status).toBe(403);
    const after = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.audit_events");
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });
});

describe("I-API-02: dashboard snapshot, balanced trial balance and verified audit chain", () => {
  it("returns the seeded workspace with the recorded trial balance, numbered invoices and a valid audit chain", async () => {
    const res = await call("GET", "/api/v1/dashboard");
    expect(res.status).toBe(200);
    const body = await json<Record<string, unknown>>(res);
    expect(body["proposals"]).toBeUndefined();
    expect(body["auditChainValid"]).toBe(true);
    expect(body["mcpToolCount"]).toBe(24);

    const trial = body["trialBalance"] as Trial;
    expect(trial.totalDebits).toBe("3140000");
    expect(trial.totalCredits).toBe("3140000");
    expect(accountTotals(trial, "1100-ar")).toEqual({ debit: "2640000", credit: "0" });

    const invoices = body["invoices"] as readonly { readonly id: string; readonly number?: string }[];
    expect(invoices.find((i) => i.id === "inv-seed-1")?.number).toBe("1");
  });
});

describe("I-API-03: CRM opportunity advance and order-to-invoice posting", () => {
  it("advances the opportunity with a stage event, and rejects client-supplied ids", async () => {
    const res = await call("POST", "/api/v1/crm/opportunities/opp-demo-1/advance", { targetStageId: "negotiation" });
    expect(res.status).toBe(200);
    const body = await json<{ opportunity: { stageId: string }; event: { toStageId: string } }>(res);
    expect(body.opportunity.stageId).toBe("negotiation");
    expect(body.event.toStageId).toBe("negotiation");

    const rejected = await call("POST", "/api/v1/crm/orders/so-demo-1/invoice", { issueDate: "2026-04-07", invoiceId: "client-chosen" });
    expect(rejected.status).toBe(400);
  });

  it("invoices and posts the confirmed order in one step, with the exact tax-inclusive AR movement", async () => {
    const res = await call("POST", "/api/v1/crm/orders/so-demo-1/invoice", { issueDate: "2026-04-07", dueDate: "2026-05-07" });
    expect(res.status).toBe(200);
    const body = await json<{ order: { status: string }; invoice: { status: string; postedEntryId?: string }; trialBalance: Trial; auditChainValid: boolean }>(res);
    expect(body.order.status).toBe("invoiced");
    expect(body.invoice.status).toBe("posted");
    expect(body.auditChainValid).toBe(true);
    expect(body.trialBalance.totalDebits).toBe(body.trialBalance.totalCredits);

    // 2 x 900,000 less 10% = 1,620,000 net; 11% tax = 178,200; gross 1,798,200.
    expect(accountTotals(body.trialBalance, "1100-ar")).toEqual({ debit: "4438200", credit: "0" });
    expect(accountTotals(body.trialBalance, "4000-rev")).toEqual({ debit: "0", credit: "4020000" });
    expect(accountTotals(body.trialBalance, "2200-tax-out")).toEqual({ debit: "0", credit: "418200" });
  });
});

describe("I-API-04: purchase receipt, three-way match and stock interim clearing", () => {
  it("receives the PO line into stock, blocks an overpriced bill with 422, then clears stock interim on a matched bill", async () => {
    const received = await call("POST", "/api/v1/purchase/orders/po-demo-1/receive", { lineId: "po-line-1", quantity: "10", receiveDate: "2026-04-08" });
    expect(received.status).toBe(200);
    const receipt = await json<{ move: { quantity: string }; entry?: unknown; trialBalance: Trial }>(received);
    expect(receipt.move.quantity).toBe("10");
    expect(receipt.entry).toBeDefined();
    expect(accountTotals(receipt.trialBalance, "1400-inventory")).toEqual({ debit: "370000", credit: "0" });

    const overpriced = await call("POST", "/api/v1/purchase/orders/po-demo-1/bill", {
      issueDate: "2026-04-09",
      maxPriceVarianceBps: 0,
      lines: [{ lineId: "po-line-1", billedQty: "10", billedUnitPriceMinor: "99999" }],
    });
    expect(overpriced.status).toBe(422);
    const draftsAfterRefusal = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.invoices WHERE status = 'draft'");
    expect(draftsAfterRefusal.rows[0]?.n).toBe("0");

    const matched = await call("POST", "/api/v1/purchase/orders/po-demo-1/bill", {
      issueDate: "2026-04-09",
      maxPriceVarianceBps: 0,
      lines: [{ lineId: "po-line-1", billedQty: "10", billedUnitPriceMinor: "12000" }],
    });
    expect(matched.status).toBe(200);
    const bill = await json<{ order: { status: string }; bill: { status: string }; trialBalance: Trial }>(matched);
    expect(bill.bill.status).toBe("posted");
    expect(bill.order.status).toBe("billed");
    expect(accountTotals(bill.trialBalance, "2150-stock-interim")).toEqual({ debit: "370000", credit: "370000" });
  });
});

describe("I-API-06: health and compiled MCP tools", () => {
  it("reports postgres health and the 24 compiled MCP tools across six Zenblocks", async () => {
    const health = await json<{ status: string; postgres: string; persistence: string; mcpToolCount: number }>(await call("GET", "/api/v1/health", undefined, {}));
    expect(health).toMatchObject({ status: "ok", postgres: "ok", persistence: "postgres", mcpToolCount: 24 });
    const tools = await json<{ count: number }>(await call("GET", "/api/v1/mcp/tools", undefined, {}));
    expect(tools.count).toBe(24);
  });
});

describe("hardening", () => {
  it("maps malformed JSON to 400 and whitespace-only fields to 400", async () => {
    const malformed = await call("POST", "/api/v1/crm/opportunities/opp-demo-1/advance", "{not json");
    expect(malformed.status).toBe(400);
    expect(await json(malformed)).toEqual({ error: "Invalid JSON request body" });
    expect((await call("POST", "/api/v1/crm/opportunities/opp-demo-1/advance", { targetStageId: "   " })).status).toBe(400);
  });

  it("falls back to api-user for a blank X-Actor-Id", async () => {
    const res = await call("POST", "/api/v1/crm/opportunities/opp-demo-1/advance", { targetStageId: "proposal" }, { ...demo, "x-actor-id": "   " });
    expect(res.status).toBe(200);
    const chain = await tx(test, demoCtx, (db) => loadAuditChain(db, demoCtx));
    expect(chain[chain.length - 1]?.actorId).toBe("api-user");
  });
});

describe("composite actions are atomic and safe under concurrency", () => {
  it("a failed invoice-and-post leaves the order confirmed and no draft invoice behind", async () => {
    await tx(test, demoCtx, async (db) => {
      await createSalesOrder(db, demoCtx, {
        id: "so-atomic",
        partyId: "party-acme",
        currency: "USD" as CurrencyCode,
        scale: 2,
        orderDate: "2026-04-05",
        lines: [{ description: "Atomic", quantity: "1", unitPrice: createMoney(100_000n, "USD" as CurrencyCode, 2), discountBps: 0, taxRateBps: 0, revenueAccountId: "4000-rev" }],
      });
      await sendSalesOrderCommand(db, demoCtx, "so-atomic");
      await confirmSalesOrderCommand(db, demoCtx, { orderId: "so-atomic", confirmedDate: "2026-04-06" });
    });
    const res = await call("POST", "/api/v1/crm/orders/so-atomic/invoice", { issueDate: "2027-01-05" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);

    const order = await call("GET", "/api/v1/dashboard");
    const body = await json<{ salesOrders: readonly { id: string; status: string }[]; invoices: readonly { status: string }[] }>(order);
    expect(body.salesOrders.find((o) => o.id === "so-atomic")?.status).toBe("confirmed");
    expect(body.invoices.filter((i) => i.status === "draft")).toHaveLength(0);
  });

  it("two concurrent invoicings of one order produce exactly one invoice", async () => {
    await tx(test, demoCtx, async (db) => {
      await createSalesOrder(db, demoCtx, {
        id: "so-race",
        partyId: "party-acme",
        currency: "USD" as CurrencyCode,
        scale: 2,
        orderDate: "2026-04-05",
        lines: [{ description: "Race", quantity: "1", unitPrice: createMoney(50_000n, "USD" as CurrencyCode, 2), discountBps: 0, taxRateBps: 0, revenueAccountId: "4000-rev" }],
      });
      await sendSalesOrderCommand(db, demoCtx, "so-race");
      await confirmSalesOrderCommand(db, demoCtx, { orderId: "so-race", confirmedDate: "2026-04-06" });
    });
    const [first, second] = await Promise.all([
      call("POST", "/api/v1/crm/orders/so-race/invoice", { issueDate: "2026-04-10" }),
      call("POST", "/api/v1/crm/orders/so-race/invoice", { issueDate: "2026-04-10" }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const drafts = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.invoices WHERE status = 'draft'");
    expect(drafts.rows[0]?.n).toBe("0");
    const linked = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.sales_orders WHERE id = 'so-race' AND invoice_id IS NOT NULL");
    expect(linked.rows[0]?.n).toBe("1");
  });
});

describe("reads do not write", () => {
  it("a dashboard read leaves the audit log and the ledger unchanged", async () => {
    const before = await test.owner.query<{ a: string; e: string }>(
      "SELECT (SELECT count(*) FROM ozeno.audit_events)::text AS a, (SELECT count(*) FROM ozeno.journal_entries)::text AS e",
    );
    expect((await call("GET", "/api/v1/dashboard")).status).toBe(200);
    const after = await test.owner.query<{ a: string; e: string }>(
      "SELECT (SELECT count(*) FROM ozeno.audit_events)::text AS a, (SELECT count(*) FROM ozeno.journal_entries)::text AS e",
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it("the read-only snapshot refuses a write at the database", async () => {
    const error: unknown = await withCompanyRead(test.app, demoCtx, (db) =>
      db.execute(sql`UPDATE ozeno.posting_settings SET ar_account_id = ar_account_id`),
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as { cause?: { message?: string } }).cause?.message).toMatch(/read-only transaction/);
  });
});
