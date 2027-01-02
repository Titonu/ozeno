import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createMoney, verifyAuditChain, type CurrencyCode, type SecurityContext } from "@ozeno/kernel";
import {
  createProposalEngine,
  defineAction,
  defineCommand,
  executeCommand,
  fingerprint,
  loadAuditChain,
  PERMISSIONS,
  presentChanges,
  ROLE_PERMISSIONS,
  type AuthorizedContext,
  type Permission,
  type RecordedChange,
} from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, rawTx, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { confirmSalesOrderCommand, createSalesOrder, sendSalesOrderCommand } from "@ozeno/crm/pg";
import { confirmPurchaseOrderCommand, createPurchaseOrder } from "@ozeno/purchase/pg";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { advanceOpportunity } from "../../src/commands.js";
import { TABLE_RULES } from "../../src/tables.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "./seed-fixture.js";
import { call, createUser, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/proposals.spec.md §9, over HTTP and with the agent tokens real agents use. */

const PASSWORD = "correct horse battery";
const HQ = { tenant: DEMO_TENANT_ID, company: DEMO_COMPANY_ID };
const OTHER = { tenant: "tenant-other", company: "company-other" };
const ctx: SecurityContext = { tenantId: HQ.tenant, companyId: HQ.company, actorType: "human", actorId: "fixture" };
const usd = (minor: bigint) => createMoney(minor, "USD", 2);
const BEARER = "authorization";

interface Change {
  readonly table: string;
  readonly operation: string;
  readonly fields: readonly { readonly field: string; readonly before: string | null; readonly after: string | null }[];
}
interface Proposal {
  readonly id: string;
  readonly status: string;
  readonly preview: { readonly version: number; readonly hiddenChanges: number; readonly changes: readonly Change[] };
}

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
const userIds: Record<string, string> = {};
const logLines: string[] = [];
let agent: { id: string; token: string };
let created = 0;

async function request(path: string, options: { token?: string; cookie?: string | undefined; body?: unknown; headers?: Record<string, string> }): Promise<Response> {
  return app.request(path, {
    method: options.body === undefined ? "GET" : "POST",
    headers: {
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.token === undefined ? {} : { [BEARER]: `Bearer ${options.token}` }),
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

const as = (role: string, path: string, body?: unknown, scope = HQ): Promise<Response> =>
  call(app, path, { method: body === undefined ? "GET" : "POST", body, cookie: cookies[role], ...scope });

async function newAgent(permissions: readonly string[], role = "owner", scope = HQ): Promise<{ id: string; token: string }> {
  const res = await as(role, "/api/v1/agents", { name: `Agent ${++created}`, permissions }, scope);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; token: string };
}

const propose = (body: unknown, token = agent.token) => request("/api/v1/proposals", { token, body });
async function proposed(action: string, input: unknown, token = agent.token): Promise<Proposal> {
  const res = await propose({ action, input }, token);
  const body = (await res.json()) as Proposal;
  expect([res.status, body]).toEqual([201, expect.objectContaining({ status: "pending" })]);
  return body;
}
const approve = (proposal: Proposal, role = "owner", version = proposal.preview.version) =>
  as(role, `/api/v1/proposals/${proposal.id}/approve`, { version });

async function purchaseOrder(id: string, price = 12_000n): Promise<void> {
  await tx(test, ctx, async (db) => {
    await createPurchaseOrder(db, ctx, {
      id,
      vendorPartyId: "party-vendor-1",
      currency: "USD" as CurrencyCode,
      scale: 2,
      orderDate: "2026-04-06",
      lines: [{ lineId: `${id}-L1`, productId: "prod-bolt", description: "Bolt", orderedQty: "10", unitPrice: usd(price), taxRateBps: 0, accountId: "2150-stock-interim" }],
    });
    await confirmPurchaseOrderCommand(db, ctx, { orderId: id, confirmedDate: "2026-04-06" });
  });
}

async function salesOrder(id: string): Promise<void> {
  await tx(test, ctx, async (db) => {
    await createSalesOrder(db, ctx, {
      id,
      partyId: "party-acme",
      currency: "USD" as CurrencyCode,
      scale: 2,
      orderDate: "2026-04-05",
      lines: [{ description: "Work", quantity: "1", unitPrice: usd(10_000n), discountBps: 0, taxRateBps: 0, revenueAccountId: "4000-rev" }],
    });
    await sendSalesOrderCommand(db, ctx, id);
    await confirmSalesOrderCommand(db, ctx, { orderId: id, confirmedDate: "2026-04-06" });
  });
}

const receiptOf = (id: string, quantity = "1") => ({ orderId: id, lineId: `${id}-L1`, quantity, receiveDate: "2026-04-08" });

/** Every row of every table in the schema, except what a proposal is allowed to add. */
async function businessState(): Promise<string> {
  const tables = await test.owner.query<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'ozeno'
      AND tablename NOT IN ('schema_migrations', 'proposals', 'proposal_previews', 'proposal_subjects', 'audit_events') ORDER BY 1`,
  );
  const out: string[] = [];
  for (const { name } of tables.rows) {
    const rows = await test.owner.query<{ row: string }>(`SELECT t::text AS row FROM ozeno."${name}" t ORDER BY 1`);
    out.push(`${name}\n${rows.rows.map((row) => row.row).join("\n")}`);
  }
  return out.join("\n\n");
}
const chain = () => tx(test, ctx, (db) => loadAuditChain(db, ctx));

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app, log: (line: string) => logLines.push(line) }).app;
  await provisionCompany(test, HQ.tenant, HQ.company, "Ozeno HQ");
  await seedDemoWorkspace(test.app, ctx);
  for (const role of ["owner", "accountant", "sales", "warehouse", "viewer"]) {
    const id = await createUser(test, `${role}@hq.test`, PASSWORD);
    userIds[role] = id;
    await grant(test, id, HQ.tenant, HQ.company, role);
    cookies[role] = await signIn(app, `${role}@hq.test`, PASSWORD);
  }
  await provisionCompany(test, OTHER.tenant, OTHER.company, "Other Co");
  await grant(test, await createUser(test, "owner@other.test", PASSWORD), OTHER.tenant, OTHER.company, "owner");
  cookies["other"] = await signIn(app, "owner@other.test", PASSWORD);
  agent = await newAgent(AGENT_PERMISSIONS);
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("I-PROP-01: submitting changes no business data", () => {
  it("adds only the proposal and one agent event, for every action", async () => {
    await purchaseOrder("po-dry");
    await purchaseOrder("po-dry-bill");
    expect((await as("owner", "/api/v1/actions/purchase.order.receive_line", { orderId: "po-dry-bill", lineId: "po-dry-bill-L1", quantity: "2", receiveDate: "2026-04-08" })).status).toBe(200);
    await salesOrder("so-dry");
    const before = await businessState();
    const events = await chain();
    const proposals = [
      await proposed("purchase.order.receive_line", receiptOf("po-dry")),
      await proposed("purchase.order.bill_and_post", { orderId: "po-dry-bill", issueDate: "2026-04-09", lines: [{ lineId: "po-dry-bill-L1", billedQty: "1", billedUnitPriceMinor: "12000" }] }),
      await proposed("crm.order.invoice_and_post", { orderId: "so-dry", issueDate: "2026-04-07" }),
      await proposed("crm.opportunity.advance", { opportunityId: "opp-demo-1", targetStageId: "negotiation" }),
    ];
    expect(await businessState()).toBe(before);
    const added = (await chain()).slice(events.length);
    expect(added.map((event) => [event.entity, event.recordId, event.action, event.actorType, event.actorId, event.agentId])).toEqual(
      proposals.map((proposal) => ["proposal", proposal.id, "submit", "agent", agent.id, agent.id]),
    );
    expect(verifyAuditChain(await chain())).toBe(true);
  });

  it("adds nothing when the command fails or changes nothing", async () => {
    await purchaseOrder("po-fail");
    const before = [await businessState(), (await chain()).length];
    expect((await propose({ action: "purchase.order.receive_line", input: receiptOf("po-fail", "11") })).status).toBe(422);
    expect((await propose({ action: "purchase.order.receive_line", input: receiptOf("no-such-order") })).status).toBe(404);
    expect((await propose({ action: "purchase.order.receive_line", input: { orderId: "po-fail" } })).status).toBe(400);
    expect((await propose({ action: "purchase.settings.save", input: { maxPriceVarianceBps: 1, allowUnreceivedBilling: true } })).status).toBe(404);
    expect([await businessState(), (await chain()).length]).toEqual(before);
  });
});

describe("I-PROP-02: what is committed is what was approved", () => {
  it("commits each action with the approver as actor and the agent named", async () => {
    await purchaseOrder("po-ok");
    await salesOrder("so-ok");
    const receipt = await proposed("purchase.order.receive_line", receiptOf("po-ok", "3"));
    // Another posting first: the approved entry takes a later number than the dry run did.
    await purchaseOrder("po-between");
    const invoice = await proposed("crm.order.invoice_and_post", { orderId: "so-ok", issueDate: "2026-04-07" });
    const stage = await proposed("crm.opportunity.advance", { opportunityId: "opp-demo-1", targetStageId: "negotiation", probabilityBps: 4_321 });
    for (const proposal of [receipt, invoice, stage]) {
      const events = await chain();
      const res = await approve(proposal);
      expect([res.status, await res.json()]).toEqual([200, expect.objectContaining({ status: "approved" })]);
      const added = (await chain()).slice(events.length);
      expect(added.length).toBeGreaterThanOrEqual(3);
      expect(new Set(added.map((event) => `${event.actorType}|${event.actorId}|${event.agentId}`))).toEqual(new Set([`person|${userIds["owner"]}|${agent.id}`]));
      expect(added.filter((event) => event.entity === "command")).toHaveLength(1);
      const decision = added.find((event) => event.entity === "proposal");
      expect(JSON.parse(decision?.payload ?? "null")).toEqual({ version: 1, hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) as unknown });
    }
    const bill = await proposed("purchase.order.bill_and_post", { orderId: "po-ok", issueDate: "2026-04-09", lines: [{ lineId: "po-ok-L1", billedQty: "3", billedUnitPriceMinor: "12000" }] });
    expect((await approve(bill, "accountant")).status).toBe(200);
    const line = await test.owner.query("SELECT received_qty::text, billed_qty::text FROM ozeno.purchase_order_lines WHERE order_id = 'po-ok'");
    expect(line.rows).toEqual([{ received_qty: "3.000000", billed_qty: "3.000000" }]);
    const opportunity = await test.owner.query("SELECT stage_id, probability_bps, probability_source FROM ozeno.opportunities WHERE id = 'opp-demo-1' AND company_id = $1", [HQ.company]);
    expect(opportunity.rows).toEqual([{ stage_id: "negotiation", probability_bps: 4_321, probability_source: "ai_predicted" }]);
    expect(verifyAuditChain(await chain())).toBe(true);
  });

  it("commits nothing when the result would differ, shows the new preview, and then commits that one", async () => {
    await purchaseOrder("po-drift");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-drift", "2"));
    expect((await as("owner", "/api/v1/actions/purchase.order.receive_line", { orderId: "po-drift", lineId: "po-drift-L1", quantity: "1", receiveDate: "2026-04-08" })).status).toBe(200);
    const before = [await businessState(), (await chain()).length];
    const res = await approve(proposal);
    expect(res.status).toBe(409);
    const { proposal: updated } = (await res.json()) as { proposal: Proposal };
    expect([updated.status, updated.preview.version]).toEqual(["pending", 2]);
    const received = updated.preview.changes.find((change) => change.table === "purchase_order_lines")?.fields;
    expect(received).toEqual([{ field: "received_qty", before: "1.000000", after: "3.000000" }]);
    expect([await businessState(), (await chain()).length]).toEqual(before);
    // The old version can no longer be approved.
    expect((await approve(proposal)).status).toBe(409);
    expect([await businessState(), (await chain()).length]).toEqual(before);
    expect((await approve(updated)).status).toBe(200);
  });

  it("I-DISC-07: an invoice proposed before lines had a discount is shown once more, then approved", async () => {
    await salesOrder("so-old-preview");
    const input = { orderId: "so-old-preview", issueDate: "2026-04-07" };
    const proposal = await proposed("crm.order.invoice_and_post", input);
    const stored = await test.owner.query<{ changes: RecordedChange[]; hash: string }>("SELECT changes, hash FROM ozeno.proposal_previews WHERE proposal_id = $1", [proposal.id]);
    const { changes, hash } = stored.rows[0]!;
    expect(fingerprint(changes, JSON.stringify(input), TABLE_RULES)).toBe(hash);
    const old = changes.map((change) => {
      const { discount_bps: _, ...after } = change.after ?? {};
      return change.table === "invoice_lines" ? { ...change, after } : change;
    });
    expect(old).not.toEqual(changes);
    await test.owner.query("ALTER TABLE ozeno.proposal_previews DISABLE TRIGGER immutable");
    await test.owner.query("UPDATE ozeno.proposal_previews SET changes = $2, hash = $3 WHERE proposal_id = $1", [proposal.id, JSON.stringify(old), fingerprint(old, JSON.stringify(input), TABLE_RULES)]);
    await test.owner.query("ALTER TABLE ozeno.proposal_previews ENABLE TRIGGER immutable");

    const res = await approve(proposal);
    expect(res.status).toBe(409);
    const { proposal: updated } = (await res.json()) as { proposal: Proposal };
    expect(updated.preview.version).toBe(2);
    expect((await approve(updated)).status).toBe(200);
  });

  it("writes exactly the rows and values the preview showed", async () => {
    await purchaseOrder("po-exact");
    const counts = async () => {
      const out: Record<string, number> = {};
      for (const [table, rule] of Object.entries(TABLE_RULES)) {
        if (rule !== "ignored") {
          out[table] = (await test.owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ozeno."${table}"`)).rows[0]?.n ?? 0;
        }
      }
      return out;
    };
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-exact", "4"));
    const expected = await counts();
    for (const change of proposal.preview.changes.filter((item) => item.operation === "insert")) {
      expected[change.table] = (expected[change.table] ?? 0) + 1;
    }
    expect((await approve(proposal)).status).toBe(200);
    expect(await counts()).toEqual(expected);
    for (const change of proposal.preview.changes) {
      // Values that name a record made by the run, and the number, are known only now.
      const known = change.fields.filter(({ after }) => after !== null && !after.includes("new #") && after !== "assigned on approval");
      const where = known.map(({ field }, index) => `"${field}"::text = $${index + 1}`).join(" AND ");
      const found = await test.owner.query(`SELECT 1 FROM ozeno."${change.table}" WHERE ${where}`, known.map(({ after }) => after));
      expect([change.table, found.rowCount !== 0]).toEqual([change.table, true]);
    }
  });

  it("keeps the proposal pending when the command now fails", async () => {
    await purchaseOrder("po-late");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-late", "10"));
    expect((await as("owner", "/api/v1/actions/purchase.order.receive_line", { orderId: "po-late", lineId: "po-late-L1", quantity: "1", receiveDate: "2026-04-08" })).status).toBe(200);
    const before = await businessState();
    expect((await approve(proposal)).status).toBe(422);
    expect(await businessState()).toBe(before);
    expect(((await (await as("owner", `/api/v1/proposals/${proposal.id}`)).json()) as Proposal).status).toBe("pending");
    expect((await as("owner", `/api/v1/proposals/${proposal.id}/reject`, { reason: "Already received" })).status).toBe(200);
    expect((await approve(proposal)).status).toBe(409);
  });
});

