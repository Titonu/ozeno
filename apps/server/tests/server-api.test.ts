import { describe, expect, it } from "vitest";
import { createOzenoApp, createSeededWorkspaceState } from "../src/index.js";

const HEADERS = {
  "content-type": "application/json",
  "x-tenant-id": "tenant-demo",
  "x-company-id": "company-hq",
};

describe("I-API-01: Tenant/Company Scope Gate", () => {
  it("rejects cross-tenant and cross-company requests with 403 and blank headers with 400", async () => {
    const { app } = createOzenoApp({ initialState: createSeededWorkspaceState() });

    const crossTenant = await app.request("/api/v1/dashboard", {
      headers: { "x-tenant-id": "tenant-evil", "x-company-id": "company-hq" },
    });
    expect(crossTenant.status).toBe(403);

    const blankHeader = await app.request("/api/v1/dashboard", {
      headers: { "x-tenant-id": "   ", "x-company-id": "company-hq" },
    });
    expect(blankHeader.status).toBe(400);
  });
});

describe("I-API-02: Unified Workspace Snapshot, Balanced Trial Balance & Verified Audit Chain", () => {
  it("returns seeded P1 workspace with balanced Trial Balance and valid SHA-256 audit chain", async () => {
    const { app } = createOzenoApp({ initialState: createSeededWorkspaceState() });

    const res = await app.request("/api/v1/dashboard", { headers: HEADERS });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tenantId: string;
      companyId: string;
      trialBalance: { isBalanced: boolean; totalDebits: string; totalCredits: string };
      auditChainValid: boolean;
      proposals: Array<{ proposal: { status: string; epistemicState: string } }>;
    };

    expect(body.tenantId).toBe("tenant-demo");
    expect(body.companyId).toBe("company-hq");
    expect(body.trialBalance.isBalanced).toBe(true);
    expect(body.trialBalance.totalDebits).toBe(body.trialBalance.totalCredits);
    expect(body.auditChainValid).toBe(true);
    expect(body.proposals.length).toBeGreaterThanOrEqual(1);
    expect(body.proposals[0]?.proposal.epistemicState).toBe("zenith_indigo");
  });
});

describe("I-API-03: CRM Opportunity Advance & Order-to-Invoice Balanced Posting", () => {
  it("advances opportunity with StageTransitionEvent and converts confirmed SalesOrder into posted GL invoice", async () => {
    const { app } = createOzenoApp({ initialState: createSeededWorkspaceState() });

    const advRes = await app.request("/api/v1/crm/opportunities/opp-demo-1/advance", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ targetStageId: "negotiation", probabilityBps: 8000 }),
    });
    expect(advRes.status).toBe(200);
    const advBody = (await advRes.json()) as {
      opportunity: { stageId: string; probabilityBps: number };
      event: { eventType: string; toStageId: string };
    };
    expect(advBody.opportunity.stageId).toBe("negotiation");
    expect(advBody.opportunity.probabilityBps).toBe(8000);
    expect(advBody.event.eventType).toBe("crm.opportunity.stage_changed");

    const invRes = await app.request("/api/v1/crm/orders/so-demo-1/invoice", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ invoiceId: "inv-from-so-demo-1", issueDate: "2026-04-12" }),
    });
    expect(invRes.status).toBe(200);
    const invBody = (await invRes.json()) as {
      order: { status: string; invoiceId: string };
      invoice: { id: string; status: string };
      trialBalance: { isBalanced: boolean };
    };
    expect(invBody.order.status).toBe("invoiced");
    expect(invBody.invoice.status).toBe("posted");
    expect(invBody.trialBalance.isBalanced).toBe(true);
  });
});

describe("I-API-04: Purchase Goods Receipt -> 3-Way Match -> Stock Interim Clearing", () => {
  it("receives PO into FIFO inventory, blocks overpriced bill with 422, and clears Stock Interim on matched bill", async () => {
    const { app } = createOzenoApp({ initialState: createSeededWorkspaceState() });

    const recRes = await app.request("/api/v1/purchase/orders/po-demo-1/receive", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        lineId: "po-line-1",
        quantity: "10",
        receiveDate: "2026-04-10",
      }),
    });
    expect(recRes.status).toBe(200);

    // Overpriced bill fails 3-way match with 422
    const badBillRes = await app.request("/api/v1/purchase/orders/po-demo-1/bill", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        billId: "bill-bad-1",
        issueDate: "2026-04-11",
        maxPriceVarianceBps: 100,
        lines: [{ lineId: "po-line-1", billedQty: "10", billedUnitPriceMinor: "25000" }],
      }),
    });
    expect(badBillRes.status).toBe(422);

    // Exact matched bill clears Stock Interim to 0
    const okBillRes = await app.request("/api/v1/purchase/orders/po-demo-1/bill", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        billId: "bill-ok-1",
        issueDate: "2026-04-11",
        maxPriceVarianceBps: 0,
        lines: [{ lineId: "po-line-1", billedQty: "10", billedUnitPriceMinor: "12000" }],
      }),
    });
    expect(okBillRes.status).toBe(200);
    const okBillBody = (await okBillRes.json()) as {
      order: { status: string };
      trialBalance: {
        isBalanced: boolean;
        accounts: Array<{ accountId: string; netDebitMinusCredit: string }>;
      };
    };
    expect(okBillBody.order.status).toBe("billed");
    expect(okBillBody.trialBalance.isBalanced).toBe(true);
    const interim = okBillBody.trialBalance.accounts.find(
      (a) => a.accountId === "2150-stock-interim",
    );
    expect(interim?.netDebitMinusCredit).toBe("0");
  });
});

