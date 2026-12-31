import { env } from "node:process";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenantTransaction, type SecurityContext } from "@ozeno/kernel";
import {
  createOzenoApp,
  createSeededWorkspaceState,
  initServerPgSchema,
  PgWorkspaceStore,
} from "../src/index.js";

const TENANT_A_CTX: SecurityContext = {
  tenantId: "tenant-a",
  companyId: "company-a",
  actorType: "human",
  actorId: "founder-a",
  grantedPermissions: new Map(),
};

const TENANT_A_CO_B_CTX: SecurityContext = {
  tenantId: "tenant-a",
  companyId: "company-b",
  actorType: "human",
  actorId: "founder-ab",
  grantedPermissions: new Map(),
};

const TENANT_B_CTX: SecurityContext = {
  tenantId: "tenant-b",
  companyId: "company-b",
  actorType: "human",
  actorId: "founder-b",
  grantedPermissions: new Map(),
};

const HEADERS_A = {
  "content-type": "application/json",
  "x-tenant-id": "tenant-a",
  "x-company-id": "company-a",
  "x-actor-id": "founder-a",
};

const HEADERS_A_CO_B = {
  "content-type": "application/json",
  "x-tenant-id": "tenant-a",
  "x-company-id": "company-b",
  "x-actor-id": "founder-ab",
};

const HEADERS_B = {
  "content-type": "application/json",
  "x-tenant-id": "tenant-b",
  "x-company-id": "company-b",
  "x-actor-id": "founder-b",
};

