import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { CurrencyCode, SecurityContext } from "@ozeno/kernel";
import { createMoney } from "@ozeno/kernel";
import { confirmSalesOrderCommand, createSalesOrder, sendSalesOrderCommand } from "@ozeno/crm/pg";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { authorizedRead, loadAuditChain, type AuthorizedContext } from "@ozeno/kernel/db";
import { createOzenoApp } from "../../src/app.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "./seed-fixture.js";
import { allRows, call, createUser, grant, provisionCompany, signIn, type AppHandle, everyAnswer } from "./fixtures.js";

const PASSWORD = "correct horse battery";
const HQ = { tenant: DEMO_TENANT_ID, company: DEMO_COMPANY_ID };

let test: TestDatabase;
let app: AppHandle;
let owner: string;
let ownerId: string;

const demoCtx: SecurityContext = {
  tenantId: DEMO_TENANT_ID,
  companyId: DEMO_COMPANY_ID,
  actorType: "human",
  actorId: "fixture",
};

/** An owner-scoped request: session cookie, scope headers, JSON by default. */
function api(path: string, options: { method?: "GET" | "POST"; body?: unknown; raw?: string } = {}) {
  return call(app, path, {
    method: options.method ?? "GET",
    ...(options.raw === undefined ? { body: options.body } : { body: options.raw }),
    cookie: owner,
    tenant: HQ.tenant,
    company: HQ.company,
  });
}

type Trial = { readonly totalDebits: string; readonly totalCredits: string; readonly accounts: readonly { readonly accountId: string; readonly debitTotal: string; readonly creditTotal: string }[] };

function accountTotals(trial: Trial, accountId: string): { debit: string; credit: string } {
  const row = trial.accounts.find((a) => a.accountId === accountId);
  return { debit: row?.debitTotal ?? "0", credit: row?.creditTotal ?? "0" };
}

const session = () => ({ cookie: owner, tenant: HQ.tenant, company: HQ.company });

async function trialBalance(): Promise<Trial> {
  return json<Trial>(await api("/api/v1/trial-balance"));
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app }).app;
  await provisionCompany(test, HQ.tenant, HQ.company, "Ozeno HQ");
  await seedDemoWorkspace(test.app, demoCtx);
  ownerId = await createUser(test, "founder@hq.test", PASSWORD);
  await grant(test, ownerId, HQ.tenant, HQ.company, "owner");
  owner = await signIn(app, "founder@hq.test", PASSWORD);
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("I-API-02: the page reads, a balanced trial balance and a verified audit chain", () => {
  it("returns the seeded workspace with the recorded trial balance, numbered invoices and a valid audit chain", async () => {
    const res = await api("/api/v1/workspace");
    expect(res.status).toBe(200);
    const body = await json<Record<string, unknown>>(res);
    expect(body["role"]).toBe("owner");
    expect(body["proposals"]).toBeUndefined();
    const check = await api("/api/v1/audit-log/check");
    expect(check.status).toBe(200);
    expect((await json(check))["valid"]).toBe(true);

    const trial = await trialBalance();
    expect(trial.totalDebits).toBe("3140000");
    expect(trial.totalCredits).toBe("3140000");
    expect(accountTotals(trial, "1100-ar")).toEqual({ debit: "2640000", credit: "0" });

    const invoices = await allRows<{ readonly id: string; readonly number?: string }>(app, "lists/invoices", session());
    expect(invoices.find((i) => i.id === "inv-seed-1")?.number).toBe("1");
  });
});

