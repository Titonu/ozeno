import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain, type AuditEvent, type SecurityContext } from "@ozeno/kernel";
import { executeCommand, loadAuditChain, ROLE_PERMISSIONS, type AuthorizedContext } from "@ozeno/kernel/db";
import { createMoney, type CurrencyCode } from "@ozeno/kernel";
import { confirmPurchaseOrderCommand, createPurchaseOrder } from "@ozeno/purchase/pg";
import { postStockMove } from "@ozeno/inventory/pg";
import { createTestDatabase, disposeTestDatabase, rawTx, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { advanceOpportunity } from "../../src/commands.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "./seed-fixture.js";
import { call, createUser, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/hardening.spec.md §10: I-HRD-01 to 04, 08, and the refusals of §5 and §6. */

const PASSWORD = "correct horse battery";
const HQ = { tenant: DEMO_TENANT_ID, company: DEMO_COMPANY_ID };
const ctx: SecurityContext = { tenantId: HQ.tenant, companyId: HQ.company, actorType: "human", actorId: "fixture" };
const usd = (minor: bigint) => createMoney(minor, "USD", 2);

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
const userIds: Record<string, string> = {};
const logLines: string[] = [];

function as(role: string, path: string, body?: unknown, on: AppHandle = app): Promise<Response> {
  return call(on, path, { method: body === undefined ? "GET" : "POST", body, cookie: cookies[role], ...HQ });
}

async function order(id: string, quantity = "10", productId = "prod-bolt"): Promise<void> {
  await tx(test, ctx, async (db) => {
    await createPurchaseOrder(db, ctx, {
      id,
      vendorPartyId: "party-vendor-1",
      currency: "USD" as CurrencyCode,
      scale: 2,
      orderDate: "2026-04-06",
      lines: [{ lineId: `${id}-L1`, productId, description: "Bolt", orderedQty: quantity, unitPrice: usd(12_000n), taxRateBps: 0, accountId: "2150-stock-interim" }],
    });
    await confirmPurchaseOrderCommand(db, ctx, { orderId: id, confirmedDate: "2026-04-06" });
  });
}

const receive = (role: string, id: string, quantity: string, on?: AppHandle) =>
  as(role, "/api/v1/actions/purchase.order.receive_line", { orderId: id, lineId: `${id}-L1`, quantity, receiveDate: "2026-04-08" }, on);
const bill = (role: string, id: string, billedQty: string, price: string, extra: object = {}, on?: AppHandle) =>
  as(role, "/api/v1/actions/purchase.order.bill_and_post", { orderId: id, issueDate: "2026-04-09", lines: [{ lineId: `${id}-L1`, billedQty, billedUnitPriceMinor: price }], ...extra }, on);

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
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("I-HRD-01: bill limits belong to the company", () => {
  const SETTINGS = "/api/v1/settings/purchasing";

  it("starts at 0% and no billing before receipt, and the request cannot carry its own limits", async () => {
    expect(await (await as("owner", SETTINGS)).json()).toEqual({ maxPriceVarianceBps: 0, allowUnreceivedBilling: false });
    await order("po-limits");
    expect((await receive("owner", "po-limits", "1")).status).toBe(200);
    expect((await bill("accountant", "po-limits", "5", "24000", { maxPriceVarianceBps: 10_000, allowOverReceiptBilling: true })).status).toBe(400);
    expect((await bill("accountant", "po-limits", "1", "12000", { maxPriceVarianceBps: 0 })).status).toBe(400);
    expect((await bill("accountant", "po-limits", "1", "12001")).status).toBe(422);
    expect((await bill("accountant", "po-limits", "2", "12000")).status).toBe(422);
  });

  it("lets only an owner change them, and every purchase reader see them", async () => {
    const loose = { maxPriceVarianceBps: 10_000, allowUnreceivedBilling: true };
    for (const role of ["accountant", "sales", "warehouse", "viewer"]) {
      expect([role, (await as(role, SETTINGS, loose)).status]).toEqual([role, 403]);
    }
    const reads = await Promise.all(["accountant", "warehouse", "viewer", "sales"].map(async (role) => [role, (await as(role, SETTINGS)).status]));
    expect(reads).toEqual([["accountant", 200], ["warehouse", 200], ["viewer", 200], ["sales", 403]]);
    expect(await (await as("owner", SETTINGS)).json()).toEqual({ maxPriceVarianceBps: 0, allowUnreceivedBilling: false });
    for (const bad of [{}, { ...loose, maxPriceVarianceBps: 10_001 }, { ...loose, maxPriceVarianceBps: -1 }, { ...loose, extra: 1 }]) {
      expect((await as("owner", SETTINGS, bad)).status).toBe(400);
    }
  });

  it("applies the owner's limits exactly, and again after they are tightened", async () => {
    await order("po-owner");
    expect((await receive("owner", "po-owner", "4")).status).toBe(200);
    expect((await as("owner", SETTINGS, { maxPriceVarianceBps: 1_000, allowUnreceivedBilling: false })).status).toBe(200);
    expect((await bill("accountant", "po-owner", "1", "13201")).status).toBe(422);
    expect((await bill("accountant", "po-owner", "1", "13200")).status).toBe(200);
    expect((await bill("accountant", "po-owner", "4", "12000")).status).toBe(422);
    expect((await as("owner", SETTINGS, { maxPriceVarianceBps: 0, allowUnreceivedBilling: true })).status).toBe(200);
    expect((await bill("accountant", "po-owner", "4", "12000")).status).toBe(200);
    expect((await bill("accountant", "po-owner", "6", "12000")).status).toBe(422);
    expect((await as("owner", SETTINGS, { maxPriceVarianceBps: 0, allowUnreceivedBilling: false })).status).toBe(200);
    expect((await bill("accountant", "po-owner", "1", "12000")).status).toBe(422);
  });
});

describe("I-HRD-02: each committed command leaves one event with its name and input", () => {
  it("records who ran it and with what, for every action, and nothing for a refused one", async () => {
    await order("po-audit");
    const receipt = { orderId: "po-audit", lineId: "po-audit-L1", quantity: "2", receiveDate: "2026-04-08" };
    const billed = { orderId: "po-audit", issueDate: "2026-04-09", lines: [{ lineId: "po-audit-L1", billedQty: "1", billedUnitPriceMinor: "12000" }] };
    const cases = [
      { name: "crm.opportunity.advance", path: "/api/v1/actions/crm.opportunity.advance", body: { opportunityId: "opp-demo-1", targetStageId: "negotiation" } },
      { name: "crm.order.invoice_and_post", path: "/api/v1/actions/crm.order.invoice_and_post", body: { orderId: "so-demo-1", issueDate: "2026-04-07" } },
      { name: "purchase.order.receive_line", path: "/api/v1/actions/purchase.order.receive_line", body: receipt },
      { name: "purchase.order.bill_and_post", path: "/api/v1/actions/purchase.order.bill_and_post", body: billed },
      { name: "purchase.settings.save", path: "/api/v1/settings/purchasing", body: { maxPriceVarianceBps: 0, allowUnreceivedBilling: false } },
    ];
    for (const item of cases) {
      const before = await chain();
      const res = await as("owner", item.path, item.body);
      expect([item.name, res.status]).toEqual([item.name, 200]);
      const written = (await chain()).slice(before.length);
      const added = written.filter((event) => event.entity === "command");
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ recordId: item.name, actorId: userIds["owner"], actorType: "person" });
      // The run's event is its last, and names the first: the events between them are what the command did.
      expect(written.at(-1)).toBe(added[0]);
      expect(JSON.parse(added[0]?.payload ?? "null")).toEqual({ command: item.name, firstSeq: written[0]?.seq, input: item.body });
    }
    const before = (await chain()).length;
    expect((await bill("owner", "po-audit", "9", "12000")).status).toBe(422);
    expect((await as("sales", cases[3]!.path, billed)).status).toBe(403);
    expect((await as("owner", cases[0]!.path, { opportunityId: "opp-demo-1", targetStageId: "no-such-stage" })).status).toBeGreaterThanOrEqual(400);
    expect((await chain()).length).toBe(before);
  });

  it("marks seeded records as the system's, and keeps contact details out of the log", async () => {
    const events = await chain();
    const party = events.find((event) => event.entity === "party" && event.recordId === "party-alice");
    expect(party).toBeDefined();
    const all = events.map((event) => event.payload ?? "").join("\n");
    for (const contact of ["Alice Tan", "alice@acme.example", "billing@acme.example"]) {
      expect(all).not.toContain(contact);
    }
    for (const entity of ["company", "account", "party", "fiscal_period", "pipeline"]) {
      expect(events.some((event) => event.entity === entity), entity).toBe(true);
    }
  });
});