describe("PostgreSQL 17 Server Persistence, RLS & SAVEPOINT Integration", () => {
  let pool: Pool;

  beforeAll(async () => {
    const databaseUrl = env["DATABASE_URL"];
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required for server-pg tests (run `docker compose -f docker-compose.dev.yml up -d`).",
      );
    }
    pool = new Pool({ connectionString: databaseUrl });
    await initServerPgSchema(pool);
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE workspace_snapshots, kernel_journal_lines, kernel_journal_entries, kernel_agent_proposals, kernel_records RESTART IDENTITY CASCADE",
    );
  });

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
  });

  it("I-PG-API-01: enforces strict multi-tenant & cross-company RLS isolation across snapshots, ledger, and proposals", async () => {
    const store = new PgWorkspaceStore(pool);
    // Concurrent cold-start seeding for same (tenant_id, company_id) must be idempotent
    const [seedA1, seedA2] = await Promise.all([
      store.seedIfMissing(TENANT_A_CTX, createSeededWorkspaceState),
      store.seedIfMissing(TENANT_A_CTX, createSeededWorkspaceState),
    ]);
    expect(seedA1.tenantId).toBe("tenant-a");
    expect(seedA2.tenantId).toBe("tenant-a");
    await store.seedIfMissing(TENANT_A_CO_B_CTX, createSeededWorkspaceState);
    await store.seedIfMissing(TENANT_B_CTX, createSeededWorkspaceState);

    const { app } = createOzenoApp({ store });

    // Mutate CRM, Accounting (SO->Invoice), Purchase (Receive + 3-Way Match), and AI Proposal in Tenant A / Company A
    expect(
      (
        await app.request("/api/v1/crm/opportunities/opp-demo-1/advance", {
          method: "POST",
          headers: HEADERS_A,
          body: JSON.stringify({ targetStageId: "negotiation", probabilityBps: 8500 }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request("/api/v1/crm/orders/so-demo-1/invoice", {
          method: "POST",
          headers: HEADERS_A,
          body: JSON.stringify({ invoiceId: "inv-a-only", issueDate: "2026-04-12" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request("/api/v1/purchase/orders/po-demo-1/receive", {
          method: "POST",
          headers: HEADERS_A,
          body: JSON.stringify({ lineId: "po-line-1", quantity: "10", receiveDate: "2026-04-10" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request("/api/v1/purchase/orders/po-demo-1/bill", {
          method: "POST",
          headers: HEADERS_A,
          body: JSON.stringify({
            billId: "bill-a-only",
            issueDate: "2026-04-11",
            maxPriceVarianceBps: 0,
            lines: [{ lineId: "po-line-1", billedQty: "10", billedUnitPriceMinor: "12000" }],
          }),
        })
      ).status,
    ).toBe(200);

    const propARes = await app.request("/api/v1/agents/proposals", {
      method: "POST",
      headers: HEADERS_A,
      body: JSON.stringify({
        domain: "inventory",
        title: "Tenant A confidential proposal",
        mode: "copilot",
        actorId: "agent-a",
        before: { onHand: "25" },
        after: { onHand: "24" },
      }),
    });
    expect(propARes.status).toBe(201);
    const propAId = ((await propARes.json()) as { id: string }).id;

    // Cross-company (tenant-a/company-b) AND cross-tenant (tenant-b/company-b) must see ZERO leakage
    for (const otherHeaders of [HEADERS_A_CO_B, HEADERS_B]) {
      const dashOther = await app.request("/api/v1/dashboard", { headers: otherHeaders });
      expect(dashOther.status).toBe(200);
      const bodyOther = (await dashOther.json()) as {
        opportunities: Array<{ stageId: string; probabilityBps: number }>;
        invoices: Array<{ id: string }>;
        purchaseOrders: Array<{ status: string }>;
        proposals: Array<{ id: string }>;
      };
      expect(bodyOther.opportunities[0]?.stageId).toBe("proposal");
      expect(bodyOther.opportunities[0]?.probabilityBps).toBe(5000);
      expect(bodyOther.invoices.map((i) => i.id)).not.toContain("inv-a-only");
      expect(bodyOther.invoices.map((i) => i.id)).not.toContain("bill-a-only");
      expect(bodyOther.purchaseOrders[0]?.status).toBe("confirmed");
      expect(bodyOther.proposals.map((p) => p.id)).not.toContain(propAId);

      // Cross-tenant/cross-company proposal approval attack must fail with 404
      const hijackRes = await app.request(`/api/v1/agents/proposals/${propAId}/approve`, {
        method: "POST",
        headers: otherHeaders,
        body: JSON.stringify({ approverId: "attacker" }),
      });
      expect(hijackRes.status).toBe(404);
    }

    // Tenant A's proposal must still be pending / zenith_indigo after hijack attempts
    const dashAAfter = (await (
      await app.request("/api/v1/dashboard", { headers: HEADERS_A })
    ).json()) as {
      proposals: Array<{ id: string; proposal: { status: string; epistemicState: string } }>;
    };
    const propA = dashAAfter.proposals.find((p) => p.id === propAId);
    expect(propA?.proposal.status).toBe("pending");
    expect(propA?.proposal.epistemicState).toBe("zenith_indigo");

    // Direct SQL FORCE RLS verification on workspace_snapshots & ledger tables under ozeno_app
    await withTenantTransaction(pool, TENANT_B_CTX, async (client) => {
      const snaps = await client.query<{ tenant_id: string; company_id: string }>(
        "SELECT tenant_id, company_id FROM workspace_snapshots",
      );
      expect(snaps.rows).toEqual([{ tenant_id: "tenant-b", company_id: "company-b" }]);

      const upd = await client.query(
        "UPDATE workspace_snapshots SET version = 999 WHERE tenant_id = 'tenant-a' AND company_id = 'company-a'",
      );
      expect(upd.rowCount).toBe(0);

      const entries = await client.query<{ id: string }>("SELECT id FROM kernel_journal_entries");
      expect(entries.rows.map((r) => r.id)).not.toContain("je-inv-a-only");
      expect(entries.rows.map((r) => r.id)).not.toContain("je-bill-a-only");

      const props = await client.query<{ id: string }>("SELECT id FROM kernel_agent_proposals");
      expect(props.rows.map((r) => r.id)).not.toContain(propAId);
    });

    await expect(
      withTenantTransaction(pool, TENANT_B_CTX, async (client) => {
        await client.query(
          "INSERT INTO workspace_snapshots (tenant_id, company_id, version, snapshot) VALUES ('tenant-a', 'company-a', 1, '{}'::jsonb)",
        );
      }),
    ).rejects.toThrow(/row-level security policy/i);

    // Unset session tenant/company context under ozeno_app must fail closed
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ozeno_app");
      const empty = await client.query("SELECT tenant_id FROM workspace_snapshots");
      expect(empty.rowCount).toBe(0);
      await expect(
        client.query(
          "INSERT INTO workspace_snapshots (tenant_id, company_id, version, snapshot) VALUES ('tenant-x', 'co-x', 1, '{}'::jsonb)",
        ),
      ).rejects.toThrow(/row-level security policy/i);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }

    // Unprovisioned tenant GET & POST attacks must fail closed with 403
    const evilHeaders = {
      "content-type": "application/json",
      "x-tenant-id": "tenant-evil",
      "x-company-id": "company-a",
    };
    expect((await app.request("/api/v1/dashboard", { headers: evilHeaders })).status).toBe(403);
    expect(
      (
        await app.request("/api/v1/crm/opportunities/opp-demo-1/advance", {
          method: "POST",
          headers: evilHeaders,
          body: JSON.stringify({ targetStageId: "won" }),
        })
      ).status,
    ).toBe(403);

    // 404 mutation must NOT bump workspace_snapshots.version
    const verBefore = await withTenantTransaction(pool, TENANT_A_CTX, async (c) => {
      const r = await c.query<{ version: string }>(
        "SELECT version::text AS version FROM workspace_snapshots WHERE tenant_id = 'tenant-a' AND company_id = 'company-a'",
      );
      return r.rows[0]?.version;
    });
    expect(
      (
        await app.request("/api/v1/crm/opportunities/does-not-exist/advance", {
          method: "POST",
          headers: HEADERS_A,
          body: JSON.stringify({ targetStageId: "won" }),
        })
      ).status,
    ).toBe(404);
    const verAfter = await withTenantTransaction(pool, TENANT_A_CTX, async (c) => {
      const r = await c.query<{ version: string }>(
        "SELECT version::text AS version FROM workspace_snapshots WHERE tenant_id = 'tenant-a' AND company_id = 'company-a'",
      );
      return r.rows[0]?.version;
    });
    expect(verAfter).toBe(verBefore);
  });

  it("I-PG-API-02 & I-PG-API-03: survives server restarts with exact BigInt Trial Balance and SQL ledger parity", async () => {
    const store1 = new PgWorkspaceStore(pool);
    await store1.seedIfMissing(TENANT_A_CTX, createSeededWorkspaceState);
    const app1 = createOzenoApp({ store: store1 }).app;

    // Advance CRM, convert SO -> Invoice, receive PO & 3-way match bill
    expect(
      (
        await app1.request("/api/v1/crm/orders/so-demo-1/invoice", {
          method: "POST",
          headers: HEADERS_A,
          body: JSON.stringify({ invoiceId: "inv-pg-so-1", issueDate: "2026-04-12" }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app1.request("/api/v1/purchase/orders/po-demo-1/receive", {
          method: "POST",
          headers: HEADERS_A,
          body: JSON.stringify({ lineId: "po-line-1", quantity: "10", receiveDate: "2026-04-10" }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app1.request("/api/v1/purchase/orders/po-demo-1/bill", {
          method: "POST",
          headers: HEADERS_A,
          body: JSON.stringify({
            billId: "bill-pg-ok-1",
            issueDate: "2026-04-11",
            maxPriceVarianceBps: 0,
            lines: [{ lineId: "po-line-1", billedQty: "10", billedUnitPriceMinor: "12000" }],
          }),
        })
      ).status,
    ).toBe(200);

    // Simulate full process restart with a brand new store & app instance
    const app2 = createOzenoApp({ store: new PgWorkspaceStore(pool) }).app;
    const dashRes = await app2.request("/api/v1/dashboard", { headers: HEADERS_A });
    expect(dashRes.status).toBe(200);
    const dash = (await dashRes.json()) as {
      auditChainValid: boolean;
      trialBalance: {
        isBalanced: boolean;
        totalDebits: string;
        totalCredits: string;
        accounts: Array<{ accountId: string; netDebitMinusCredit: string }>;
      };
      purchaseOrders: Array<{ status: string }>;
    };

    expect(dash.auditChainValid).toBe(true);
    expect(dash.trialBalance.isBalanced).toBe(true);
    expect(dash.trialBalance.totalDebits).toBe(dash.trialBalance.totalCredits);
    expect(dash.purchaseOrders[0]?.status).toBe("billed");
    const interim = dash.trialBalance.accounts.find(
      (a) => a.accountId === "2150-stock-interim",
    );
    expect(interim?.netDebitMinusCredit).toBe("0");

    // Verify SQL ledger tables under ozeno_app RLS
    await withTenantTransaction(pool, TENANT_A_CTX, async (client) => {
      const entryRes = await client.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM kernel_journal_entries",
      );
      expect(Number(entryRes.rows[0]?.cnt)).toBe(6);

      const sumRes = await client.query<{ debit_sum: string; credit_sum: string }>(
        "SELECT SUM(debit)::text AS debit_sum, SUM(credit)::text AS credit_sum FROM kernel_journal_lines",
      );
      expect(sumRes.rows[0]?.debit_sum).toBe(sumRes.rows[0]?.credit_sum);
    });
  });

  it("I-PG-API-04: executes real SQL SAVEPOINT dry_run rollback, optimistic approval, and blocks stale/double approve", async () => {
    const app1 = createOzenoApp({ store: new PgWorkspaceStore(pool) }).app;
    await new PgWorkspaceStore(pool).seedIfMissing(TENANT_A_CTX, createSeededWorkspaceState);

    const stageRes = await app1.request("/api/v1/agents/proposals", {
      method: "POST",
      headers: HEADERS_A,
      body: JSON.stringify({
        domain: "inventory",
        title: "Cycle-count variance (PG SAVEPOINT)",
        mode: "copilot",
        actorId: "agent-ops",
        before: { productId: "prod-sensor", onHand: "25" },
        after: { productId: "prod-sensor", onHand: "24", reason: "Broken unit" },
      }),
    });
    expect(stageRes.status).toBe(201);
    const staged = (await stageRes.json()) as {
      id: string;
      rolledBack: boolean;
      proposal: { status: string; epistemicState: string };
    };
    expect(staged.rolledBack).toBe(true);
    expect(staged.proposal.status).toBe("pending");
    expect(staged.proposal.epistemicState).toBe("zenith_indigo");

    // Verify SAVEPOINT rolled back kernel_records while keeping pending proposal
    await withTenantTransaction(pool, TENANT_A_CTX, async (client) => {
      const rec = await client.query<{ payload: { onHand: string } }>(
        "SELECT payload FROM kernel_records WHERE id = $1",
        [`prop-rec-${staged.id}`],
      );
      expect(rec.rows[0]?.payload.onHand).toBe("25");
    });

    // Approve across a fresh app instance (simulated restart)
    const app2 = createOzenoApp({ store: new PgWorkspaceStore(pool) }).app;
    const approveRes = await app2.request(`/api/v1/agents/proposals/${staged.id}/approve`, {
      method: "POST",
      headers: HEADERS_A,
      body: JSON.stringify({ approverId: "founder-a" }),
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as {
      proposal: { status: string; epistemicState: string };
      auditChainValid: boolean;
    };
    expect(approved.proposal.status).toBe("committed");
    expect(approved.proposal.epistemicState).toBe("ozeno_jade");
    expect(approved.auditChainValid).toBe(true);

    // Double approval rejected with 409
    const dupRes = await app2.request(`/api/v1/agents/proposals/${staged.id}/approve`, {
      method: "POST",
      headers: HEADERS_A,
      body: JSON.stringify({ approverId: "founder-a" }),
    });
    expect(dupRes.status).toBe(409);

    // Stale optimistic lock rejected with 409
    const stageStale = await app2.request("/api/v1/agents/proposals", {
      method: "POST",
      headers: HEADERS_A,
      body: JSON.stringify({
        domain: "inventory",
        title: "Stale proposal test",
        mode: "copilot",
        actorId: "agent-ops",
        before: { onHand: "10" },
        after: { onHand: "9" },
      }),
    });
    const staleId = ((await stageStale.json()) as { id: string }).id;

    await withTenantTransaction(pool, TENANT_A_CTX, async (client) => {
      await client.query(
        "UPDATE kernel_records SET payload = '{\"onHand\":\"7\"}'::jsonb WHERE id = $1",
        [`prop-rec-${staleId}`],
      );
    });

    const staleApprove = await app2.request(`/api/v1/agents/proposals/${staleId}/approve`, {
      method: "POST",
      headers: HEADERS_A,
      body: JSON.stringify({ approverId: "founder-a" }),
    });
    expect(staleApprove.status).toBe(409);

    // Approving the seeded pending proposal mirrored during seedIfMissing must also succeed cleanly
    const dashSnap = (await (
      await app2.request("/api/v1/dashboard", { headers: HEADERS_A })
    ).json()) as {
      proposals: Array<{ id: string; domain: string; proposal: { status: string } }>;
    };
    const seededAccountingProp = dashSnap.proposals.find(
      (p) => p.domain === "accounting" && p.proposal.status === "pending",
    );
    expect(seededAccountingProp).toBeDefined();
    const seedApproveRes = await app2.request(
      `/api/v1/agents/proposals/${seededAccountingProp!.id}/approve`,
      {
        method: "POST",
        headers: HEADERS_A,
        body: JSON.stringify({ approverId: "founder-a" }),
      },
    );
    expect(seedApproveRes.status).toBe(200);
    const seedApproved = (await seedApproveRes.json()) as {
      proposal: { status: string; epistemicState: string };
      auditChainValid: boolean;
    };
    expect(seedApproved.proposal.status).toBe("committed");
    expect(seedApproved.proposal.epistemicState).toBe("ozeno_jade");
    expect(seedApproved.auditChainValid).toBe(true);
  });
});