describe("I-API-03: CRM opportunity advance and order-to-invoice posting", () => {
  it("advances the opportunity with a stage event, and rejects client-supplied ids", async () => {
    const res = await api("/api/v1/actions/crm.opportunity.advance", { method: "POST", body: { opportunityId: "opp-demo-1", targetStageId: "negotiation" } });
    expect(res.status).toBe(200);
    const body = await json<{ opportunity: { stageId: string }; event: { toStageId: string } }>(res);
    expect(body.opportunity.stageId).toBe("negotiation");
    expect(body.event.toStageId).toBe("negotiation");

    const rejected = await api("/api/v1/actions/crm.order.invoice_and_post", { method: "POST", body: { orderId: "so-demo-1", issueDate: "2026-04-07", invoiceId: "client-chosen" } });
    expect(rejected.status).toBe(400);
  });

  it("invoices and posts the confirmed order in one step, with the exact tax-inclusive AR movement", async () => {
    const res = await api("/api/v1/actions/crm.order.invoice_and_post", { method: "POST", body: { orderId: "so-demo-1", issueDate: "2026-04-07", dueDate: "2026-05-07" } });
    expect(res.status).toBe(200);
    const body = await json<{ order: { status: string }; invoice: { status: string } }>(res);
    expect(body.order.status).toBe("invoiced");
    expect(body.invoice.status).toBe("posted");
    const trial = await trialBalance();
    expect(trial.totalDebits).toBe(trial.totalCredits);

    // 2 x 900,000 less 10% = 1,620,000 net; 11% tax = 178,200; gross 1,798,200.
    expect(accountTotals(trial, "1100-ar")).toEqual({ debit: "4438200", credit: "0" });
    expect(accountTotals(trial, "4000-rev")).toEqual({ debit: "0", credit: "4020000" });
    expect(accountTotals(trial, "2200-tax-out")).toEqual({ debit: "0", credit: "418200" });
  });

  it("I-DISC-04: the invoice shows the quantity, price and discount of the order", async () => {
    const listed = await allRows<{ readonly id: string }>(app, "lists/invoices", session());
    const invoices = await Promise.all(listed.map(async ({ id }) => json<{ lines: { description: string }[] }>(await api(`/api/v1/records/invoice/${id}`))));
    const line = invoices.flatMap((invoice) => invoice.lines).find(({ description }) => description === "IoT Telemetry Gateway Pack");
    expect(line).toMatchObject({ quantity: "2", unitPrice: { minorUnits: "900000" }, discountBps: 1000, taxRateBps: 1100, net: { minorUnits: "1620000" } });
  });
});

describe("I-API-04: purchase receipt, three-way match and stock interim clearing", () => {
  it("receives the PO line into stock, blocks an overpriced bill with 422, then clears stock interim on a matched bill", async () => {
    const received = await api("/api/v1/actions/purchase.order.receive_line", { method: "POST", body: { orderId: "po-demo-1", lineId: "po-line-1", quantity: "10", receiveDate: "2026-04-08" } });
    expect(received.status).toBe(200);
    const receipt = await json<{ move: { quantity: string }; entry?: unknown }>(received);
    expect(receipt.move.quantity).toBe("10");
    expect(receipt.entry).toBeDefined();
    expect(accountTotals(await trialBalance(), "1400-inventory")).toEqual({ debit: "370000", credit: "0" });

    const overpriced = await api("/api/v1/actions/purchase.order.bill_and_post", {
      method: "POST",
      body: { orderId: "po-demo-1", issueDate: "2026-04-09", lines: [{ lineId: "po-line-1", billedQty: "10", billedUnitPriceMinor: "99999" }] },
    });
    expect(overpriced.status).toBe(422);
    const drafts = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.invoices WHERE status = 'draft'");
    expect(drafts.rows[0]?.n).toBe("0");

    const matched = await api("/api/v1/actions/purchase.order.bill_and_post", {
      method: "POST",
      body: { orderId: "po-demo-1", issueDate: "2026-04-09", lines: [{ lineId: "po-line-1", billedQty: "10", billedUnitPriceMinor: "12000" }] },
    });
    expect(matched.status).toBe(200);
    const bill = await json<{ order: { status: string }; bill: { status: string } }>(matched);
    expect(bill.bill.status).toBe("posted");
    expect(bill.order.status).toBe("billed");
    expect(accountTotals(await trialBalance(), "2150-stock-interim")).toEqual({ debit: "370000", credit: "370000" });
  });
});

describe("I-API-06: health", () => {
  it("reports postgres health without a session", async () => {
    const health = await json<Record<string, unknown>>(await call(app, "/api/v1/health"));
    expect(health).toMatchObject({ status: "ok", postgres: "ok", persistence: "postgres" });
    // The old tool list is gone (specs/mcp-server.spec.md §7).
    expect(health).not.toHaveProperty("mcpToolCount");
    expect((await call(app, "/api/v1/mcp/tools", { cookie: owner })).status).toBe(404);
  });
});