describe("I-API-05: AI SAVEPOINT Staging & Optimistic Proposal Approval", () => {
  it("stages Zenith Indigo proposal, flips to Ozeno Jade on approval, and rejects double-approval with 409", async () => {
    const { app } = createOzenoApp({ initialState: createSeededWorkspaceState() });

    const stageRes = await app.request("/api/v1/agents/proposals", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        domain: "inventory",
        title: "Cycle-count adjustment for WH-MAIN",
        mode: "copilot",
        actorId: "agent-ops",
        before: { productId: "prod-sensor", onHand: "25" },
        after: { productId: "prod-sensor", onHand: "24", reason: "Damaged unit" },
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

    const approveRes = await app.request(`/api/v1/agents/proposals/${staged.id}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ approverId: "founder-1" }),
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as {
      proposal: { status: string; epistemicState: string };
      auditChainValid: boolean;
    };
    expect(approved.proposal.status).toBe("committed");
    expect(approved.proposal.epistemicState).toBe("ozeno_jade");
    expect(approved.auditChainValid).toBe(true);

    // Second approval must fail with 409 Conflict
    const dupRes = await app.request(`/api/v1/agents/proposals/${staged.id}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ approverId: "founder-1" }),
    });
    expect(dupRes.status).toBe(409);
  });
});

describe("I-API-06: Health & 24 Compiled Scoped MCP Tools Discovery", () => {
  it("reports healthy status and compiles all 24 MCP tools across all 6 P1 Zenblocks", async () => {
    const { app } = createOzenoApp({ initialState: createSeededWorkspaceState() });

    const healthRes = await app.request("/api/v1/health");
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { status: string; mcpToolCount: number };
    expect(health.status).toBe("ok");
    expect(health.mcpToolCount).toBe(24);

    const mcpRes = await app.request("/api/v1/mcp/tools");
    expect(mcpRes.status).toBe(200);
    const mcp = (await mcpRes.json()) as { tools: Array<{ name: string }> };
    expect(mcp.tools).toHaveLength(24);
    expect(mcp.tools.map((t) => t.name)).toContain("accounting_invoice.propose");
    expect(mcp.tools.map((t) => t.name)).toContain("crm_sales.propose");
    expect(mcp.tools.map((t) => t.name)).toContain("inventory.propose");
    expect(mcp.tools.map((t) => t.name)).toContain("purchase.propose");
  });
});

describe("Adversarial Hardening Regressions", () => {
  it("blocks autopilot mode with 403 unless allowAutopilot is explicitly enabled", async () => {
    const payload = {
      domain: "inventory",
      title: "Autopilot test adjustment",
      mode: "autopilot",
      actorId: "agent-ops",
      before: { productId: "prod-sensor", onHand: "25" },
      after: { productId: "prod-sensor", onHand: "24" },
    };

    const defaultApp = createOzenoApp({ initialState: createSeededWorkspaceState() });
    const deniedRes = await defaultApp.app.request("/api/v1/agents/proposals", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify(payload),
    });
    expect(deniedRes.status).toBe(403);

    const policyApp = createOzenoApp({
      initialState: createSeededWorkspaceState(),
      allowAutopilot: true,
    });
    const allowedRes = await policyApp.app.request("/api/v1/agents/proposals", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify(payload),
    });
    expect(allowedRes.status).toBe(201);
    const body = (await allowedRes.json()) as { proposal: { epistemicState: string } };
    expect(body.proposal.epistemicState).toBe("ozeno_jade");
  });

  it("maps malformed JSON to 400 and rejects duplicate invoiceId with 409", async () => {
    const { app } = createOzenoApp({ initialState: createSeededWorkspaceState() });

    const badJson = await app.request("/api/v1/crm/orders/so-demo-1/invoice", {
      method: "POST",
      headers: HEADERS,
      body: "{not-valid-json",
    });
    expect(badJson.status).toBe(400);

    const dupInv = await app.request("/api/v1/crm/orders/so-demo-1/invoice", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ invoiceId: "inv-seed-1", issueDate: "2026-04-12" }),
    });
    expect(dupInv.status).toBe(409);
  });

  it("rejects whitespace-only fields with 400 and falls back blank x-actor-id to api-user", async () => {
    const { app, getState } = createOzenoApp({ initialState: createSeededWorkspaceState() });

    const blankTitle = await app.request("/api/v1/agents/proposals", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        domain: "crm",
        title: "   ",
        mode: "copilot",
        actorId: "agent-sales",
        before: { a: 1 },
        after: { a: 2 },
      }),
    });
    expect(blankTitle.status).toBe(400);

    const blankActor = await app.request("/api/v1/crm/opportunities/opp-demo-1/advance", {
      method: "POST",
      headers: { ...HEADERS, "x-actor-id": "   " },
      body: JSON.stringify({ targetStageId: "negotiation" }),
    });
    expect(blankActor.status).toBe(200);
    const audit = getState().auditChain;
    expect(audit[audit.length - 1]?.actorId).toBe("api-user");
  });
});