describe("I-HRD-03: the stored log proves itself", () => {
  it("fails the check when any stored field of any event changes", async () => {
    const events = await chain();
    expect(verifyAuditChain(events)).toBe(true);
    const index = events.length - 1;
    const last = events[index]!;
    const changes: Partial<Record<keyof AuditEvent, unknown>> = {
      seq: last.seq + 1, entity: "x", recordId: "x", actorId: "x", actorType: "agent", agentId: "agent-x", action: "x",
      payload: "{}", tenantId: "x", companyId: "x", payloadHash: "sha256:x", prevHash: "sha256:x", hash: "sha256:x", createdAt: "2020-01-01T00:00:00.000Z", format: 1,
    };
    for (const [field, value] of Object.entries(changes)) {
      const altered = [...events.slice(0, index), { ...last, [field]: value }];
      expect(verifyAuditChain(altered), field).toBe(false);
    }
  });

  it("refuses an old-format event, a payload that does not match its hash, and a missing actor type", async () => {
    const events = await chain();
    const head = events[events.length - 1]!;
    const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
    const insert = (format: number, payload: string | null, payloadHash: string, actorType: string | null) =>
      rawTx(test, ctx, (client) =>
        client.query(
          `INSERT INTO ozeno.audit_events (tenant_id, company_id, seq, format, entity, record_id, actor_type, actor_id, action, payload, payload_hash, prev_hash, hash, created_at)
           VALUES ($1, $2, $3, $4, 't', 'r', $5, 'a', 'x', $6, $7, $8, 'sha256:y', 'now')`,
          [ctx.tenantId, ctx.companyId, head.seq + 1, format, actorType, payload, payloadHash, head.hash],
        ),
      );
    await expect(insert(1, null, "sha256:x", null)).rejects.toThrow(/format/);
    await expect(insert(2, "{}", digest("[]"), "person")).rejects.toThrow(/check constraint/);
    await expect(insert(2, null, digest("null"), "person")).rejects.toThrow(/check constraint/);
    await expect(insert(2, "{}", digest("{}"), null)).rejects.toThrow(/check constraint/);
    await expect(insert(2, "{}", digest("{}"), "robot")).rejects.toThrow(/check constraint/);
    expect((await chain()).length).toBe(events.length);
  });

  it("keeps payloads out of the audit log that people read", async () => {
    const check = (await (await as("owner", "/api/v1/audit-log/check")).json()) as { valid: boolean };
    expect(check.valid).toBe(true);
    const { rows } = (await (await as("owner", "/api/v1/audit-log?limit=100")).json()) as { rows: object[] };
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((event) => !("payload" in event))).toBe(true);
  });
});