/** An engine with actions the product does not have, to reach rules the four real ones keep by design. */
function engineWith(name: string, run: (db: Parameters<Parameters<typeof tx>[2]>[0], ctx: AuthorizedContext) => Promise<unknown>) {
  const command = defineCommand({ name, permissions: ["accounting:write"], input: z.object({}).strict(), run: (db, who) => run(db, who) });
  return createProposalEngine({ actions: [defineAction(command, { title: name, module: "test", subject: async () => "Test" })], tables: TABLE_RULES });
}
const agentCtx = (): AuthorizedContext => ({ ...ctx, actorType: "agent", actorId: agent.id, agentId: agent.id, permissions: new Set<Permission>(AGENT_PERMISSIONS) });
const ownerCtx = (): AuthorizedContext => ({ ...ctx, actorId: userIds["owner"] ?? "", permissions: ROLE_PERMISSIONS.owner });

describe("I-PROP-03: rules checked at commit are checked at submit", () => {
  it("refuses an unbalanced entry and stores nothing", async () => {
    const engine = engineWith("test.unbalanced", async (db, who) => {
      await db.execute(sql`INSERT INTO ozeno.journal_entries (tenant_id, company_id, id, number, entry_date, posted_at, posted_by, source_type, source_id, created_xid)
        VALUES (${who.tenantId}, ${who.companyId}, 'je-bad', 0, '2026-04-08', now(), 'x', 'test', 'bad', pg_current_xact_id())`);
      await db.execute(sql`INSERT INTO ozeno.journal_lines (tenant_id, company_id, entry_id, line_no, account_id, debit, credit, currency, amount_currency, fx_rate)
        VALUES (${who.tenantId}, ${who.companyId}, 'je-bad', 1, '4000-rev', 0, 5, 'USD', -5, 1)`);
    });
    const count = async () => (await test.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno.proposals")).rows;
    const before = [await businessState(), (await chain()).length, await count()];
    await expect(engine.submit(test.app, agentCtx(), "Agent", { action: "test.unbalanced", input: {} })).rejects.toMatchObject({ cause: expect.objectContaining({ code: "23514" }) as unknown });
    expect([await businessState(), (await chain()).length, await count()]).toEqual(before);
  });
});

describe("database conflicts", () => {
  it("re-runs the whole submission and approval, and never counts a conflict as the action failing", async () => {
    let attempts = 0;
    const flaky = engineWith("test.flaky", async (db) => {
      await db.execute(sql`INSERT INTO ozeno.parties (tenant_id, company_id, id, kind, name) VALUES (${HQ.tenant}, ${HQ.company}, 'party-flaky', 'person', 'Flaky')`);
      if (++attempts % 2 === 1) {
        await db.execute(sql`DO $$ BEGIN RAISE EXCEPTION 'conflict' USING ERRCODE = '40001'; END $$`);
      }
    });
    const { proposal } = await flaky.submit(test.app, agentCtx(), "Agent", { action: "test.flaky", input: {} });
    expect([attempts, proposal.preview.changes.length]).toEqual([2, 1]);
    expect((await flaky.approve(test.app, ownerCtx(), proposal.id, 1)).status).toBe("approved");
    expect(attempts).toBe(4);
    const stored = await test.owner.query("SELECT count(*)::int AS n FROM ozeno.proposals WHERE action = 'test.flaky'");
    expect(stored.rows).toEqual([{ n: 1 }]);
  });
});

describe("the comparison", () => {
  const party = (id: string, name: string) => async (db: Parameters<Parameters<typeof tx>[2]>[0]) => {
    await db.execute(sql`INSERT INTO ozeno.parties (tenant_id, company_id, id, kind, name) VALUES (${HQ.tenant}, ${HQ.company}, ${id}, 'person', ${name})`);
  };

  it("replaces only ids the run itself made, also inside text", async () => {
    let run = 0;
    const existing = ["0b0e7b9e-5f1c-4c3b-9a55-000000000001", "0b0e7b9e-5f1c-4c3b-9a55-000000000002"];
    const fresh = engineWith("test.fresh", async (db) => {
      const id = crypto.randomUUID();
      await party(id, `Party ${id}`)(db);
    });
    const first = await fresh.submit(test.app, agentCtx(), "Agent", { action: "test.fresh", input: {} });
    expect(JSON.stringify(first.proposal)).toContain("Party new #1");
    expect((await fresh.approve(test.app, ownerCtx(), first.proposal.id, 1)).status).toBe("approved");

    const pointing = engineWith("test.pointing", async (db) => party(crypto.randomUUID(), `See ${existing[run++]}`)(db));
    const second = await pointing.submit(test.app, agentCtx(), "Agent", { action: "test.pointing", input: {} });
    expect((await pointing.approve(test.app, ownerCtx(), second.proposal.id, 1)).status).toBe("changed");
  });

  it("sees a different existing record even when a new row shares its id", () => {
    const [one, two] = ["0b0e7b9e-5f1c-4c3b-9a55-000000000001", "0b0e7b9e-5f1c-4c3b-9a55-000000000002"] as const;
    const run = (id: string) => [
      { table: "sales_orders", before: { id, status: "confirmed" }, after: { id, status: "invoiced" } },
      { table: "invoices", before: null, after: { id, status: "posted" } },
    ];
    expect(fingerprint(run(one), "{}", TABLE_RULES)).not.toBe(fingerprint(run(two), "{}", TABLE_RULES));
  });

  it("refuses an action that changes nothing, also one that undoes itself", async () => {
    const idle = engineWith("test.idle", async () => undefined);
    await expect(idle.submit(test.app, agentCtx(), "Agent", { action: "test.idle", input: {} })).rejects.toThrow(/changes nothing/);
    const back = engineWith("test.back", async (db) => {
      await db.execute(sql`UPDATE ozeno.parties SET name = name || '!' WHERE id = 'party-acme'`);
      await db.execute(sql`UPDATE ozeno.parties SET name = rtrim(name, '!') WHERE id = 'party-acme'`);
    });
    await expect(back.submit(test.app, agentCtx(), "Agent", { action: "test.back", input: {} })).rejects.toThrow(/changes nothing/);
  });
});

describe("I-PROP-04: two approvals at once commit once", () => {
  it("approves one and refuses the other", async () => {
    await purchaseOrder("po-race");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-race"));
    const results = await Promise.all([approve(proposal), approve(proposal, "accountant"), approve(proposal, "warehouse")]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409, 409]);
    const moves = await test.owner.query("SELECT count(*)::int AS n FROM ozeno.stock_moves WHERE purchase_order_id = 'po-race'");
    expect(moves.rows).toEqual([{ n: 1 }]);
  });
});