describe("hardening", () => {
  it("maps malformed JSON to 400 and whitespace-only fields to 400", async () => {
    const malformed = await api("/api/v1/actions/crm.opportunity.advance", { method: "POST", raw: "{not json" });
    expect(malformed.status).toBe(400);
    expect(await json(malformed)).toEqual({ error: "Invalid JSON request body" });
    expect((await api("/api/v1/actions/crm.opportunity.advance", { method: "POST", body: { opportunityId: "opp-demo-1", targetStageId: "   " } })).status).toBe(400);
  });

  it("records the signed-in user's id as the audit actor", async () => {
    const res = await api("/api/v1/actions/crm.opportunity.advance", { method: "POST", body: { opportunityId: "opp-demo-1", targetStageId: "proposal" } });
    expect(res.status).toBe(200);
    const chain = await tx(test, demoCtx, (db) => loadAuditChain(db, demoCtx));
    expect(chain[chain.length - 1]?.actorId).toBe(ownerId);
  });

  it("refuses a request without a company header even with a valid session", async () => {
    const res = await call(app, "/api/v1/workspace", { cookie: owner, tenant: HQ.tenant });
    expect(res.status).toBe(400);
  });
});

describe("composite actions are atomic and safe under concurrency", () => {
  async function confirmedOrder(id: string, unitMinor: bigint): Promise<void> {
    await tx(test, demoCtx, async (db) => {
      await createSalesOrder(db, demoCtx, {
        id,
        partyId: "party-acme",
        currency: "USD" as CurrencyCode,
        scale: 2,
        orderDate: "2026-04-05",
        lines: [{ description: id, quantity: "1", unitPrice: createMoney(unitMinor, "USD", 2), discountBps: 0, taxRateBps: 0, revenueAccountId: "4000-rev" }],
      });
      await sendSalesOrderCommand(db, demoCtx, id);
      await confirmSalesOrderCommand(db, demoCtx, { orderId: id, confirmedDate: "2026-04-06" });
    });
  }

  it("a failed invoice-and-post leaves the order confirmed and no draft invoice behind", async () => {
    await confirmedOrder("so-atomic", 100_000n);
    const res = await api("/api/v1/actions/crm.order.invoice_and_post", { method: "POST", body: { orderId: "so-atomic", issueDate: "2028-01-05" } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);

    const order = await json<{ status: string }>(await api("/api/v1/records/sales_order/so-atomic"));
    expect(order.status).toBe("confirmed");
    const invoices = await allRows<{ readonly status: string }>(app, "lists/invoices", session());
    expect(invoices.filter((i) => i.status === "draft")).toHaveLength(0);
  });

  it("two concurrent invoicings of one order produce exactly one invoice", async () => {
    await confirmedOrder("so-race", 50_000n);
    const [first, second] = await Promise.all([
      api("/api/v1/actions/crm.order.invoice_and_post", { method: "POST", body: { orderId: "so-race", issueDate: "2026-04-10" } }),
      api("/api/v1/actions/crm.order.invoice_and_post", { method: "POST", body: { orderId: "so-race", issueDate: "2026-04-10" } }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const drafts = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.invoices WHERE status = 'draft'");
    expect(drafts.rows[0]?.n).toBe("0");
    const linked = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.sales_orders WHERE id = 'so-race' AND invoice_id IS NOT NULL");
    expect(linked.rows[0]?.n).toBe("1");
  });
});

describe("reads do not write", () => {
  it("the page reads leave the audit log and the ledger unchanged", async () => {
    const counts = () =>
      test.owner.query<{ a: string; e: string }>(
        "SELECT (SELECT count(*) FROM ozeno.audit_events)::text AS a, (SELECT count(*) FROM ozeno.journal_entries)::text AS e",
      );
    const before = await counts();
    expect((await everyAnswer(app, session())).filter(({ status }) => status !== 200)).toEqual([]);
    expect((await counts()).rows[0]).toEqual(before.rows[0]);
  });

  it("the read-only snapshot refuses a write at the database", async () => {
    const ctx: AuthorizedContext = {
      tenantId: HQ.tenant,
      companyId: HQ.company,
      actorType: "human",
      actorId: ownerId,
      permissions: new Set(["crm:read"]),
    };
    const error: unknown = await authorizedRead(test.app, ctx, ["crm:read"], "any", (db) =>
      db.execute(sql`UPDATE ozeno.posting_settings SET ar_account_id = ar_account_id`),
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as { cause?: { message?: string } }).cause?.message).toMatch(/read-only transaction/);
  });
});