/** A pool that counts every row its clients receive. */
function countingPool(pool: Pool): { readonly pool: Pool; rows(): number } {
  let rows = 0;
  const wrapped = new Proxy(pool, {
    get(target, key) {
      if (key === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(inner, name) {
              const value: unknown = Reflect.get(inner, name);
              if (name === "query") {
                return async (...args: unknown[]) => {
                  const result = (await (inner.query as (...a: unknown[]) => Promise<{ rows?: unknown[] }>).apply(inner, args));
                  rows += result.rows?.length ?? 0;
                  return result;
                };
              }
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(inner) : value;
            },
          });
        };
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { pool: wrapped, rows: () => rows };
}

describe("I-HRD-04: an action loads the same rows however long the history is", () => {
  it("advance, receive and bill do not read more as entries, events and other products' stock grow", async () => {
    const counter = countingPool(test.app);
    const counted = createOzenoApp({ pool: counter.pool }).app;
    const measure = async (id: string): Promise<number[]> => {
      await order(id);
      const out: number[] = [];
      for (const run of [
        () => as("owner", "/api/v1/actions/crm.opportunity.advance", { opportunityId: "opp-demo-1", targetStageId: id.endsWith("a") ? "qualified" : "proposal" }, counted),
        () => receive("owner", id, "3", counted),
        () => bill("owner", id, "3", "12000", {}, counted),
      ]) {
        const before = counter.rows();
        const res = await run();
        expect(res.status).toBe(200);
        expect(await res.json()).not.toHaveProperty("trialBalance");
        out.push(counter.rows() - before);
      }
      return out;
    };
    // The same product each time would grow its own history, which the spec allows: clear it between runs.
    const first = await measure("po-rows-a");
    await tx(test, ctx, async (db) => {
      for (let i = 0; i < 40; i++) {
        await postStockMove(db, ctx, {
          productId: "prod-sensor", sourceLocationId: "loc-vendor", destLocationId: "loc-wh-main", quantity: "1",
          moveDate: "2026-04-08", unitCost: usd(100n),
        });
      }
    });
    const second = await measure("po-rows-b");
    expect(first[0]).toBe(second[0]);
    // One more receipt of this product exists on the second run: its move and its cost layer.
    expect(second[1]! - first[1]!).toBeLessThanOrEqual(2);
    expect(first[2]).toBe(second[2]);
  });
});

describe("probability source is set by the server", () => {
  it("refuses a caller's label, and uses manual for a person's number and the stage default otherwise", async () => {
    const path = "/api/v1/actions/crm.opportunity.advance";
    expect((await as("sales", path, { opportunityId: "opp-demo-1", targetStageId: "negotiation", probabilityBps: 8000, probabilitySource: "ai_predicted" })).status).toBe(400);
    const manual = (await (await as("sales", path, { opportunityId: "opp-demo-1", targetStageId: "negotiation", probabilityBps: 8000 })).json()) as { opportunity: { probabilitySource: string } };
    expect(manual.opportunity.probabilitySource).toBe("manual");
    const standard = (await (await as("sales", path, { opportunityId: "opp-demo-1", targetStageId: "proposal" })).json()) as { opportunity: { probabilitySource: string } };
    expect(standard.opportunity.probabilitySource).toBe("stage_default");
  });
});

describe("an action proposed by an agent", () => {
  it("keeps the person and the agent apart in the log, and labels the agent's number", async () => {
    const approver: AuthorizedContext = { ...ctx, actorId: userIds["owner"]!, agentId: "agent-7", permissions: ROLE_PERMISSIONS.owner };
    const result = await executeCommand(test.app, approver, advanceOpportunity, { opportunityId: "opp-demo-1", targetStageId: "negotiation", probabilityBps: 7000 });
    expect(result.opportunity.probabilitySource).toBe("ai_predicted");
    const events = await chain();
    const last = events[events.length - 1]!;
    expect(last).toMatchObject({ entity: "command", actorType: "person", actorId: userIds["owner"], agentId: "agent-7" });
    expect(verifyAuditChain(events)).toBe(true);
    expect(verifyAuditChain([...events.slice(0, -1), { ...last, agentId: "agent-8" }])).toBe(false);
    expect((await as("owner", "/api/v1/actions/crm.opportunity.advance", { opportunityId: "opp-demo-1", targetStageId: "proposal" })).status).toBe(200);
  });
});

describe("§5 and §6: refused input", () => {
  const path = "/api/v1/actions/crm.opportunity.advance";

  it("answers 413 to a body over 1 MB, signed in or not", async () => {
    const big = JSON.stringify({ targetStageId: "x".repeat(1024 * 1024) });
    expect((await as("owner", path, big)).status).toBe(413);
    expect((await call(app, "/api/v1/auth/login", { method: "POST", body: big })).status).toBe(413);
  });

  it("answers 400 to a NUL character in a value, a key, a nested value or the path", async () => {
    for (const body of [{ targetStageId: "lost", lostReason: "a\u0000b" }, { targetStageId: "won", "k\u0000": 1 }, { targetStageId: ["\u0000"] }]) {
      expect((await as("owner", path, body)).status).toBe(400);
    }
    expect((await as("owner", "/api/v1/actions/a%00b", { targetStageId: "won" })).status).toBe(400);
    expect((await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "a\u0000@hq.test", password: PASSWORD } })).status).toBe(400);
  });

  it("answers 400, not 500, to a deeply nested body", async () => {
    expect((await as("owner", path, `{"targetStageId":${"[".repeat(200_000)}${"]".repeat(200_000)}}`)).status).toBe(400);
  });
});