describe("I-PROP-05: a token reaches exactly the agent routes", () => {
  it("refuses every other registered route, and writes no business row", async () => {
    await purchaseOrder("po-token");
    const own = await proposed("purchase.order.receive_line", receiptOf("po-token"));
    const allowed = new Set([
      "GET /api/v1/actions",
      "GET /api/v1/proposals",
      "GET /api/v1/proposals/:id",
      "POST /api/v1/proposals",
      "POST /api/v1/proposals/:id/withdraw",
    ]);
    const routes = new Set(app.routes.filter((route) => route.method === "GET" || route.method === "POST").map((route) => `${route.method} ${route.path}`));
    for (const route of allowed) {
      expect(routes).toContain(route);
    }
    expect(routes.size).toBeGreaterThan(25);
    const before = await businessState();
    const bodies: Record<string, unknown> = {
      "/api/v1/actions/:name": { orderId: "po-token", lineId: "po-token-L1", quantity: "1", receiveDate: "2026-04-08" },
      "/api/v1/proposals/:id/approve": { version: 1 },
      "/api/v1/agents": { name: "Child", permissions: ["crm:read"] },
    };
    const actual: string[] = [];
    for (const route of [...routes].sort()) {
      const [method, pattern] = route.split(" ") as [string, string];
      const id = pattern.includes("proposals") ? own.id : "po-token";
      const res = await request(pattern.replace(/:\w+/g, id), { token: agent.token, ...(method === "POST" ? { body: bodies[pattern] ?? {} } : {}) });
      if (res.status !== 403) {
        actual.push(route);
      }
    }
    expect(actual).toEqual([...allowed].sort());
    expect((await request("/api/v1/no-such-route", { token: agent.token })).status).toBe(403);
    expect(await businessState()).toBe(before);
  });

  it("refuses an agent in the kernel too, whatever the route says", async () => {
    await expect(executeCommand(test.app, agentCtx(), advanceOpportunity, { opportunityId: "opp-demo-1", targetStageId: "won" })).rejects.toThrow(/agent/i);
  });

  it("refuses a token with a session cookie, a wrong token, and a request that is not JSON", async () => {
    expect((await request("/api/v1/actions", { token: agent.token, cookie: cookies["owner"] })).status).toBe(400);
    expect((await request("/api/v1/actions", { token: "ozeno_agent_nope" })).status).toBe(401);
    expect((await request("/api/v1/actions", { token: (cookies["owner"] ?? "").replace("ozeno_session=", "") })).status).toBe(401);
    expect((await request("/api/v1/proposals", { token: agent.token, body: {}, headers: { "content-type": "text/plain" } })).status).toBe(403);
    expect((await request("/api/v1/actions", { token: agent.token, headers: { "x-tenant-id": OTHER.tenant, "x-company-id": OTHER.company } })).status).toBe(403);
    // Another scheme, such as a reverse proxy's Basic login, is not a token.
    expect((await request("/api/v1/auth/me", { cookie: cookies["owner"], headers: { [BEARER]: "Basic eDp5" } })).status).toBe(200);
  });

  it("a person cannot submit or withdraw, and only an owner manages agents", async () => {
    await purchaseOrder("po-person");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-person"));
    expect((await as("owner", "/api/v1/proposals", { action: "purchase.order.receive_line", input: receiptOf("po-person") })).status).toBe(403);
    expect((await as("owner", `/api/v1/proposals/${proposal.id}/withdraw`, {})).status).toBe(403);
    for (const role of ["accountant", "sales", "warehouse", "viewer"]) {
      expect((await as(role, "/api/v1/agents")).status).toBe(403);
      expect((await as(role, "/api/v1/agents", { name: "X", permissions: ["crm:read"] })).status).toBe(403);
      expect((await as(role, `/api/v1/agents/${agent.id}/revoke`, {})).status).toBe(403);
    }
  });

  it("lists each action with a JSON Schema, only for what the caller may run", async () => {
    const names = async (res: Response) => ((await res.json()) as { actions: { name: string; inputSchema: { required: string[] } }[] }).actions;
    const all = await names(await request("/api/v1/actions", { token: agent.token }));
    expect(all.map((action) => action.name)).toEqual([
      "crm.contact.create",
      "crm.opportunity.advance",
      "crm.order.invoice_and_post",
      "crm.opportunity.create",
      "crm.order.create",
      "crm.order.confirm",
      "crm.order.cancel",
      "purchase.contact.create",
      "purchase.order.create",
      "purchase.order.confirm",
      "purchase.order.cancel",
      "purchase.order.receive_line",
      "purchase.order.bill_and_post",
      "inventory.product.create",
      "inventory.product.update",
      "inventory.opening_stock.post",
      "inventory.stock.write_off",
      "inventory.reorder_rule.set",
      "inventory.reorder_rule.remove",
      "crm.order.deliver_line",
      "accounting.account.create",
      "accounting.account.update",
      "accounting.bill.post",
      "accounting.payment.record",
      "accounting.payment.reverse",
      "accounting.invoice.void",
      "accounting.journal.post",
      "accounting.opening_invoice.post",
    ]);
    expect(all.find((action) => action.name === "purchase.order.receive_line")?.inputSchema.required).toEqual(["orderId", "lineId", "quantity", "receiveDate"]);
    expect((await names(await as("warehouse", "/api/v1/actions"))).map((action) => action.name)).toEqual(["purchase.order.receive_line", "inventory.product.create", "inventory.product.update", "inventory.stock.write_off", "inventory.reorder_rule.set", "inventory.reorder_rule.remove", "crm.order.deliver_line"]);
    expect(await names(await as("viewer", "/api/v1/actions"))).toEqual([]);
  });
});