describe("I-HRD-08: unexpected errors are logged without secrets", () => {
  it("logs one line per 500 with the request id, route and SQLSTATE, and no input or credential", async () => {
    const canary = "canary-lost-reason";
    logLines.length = 0;
    await test.owner.query("ALTER TABLE ozeno.stage_events RENAME TO stage_events_away");
    await test.owner.query("ALTER FUNCTION ozeno_auth.login_challenge(text) RENAME TO login_challenge_away");
    let action: Response;
    let login: Response;
    try {
      action = await as("owner", "/api/v1/actions/crm.opportunity.advance", { opportunityId: "opp-demo-1", targetStageId: "lost", lostReason: canary });
      login = await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "owner@hq.test", password: PASSWORD } });
    } finally {
      await test.owner.query("ALTER TABLE ozeno.stage_events_away RENAME TO stage_events");
      await test.owner.query("ALTER FUNCTION ozeno_auth.login_challenge_away(text) RENAME TO login_challenge");
    }
    expect([action.status, login.status]).toEqual([500, 500]);
    expect(logLines).toHaveLength(2);
    const id = action.headers.get("x-request-id");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await action.json()).toEqual({ error: "Internal server error", requestId: id });
    const entry = JSON.parse(logLines[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({ requestId: id, route: "POST /api/v1/actions/:name", sqlstate: "42P01" });
    expect(entry["stack"]).toEqual(expect.stringContaining("at "));
    const token = cookies["owner"]!.split("=")[1]!;
    for (const secret of [canary, PASSWORD, token, "owner@hq.test", "opp-demo-1"]) {
      expect(logLines.join("\n")).not.toContain(secret);
    }
    expect(logLines.every((line) => !line.includes("\n"))).toBe(true);
  });
});