describe("I-PROP-06: an agent never has more than its creator", () => {
  it("loses access the moment the creator is demoted or removed, and only the listed permissions can be given", async () => {
    const id = await createUser(test, "second@hq.test", PASSWORD);
    await grant(test, id, HQ.tenant, HQ.company, "owner");
    cookies["second"] = await signIn(app, "second@hq.test", PASSWORD);
    const mine = await newAgent(AGENT_PERMISSIONS, "second");
    await purchaseOrder("po-demote");
    const input = receiptOf("po-demote");
    const actions = async () => ((await (await request("/api/v1/actions", { token: mine.token })).json()) as { actions: unknown[] }).actions.length;
    expect(await actions()).toBe(28);
    const role = (value: string | null) => as("owner", `/api/v1/members/${id}/role`, { role: value });
    expect((await role("sales")).status).toBe(200);
    expect((await propose({ action: "purchase.order.receive_line", input }, mine.token)).status).toBe(403);
    expect(await actions()).toBe(7);
    expect((await role("viewer")).status).toBe(200);
    expect(await actions()).toBe(0);
    expect((await role(null)).status).toBe(200);
    expect((await request("/api/v1/actions", { token: mine.token })).status).toBe(401);
  });

  it("refuses the permissions kept for people, in the API and in the database", async () => {
    const kept = PERMISSIONS.filter((permission) => !AGENT_PERMISSIONS.includes(permission as never));
    expect(kept).toEqual(["accounting:close_period", "members:manage", "company:configure"]);
    for (const permission of [...kept, "unknown:thing"]) {
      expect((await as("owner", "/api/v1/agents", { name: "X", permissions: [permission] })).status).toBe(400);
      await expect(
        test.owner.query(
          "INSERT INTO ozeno_auth.agents (tenant_id, company_id, name, created_by, permissions, token_hash) VALUES ($1, $2, 'x', $3, $4, sha256('x'))",
          [HQ.tenant, HQ.company, userIds["owner"], ["crm:read", permission]],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }
    expect((await as("owner", "/api/v1/agents", { name: "X", permissions: [] })).status).toBe(400);
  });
});

describe("I-PROP-07: a preview never shows what the reader may not see", () => {
  it("hides ledger rows and costs from a warehouse user, counts them, and still lets them approve", async () => {
    await purchaseOrder("po-hide", 98_765n);
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-hide"));
    const full = JSON.stringify(proposal);
    expect(full).toContain("987.65");
    expect(full).toContain("assigned on approval");
    expect(proposal.preview.hiddenChanges).toBe(0);
    const seen = (await (await as("warehouse", `/api/v1/proposals/${proposal.id}`)).json()) as Proposal;
    expect(JSON.stringify(seen)).not.toMatch(/987\.65|98765|unit_cost|unit_price|journal|valuation/);
    expect(seen.preview.hiddenChanges).toBe(4);
    expect(seen.preview.changes.map((change) => change.table).sort()).toEqual(["purchase_order_lines", "purchase_orders", "stock_moves"]);
    const narrow = await newAgent(["purchase:receive", "inventory:read"]);
    const own = await proposed("purchase.order.receive_line", receiptOf("po-hide"), narrow.token);
    expect(JSON.stringify(own)).not.toMatch(/987\.65|98765|unit_cost|unit_price/);
    const res = await approve(proposal, "warehouse");
    expect(res.status).toBe(200);
    expect(await res.text()).not.toMatch(/98765|987\.65/);
  });

  it("removes a cost column from a row the reader may otherwise see, and says so", async () => {
    const row = (cost: string, price: string) => ({ id: "p", tenant_id: "t", company_id: "c", name: "Bolt", standard_cost: cost, order_id: "o", line_id: "l", unit_price: price });
    for (const table of ["products", "purchase_order_lines"]) {
      const changes = [
        { table, before: row("11.110000", "22.220000"), after: { ...row("33.330000", "44.440000"), name: "Nut" } },
        { table, before: null, after: row("55.550000", "66.660000") },
      ];
      const seen = (role: "owner" | "warehouse") => presentChanges(changes, "{}", TABLE_RULES, ROLE_PERMISSIONS[role]);
      expect(JSON.stringify(seen("owner"))).toMatch(/33\.33.*55\.55|44\.44.*66\.66/);
      const hidden = table === "products" ? /11\.11|33\.33|55\.55|standard_cost/ : /22\.22|44\.44|66\.66|unit_price/;
      expect(JSON.stringify(seen("warehouse"))).not.toMatch(hidden);
      expect(seen("warehouse").changes.map((change) => change.hiddenFields)).toEqual([1, 1]);
    }
    // A table nobody wrote a rule for is shown to nobody.
    expect(presentChanges([{ table: "secrets", before: null, after: { id: "s" } }], "{}", TABLE_RULES, ROLE_PERMISSIONS.owner)).toEqual({ changes: [], hiddenChanges: 1 });
  });

  it("lists every price or cost column of a table that people without accounting can read", async () => {
    const columns = await test.owner.query<{ table: string; column: string }>(
      `SELECT table_name AS table, column_name AS column FROM information_schema.columns
        WHERE table_schema = 'ozeno' AND column_name ~ '(cost|price|value|amount|total|debit|credit|rate)' AND data_type = 'numeric'`,
    );
    const open = columns.rows.flatMap(({ table, column }) => {
      const rule = TABLE_RULES[table];
      const covered = rule === undefined || rule === "ignored" || rule.readable.join() === "accounting:read" || rule.costs?.includes(column) === true;
      return covered ? [] : [`${table}.${column}`];
    });
    // What the company charges its customers is not a cost: sales sees it on its sales orders too.
    expect(open).toEqual(["sales_order_lines.unit_price"]);
  });

  it("hides whole proposals from people who could not run the action", async () => {
    await purchaseOrder("po-unseen");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-unseen"));
    for (const role of ["sales", "viewer"]) {
      expect((await as(role, `/api/v1/proposals/${proposal.id}`)).status).toBe(404);
      expect((await approve(proposal, role)).status).toBe(404);
      expect((await as(role, `/api/v1/proposals/${proposal.id}/reject`, {})).status).toBe(404);
      expect(JSON.stringify(await (await as(role, "/api/v1/proposals")).json())).not.toContain(proposal.id);
    }
    expect(JSON.stringify(await (await as("warehouse", "/api/v1/proposals")).json())).toContain(proposal.id);
  });

  it("has a rule for every business table, keyed by its primary key", async () => {
    const keys = await test.owner.query<{ name: string; columns: string[] }>(
      `SELECT c.relname AS name, array_agg(a.attname::text ORDER BY k.n) AS columns
         FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid, unnest(i.indkey) WITH ORDINALITY AS k(attnum, n), pg_attribute a
        WHERE i.indisprimary AND c.relnamespace = 'ozeno'::regnamespace AND a.attrelid = c.oid AND a.attnum = k.attnum
          AND c.relname NOT IN ('schema_migrations', 'proposals', 'proposal_previews', 'proposal_subjects') GROUP BY c.relname`,
    );
    expect(Object.keys(TABLE_RULES).sort()).toEqual(keys.rows.map((row) => row.name).sort());
    for (const row of keys.rows) {
      const rule = TABLE_RULES[row.name];
      if (rule !== undefined && rule !== "ignored") {
        expect([row.name, ["tenant_id", "company_id", ...rule.key].sort()]).toEqual([row.name, [...row.columns].sort()]);
      }
    }
    const columns = await test.owner.query<{ name: string }>("SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = 'ozeno'");
    const known = new Set(columns.rows.map((row) => row.name));
    for (const [table, rule] of Object.entries(TABLE_RULES)) {
      for (const column of rule === "ignored" ? [] : [...(rule.costs ?? []), ...(rule.numbers ?? []), ...(rule.ignored ?? [])]) {
        expect(known).toContain(`${table}.${column}`);
      }
    }
  });
});

describe("I-PROP-08: companies are separate", () => {
  it("hides agents and proposals from another company's owner and agent", async () => {
    await purchaseOrder("po-apart");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-apart"));
    const stranger = await newAgent(AGENT_PERMISSIONS, "other", OTHER);
    for (const path of ["", "/approve", "/reject"]) {
      const body = path === "/approve" ? { version: 1 } : path === "" ? undefined : {};
      expect((await as("other", `/api/v1/proposals/${proposal.id}${path}`, body, OTHER)).status).toBe(404);
      expect((await as("other", `/api/v1/proposals/${proposal.id}${path}`, body, HQ)).status).toBe(403);
    }
    expect((await request(`/api/v1/proposals/${proposal.id}`, { token: stranger.token })).status).toBe(404);
    expect((await request(`/api/v1/proposals/${proposal.id}/withdraw`, { token: stranger.token, body: {} })).status).toBe(404);
    expect((await as("other", `/api/v1/agents/${agent.id}/revoke`, {}, OTHER)).status).toBe(404);
    expect(JSON.stringify(await (await as("other", "/api/v1/agents", undefined, OTHER)).json())).not.toContain(agent.id);
    const rows = await rawTx(test, { tenantId: OTHER.tenant, companyId: OTHER.company }, async (client) => [
      (await client.query("SELECT 1 FROM ozeno.proposals")).rowCount,
      (await client.query("SELECT 1 FROM ozeno.proposal_previews")).rowCount,
    ]);
    expect(rows).toEqual([0, 0]);
  });

  it("keeps one agent's proposals from another agent of the same company", async () => {
    await purchaseOrder("po-peer");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-peer"));
    const peer = await newAgent(AGENT_PERMISSIONS);
    expect((await request(`/api/v1/proposals/${proposal.id}`, { token: peer.token })).status).toBe(404);
    expect((await request(`/api/v1/proposals/${proposal.id}/withdraw`, { token: peer.token, body: {} })).status).toBe(404);
    expect(await (await request("/api/v1/proposals", { token: peer.token })).json()).toEqual({ proposals: [], more: false });
  });
});

describe("I-PROP-09: a revoked or expired agent is done", () => {
  it.each(["revoked", "expired"])("refuses a %s agent and its pending proposals, which can still be rejected", async (how) => {
    await purchaseOrder(`po-${how}`);
    const gone = await newAgent(AGENT_PERMISSIONS);
    const proposal = await proposed("purchase.order.receive_line", receiptOf(`po-${how}`), gone.token);
    if (how === "revoked") {
      expect((await as("owner", `/api/v1/agents/${gone.id}/revoke`, {})).status).toBe(200);
      expect((await as("owner", `/api/v1/agents/${gone.id}/revoke`, {})).status).toBe(404);
    } else {
      await test.owner.query("UPDATE ozeno_auth.agents SET expires_at = now() WHERE id = $1", [gone.id]);
    }
    expect((await request("/api/v1/actions", { token: gone.token })).status).toBe(401);
    const before = await businessState();
    expect((await approve(proposal)).status).toBe(409);
    expect(await businessState()).toBe(before);
    expect((await as("owner", `/api/v1/proposals/${proposal.id}/reject`, {})).status).toBe(200);
  });

  it("stores only the hash of a token, and shows it once", async () => {
    const one = await newAgent(["crm:read"]);
    expect(one.token).toMatch(/^ozeno_agent_[\w-]{43}$/);
    const listed = await (await as("owner", "/api/v1/agents")).text();
    expect(listed).toContain(one.id);
    expect(listed).not.toContain(one.token);
    expect(listed).not.toContain("hash");
    const row = await test.owner.query<{ row: string; days: number }>("SELECT a::text AS row, extract(day FROM expires_at - created_at)::int AS days FROM ozeno_auth.agents a WHERE id = $1", [one.id]);
    expect(row.rows[0]?.row).not.toContain(one.token.slice(12));
    expect(row.rows[0]?.days).toBe(90);
    await expect(rawTx(test, ctx, (client) => client.query("SELECT 1 FROM ozeno_auth.agents"))).rejects.toMatchObject({ code: "42501" });
  });
});

describe("life of a proposal", () => {
  it("withdraws, and then nothing can decide it again", async () => {
    await purchaseOrder("po-withdraw");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-withdraw"));
    const withdraw = () => request(`/api/v1/proposals/${proposal.id}/withdraw`, { token: agent.token, body: {} });
    expect((await withdraw()).status).toBe(200);
    expect((await chain()).at(-1)).toMatchObject({ entity: "proposal", recordId: proposal.id, action: "withdraw", actorType: "agent", actorId: agent.id });
    expect((await withdraw()).status).toBe(409);
    expect((await approve(proposal)).status).toBe(409);
    expect((await as("owner", `/api/v1/proposals/${proposal.id}/reject`, {})).status).toBe(409);
  });

  it("reads as expired after 7 days and cannot be approved", async () => {
    await purchaseOrder("po-old");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-old"));
    await test.owner.query("ALTER TABLE ozeno.proposals DISABLE TRIGGER USER");
    await test.owner.query("UPDATE ozeno.proposals SET created_at = created_at - interval '7 days', expires_at = expires_at - interval '7 days' WHERE id = $1", [proposal.id]);
    await test.owner.query("ALTER TABLE ozeno.proposals ENABLE TRIGGER USER");
    expect(((await (await as("owner", `/api/v1/proposals/${proposal.id}`)).json()) as Proposal).status).toBe("expired");
    expect((await approve(proposal)).status).toBe(409);
    expect((await as("owner", `/api/v1/proposals/${proposal.id}/reject`, {})).status).toBe(409);
  });

  it("never copies a reason to the audit chain, and limits its length", async () => {
    await purchaseOrder("po-reason");
    const body = { action: "purchase.order.receive_line", input: receiptOf("po-reason"), reason: "SECRET-WHY" };
    expect((await propose({ ...body, reason: "x".repeat(2_001) })).status).toBe(400);
    const proposal = (await (await propose(body)).json()) as Proposal;
    expect((await as("owner", `/api/v1/proposals/${proposal.id}/reject`, { reason: "SECRET-NO" })).status).toBe(200);
    expect(await (await as("owner", `/api/v1/proposals/${proposal.id}`)).json()).toMatchObject({ status: "rejected", reason: "SECRET-WHY", decisionReason: "SECRET-NO", decidedBy: userIds["owner"] });
    expect(JSON.stringify(await chain())).not.toMatch(/SECRET/);
  });

  it("returns the same proposal for the same key, and refuses the key with other input", async () => {
    await purchaseOrder("po-key");
    const body = { action: "purchase.order.receive_line", input: receiptOf("po-key"), idempotencyKey: "k-1" };
    const first = await propose(body);
    const again = await propose(body);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(((await again.json()) as Proposal).id).toBe(((await first.json()) as Proposal).id);
    expect((await propose({ ...body, input: receiptOf("po-key", "2") })).status).toBe(409);
  });

  it("runs one submission at a time per agent and caps pending ones at 50", async () => {
    const busy = await newAgent(AGENT_PERMISSIONS);
    await purchaseOrder("po-many");
    const body = { action: "purchase.order.receive_line", input: receiptOf("po-many") };
    const both = await Promise.all([propose(body, busy.token), propose(body, busy.token)]);
    expect(both.map((res) => res.status).sort()).toEqual([201, 429]);
    for (let n = 1; n < 50; n++) {
      expect((await propose(body, busy.token)).status).toBe(201);
    }
    expect((await propose(body, busy.token)).status).toBe(429);
  }, 120_000);

  it("lets the database itself refuse a changed or reopened proposal", async () => {
    await purchaseOrder("po-guard");
    const proposal = await proposed("purchase.order.receive_line", receiptOf("po-guard"));
    const run = (statement: string) => rawTx(test, ctx, (client) => client.query(statement, [proposal.id]));
    await expect(run("UPDATE ozeno.proposals SET input = '{}' WHERE id = $1")).rejects.toMatchObject({ code: "42501" });
    await expect(run("DELETE FROM ozeno.proposals WHERE id = $1")).rejects.toMatchObject({ code: "42501" });
    await expect(run("UPDATE ozeno.proposal_previews SET changes = '[]' WHERE proposal_id = $1")).rejects.toMatchObject({ code: "42501" });
    await expect(test.owner.query("UPDATE ozeno.proposals SET input = '{}' WHERE id = $1", [proposal.id])).rejects.toMatchObject({ code: "23514" });
    await expect(test.owner.query("UPDATE ozeno.proposal_previews SET changes = '[]' WHERE proposal_id = $1", [proposal.id])).rejects.toThrow();
    expect((await as("owner", `/api/v1/proposals/${proposal.id}/reject`, {})).status).toBe(200);
    await expect(run("UPDATE ozeno.proposals SET status = 'pending', decided_by = NULL, decided_at = NULL WHERE id = $1")).rejects.toMatchObject({ code: "23514" });
    await expect(
      rawTx(test, ctx, (client) => client.query("INSERT INTO ozeno.proposal_previews (tenant_id, company_id, proposal_id, version, changes, hash) VALUES ($2, $3, $1, 2, '[]', 'sha256:x')", [proposal.id, HQ.tenant, HQ.company])),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("nothing unexpected happened", () => {
  it("logged no internal error", () => {
    expect(logLines).toEqual([]);
  });
});
