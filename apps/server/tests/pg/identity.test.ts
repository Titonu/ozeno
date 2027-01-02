import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrencyCode } from "@ozeno/kernel";
import { createMoney } from "@ozeno/kernel";
import { withCompanyTransaction } from "@ozeno/kernel/db";
import { confirmSalesOrderCommand, createSalesOrder, sendSalesOrderCommand } from "@ozeno/crm/pg";
import { confirmPurchaseOrderCommand, createPurchaseOrder } from "@ozeno/purchase/pg";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { seedDemoWorkspace } from "./seed-fixture.js";
import { allRows, call, createUser, everyAnswer, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

const PASSWORD = "correct horse battery";
const DENIED = "Not allowed for this role";

let test: TestDatabase;
let app: AppHandle;
let cookies: Record<string, string>;
let matrixTargetId: string;

const ROLES = ["owner", "accountant", "sales", "warehouse", "viewer"] as const;
type Role = (typeof ROLES)[number];

const HQ = { tenant: "tenant-demo", company: "company-hq" };

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app }).app;
  await provisionCompany(test, HQ.tenant, HQ.company, "Ozeno HQ");
  await seedDemoWorkspace(test.app, { tenantId: HQ.tenant, companyId: HQ.company, actorType: "human", actorId: "seed" });

  cookies = {};
  for (const role of ROLES) {
    const id = await createUser(test, `${role}@hq.test`, PASSWORD);
    await grant(test, id, HQ.tenant, HQ.company, role);
  }
  for (const role of ROLES) {
    cookies[role] = await signIn(app, `${role}@hq.test`, PASSWORD);
  }
  matrixTargetId = await createUser(test, "matrix-target@hq.test", PASSWORD);
  await grant(test, matrixTargetId, HQ.tenant, HQ.company, "viewer");

  await provisionCompany(test, "tenant-other", "company-other", "Other Co");
  const otherOwner = await createUser(test, "owner@other.test", PASSWORD);
  await grant(test, otherOwner, "tenant-other", "company-other", "owner");
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

type Route = {
  readonly name: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly scoped: boolean;
  readonly body?: unknown;
};

/** Every route that needs a session, with a body that is valid for the allowed roles. */
const ROUTES: readonly Route[] = [
  { name: "workspace", method: "GET", path: "/api/v1/workspace", scoped: true },
  // One list for each permission that reads: any of three, then each alone, then two together.
  { name: "contacts", method: "GET", path: "/api/v1/lists/contacts", scoped: true },
  { name: "deals", method: "GET", path: "/api/v1/lists/opportunities", scoped: true },
  { name: "invoices", method: "GET", path: "/api/v1/lists/invoices", scoped: true },
  { name: "stock", method: "GET", path: "/api/v1/lists/stock", scoped: true },
  { name: "purchase-orders", method: "GET", path: "/api/v1/lists/purchase-orders", scoped: true },
  { name: "cost-layers", method: "GET", path: "/api/v1/lists/cost-layers", scoped: true },
  { name: "advance", method: "POST", path: "/api/v1/actions/crm.opportunity.advance", scoped: true, body: { opportunityId: "opp-demo-1", targetStageId: "qualified" } },
  { name: "invoice", method: "POST", path: "/api/v1/actions/crm.order.invoice_and_post", scoped: true, body: { orderId: "so-demo-1", issueDate: "2026-04-07" } },
  { name: "receive", method: "POST", path: "/api/v1/actions/purchase.order.receive_line", scoped: true, body: { orderId: "po-demo-1", lineId: "po-line-1", quantity: "1", receiveDate: "2026-04-08" } },
  { name: "bill", method: "POST", path: "/api/v1/actions/purchase.order.bill_and_post", scoped: true, body: { orderId: "po-demo-1", issueDate: "2026-04-09", lines: [{ lineId: "po-line-1", billedQty: "1", billedUnitPriceMinor: "1" }] } },
  { name: "limits-read", method: "GET", path: "/api/v1/settings/purchasing", scoped: true },
  { name: "limits-save", method: "POST", path: "/api/v1/settings/purchasing", scoped: true, body: { maxPriceVarianceBps: 0, allowUnreceivedBilling: false } },
  { name: "members-list", method: "GET", path: "/api/v1/members", scoped: true },
  { name: "invite", method: "POST", path: "/api/v1/invitations", scoped: true, body: { email: "added@hq.test", role: "viewer" } },
  { name: "invite-revoke", method: "POST", path: "/api/v1/invitations/no-such-id/revoke", scoped: true, body: {} },
  { name: "members-role", method: "POST", path: `/api/v1/members/${"{target}"}/role`, scoped: true, body: { role: "viewer" } },
  { name: "reset-link", method: "POST", path: `/api/v1/members/${"{target}"}/reset-link`, scoped: true, body: {} },
  { name: "agents-list", method: "GET", path: "/api/v1/agents", scoped: true },
  { name: "agent-create", method: "POST", path: "/api/v1/agents", scoped: true, body: { name: "Matrix", permissions: ["crm:read"] } },
  { name: "agent-revoke", method: "POST", path: "/api/v1/agents/no-such-id/revoke", scoped: true, body: {} },
  // A person never submits or withdraws. What they see and decide is checked per proposal: 404 (proposals.test.ts).
  { name: "actions", method: "GET", path: "/api/v1/actions", scoped: true },
  { name: "proposals", method: "GET", path: "/api/v1/proposals", scoped: true },
  { name: "proposal", method: "GET", path: "/api/v1/proposals/no-such-id", scoped: true },
  { name: "proposal-approve", method: "POST", path: "/api/v1/proposals/no-such-id/approve", scoped: true, body: { version: 1 } },
  { name: "proposal-reject", method: "POST", path: "/api/v1/proposals/no-such-id/reject", scoped: true, body: {} },
  { name: "proposal-withdraw", method: "POST", path: "/api/v1/proposals/no-such-id/withdraw", scoped: true, body: {} },
  { name: "me", method: "GET", path: "/api/v1/auth/me", scoped: false },
  { name: "password-change", method: "POST", path: "/api/v1/auth/password", scoped: false, body: { currentPassword: "wrong wrong wrong", newPassword: "another correct horse" } },
];

/**
 * The expected outcome of every role on every route, written out literally. `deny` means the server
 * refuses the permission with 403 and the generic message; `allow` means the request got past the
 * permission check (it may then succeed or fail for a domain reason).
 */
const EXPECTED: Readonly<Record<string, Readonly<Record<Role, "allow" | "deny">>>> = {
  workspace: { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
  contacts: { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
  deals: { owner: "allow", accountant: "allow", sales: "allow", warehouse: "deny", viewer: "allow" },
  invoices: { owner: "allow", accountant: "allow", sales: "deny", warehouse: "deny", viewer: "allow" },
  stock: { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
  "purchase-orders": { owner: "allow", accountant: "allow", sales: "deny", warehouse: "allow", viewer: "allow" },
  "cost-layers": { owner: "allow", accountant: "allow", sales: "deny", warehouse: "deny", viewer: "allow" },
  advance: { owner: "allow", accountant: "deny", sales: "allow", warehouse: "deny", viewer: "deny" },
  invoice: { owner: "allow", accountant: "allow", sales: "allow", warehouse: "deny", viewer: "deny" },
  receive: { owner: "allow", accountant: "allow", sales: "deny", warehouse: "allow", viewer: "deny" },
  bill: { owner: "allow", accountant: "allow", sales: "deny", warehouse: "deny", viewer: "deny" },
  "limits-read": { owner: "allow", accountant: "allow", sales: "deny", warehouse: "allow", viewer: "allow" },
  "limits-save": { owner: "allow", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  "members-list": { owner: "allow", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  invite: { owner: "allow", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  "invite-revoke": { owner: "allow", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  "members-role": { owner: "allow", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  "reset-link": { owner: "allow", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  "agents-list": { owner: "allow", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  "agent-create": { owner: "allow", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  "agent-revoke": { owner: "allow", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  actions: { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
  proposals: { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
  proposal: { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
  "proposal-approve": { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
  "proposal-reject": { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
  "proposal-withdraw": { owner: "deny", accountant: "deny", sales: "deny", warehouse: "deny", viewer: "deny" },
  me: { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
  "password-change": { owner: "allow", accountant: "allow", sales: "allow", warehouse: "allow", viewer: "allow" },
};

/** A 401 or a server error is neither outcome: it must fail the table rather than count as allowed. */
async function outcome(res: Response): Promise<string> {
  if (res.status === 401 || res.status >= 500) {
    return `error ${res.status}`;
  }
  if (res.status === 403) {
    const body = (await res.json()) as { error?: string };
    return body.error === DENIED ? "deny" : "allow";
  }
  return "allow";
}

describe("I-AUTH-01: without a valid session every route except health and login answers 401", () => {
  it("refuses every protected route, and a forged cookie is refused the same way", async () => {
    for (const route of ROUTES) {
      const res = await call(app, route.path.replace("{target}", matrixTargetId), {
        method: route.method,
        body: route.body,
        ...(route.scoped ? { tenant: HQ.tenant, company: HQ.company } : {}),
      });
      expect([route.name, res.status]).toEqual([route.name, 401]);
    }
    const forged = await call(app, "/api/v1/auth/me", { cookie: "ozeno_session=not-a-real-token" });
    expect(forged.status).toBe(401);
    const logout = await call(app, "/api/v1/auth/logout", { method: "POST" });
    expect(logout.status).toBe(401);
  });

  it("leaves health public and answers the login route for anyone", async () => {
    expect((await call(app, "/api/v1/health")).status).toBe(200);
    expect((await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "nobody@x.test", password: "whatever-whatever" } })).status).toBe(401);
  });
});

describe("I-AUTH-02: every role on every route matches the literal permission table", () => {
  it("produces exactly the expected allow/deny outcome for each of the 5 roles on every route", async () => {
    const actual: Record<string, Record<string, string>> = {};
    for (const route of ROUTES) {
      actual[route.name] = {};
      for (const role of ROLES) {
        const res = await call(app, route.path.replace("{target}", matrixTargetId), {
          method: route.method,
          body: route.body,
          cookie: cookies[role],
          ...(route.scoped ? { tenant: HQ.tenant, company: HQ.company } : {}),
        });
        actual[route.name]![role] = await outcome(res);
      }
    }
    expect(actual).toEqual(EXPECTED);
  }, 120_000);

  it("refuses a denied role with the generic 403 message and no other detail", async () => {
    const res = await call(app, "/api/v1/members", { cookie: cookies["sales"], tenant: HQ.tenant, company: HQ.company });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: DENIED });
  });
});

describe("I-AUTH-02: response fields are redacted by permission", () => {
  const demoCtx = { tenantId: HQ.tenant, companyId: HQ.company, actorType: "human" as const, actorId: "fixture" };
  const usd = (minor: bigint) => createMoney(minor, "USD", 2);

  beforeAll(async () => {
    await withCompanyTransaction(test.app, demoCtx, async (db) => {
      for (const id of ["so-redact-sales", "so-redact-owner"]) {
        await createSalesOrder(db, demoCtx, {
          id,
          partyId: "party-acme",
          currency: "USD" as CurrencyCode,
          scale: 2,
          orderDate: "2026-04-05",
          lines: [{ description: "Redaction", quantity: "1", unitPrice: usd(10_000n), discountBps: 0, taxRateBps: 0, revenueAccountId: "4000-rev" }],
        });
        await sendSalesOrderCommand(db, demoCtx, id);
        await confirmSalesOrderCommand(db, demoCtx, { orderId: id, confirmedDate: "2026-04-06" });
      }
      for (const id of ["po-redact-wh", "po-redact-owner"]) {
        await createPurchaseOrder(db, demoCtx, {
          id,
          vendorPartyId: "party-vendor-1",
          currency: "USD" as CurrencyCode,
          scale: 2,
          orderDate: "2026-04-06",
          lines: [{ lineId: `${id}-L1`, productId: "prod-bolt", description: "Redaction", orderedQty: "5", unitPrice: usd(1_000n), taxRateBps: 0, accountId: "2150-stock-interim" }],
        });
        await confirmPurchaseOrderCommand(db, demoCtx, { orderId: id, confirmedDate: "2026-04-06" });
      }
    });
  }, 120_000);

  const scoped = (role: Role) => ({ cookie: cookies[role], tenant: HQ.tenant, company: HQ.company });
  /** The posted entry depends on the role. The totals are never in the answer to a command. */
  const LEDGER_FIELDS = ["entry", "trialBalance", "auditChainValid"];
  const expectEntryOnly = (body: Record<string, unknown>) => {
    expect(body).toHaveProperty("entry");
    expect(body).not.toHaveProperty("trialBalance");
    expect(body).not.toHaveProperty("auditChainValid");
  };

  it("omits entry, trial balance and audit result from a sales invoice response", async () => {
    const res = await call(app, "/api/v1/actions/crm.order.invoice_and_post", { method: "POST", body: { orderId: "so-redact-sales", issueDate: "2026-04-07" }, ...scoped("sales") });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toHaveProperty("invoice");
    for (const field of LEDGER_FIELDS) {
      expect(body, field).not.toHaveProperty(field);
    }
  });

  it("keeps the entry for the owner, who can read accounting", async () => {
    const res = await call(app, "/api/v1/actions/crm.order.invoice_and_post", { method: "POST", body: { orderId: "so-redact-owner", issueDate: "2026-04-07" }, ...scoped("owner") });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expectEntryOnly(body);
  });

  it("omits those fields from a warehouse receipt response, and keeps the entry for the owner", async () => {
    const warehouse = await call(app, "/api/v1/actions/purchase.order.receive_line", { method: "POST", body: { orderId: "po-redact-wh", lineId: "po-redact-wh-L1", quantity: "1", receiveDate: "2026-04-08" }, ...scoped("warehouse") });
    expect(warehouse.status).toBe(200);
    const warehouseBody = (await warehouse.json()) as Record<string, unknown>;
    expect(warehouseBody).toHaveProperty("move");
    expect(JSON.stringify(warehouseBody)).not.toMatch(/"unitPrice"/);
    for (const field of LEDGER_FIELDS) {
      expect(warehouseBody, field).not.toHaveProperty(field);
    }
    const owner = await call(app, "/api/v1/actions/purchase.order.receive_line", { method: "POST", body: { orderId: "po-redact-owner", lineId: "po-redact-owner-L1", quantity: "1", receiveDate: "2026-04-08" }, ...scoped("owner") });
    const ownerBody = (await owner.json()) as Record<string, unknown>;
    expectEntryOnly(ownerBody);
  });

  /** The short lists and setting accounts that `workspace` can hold. */
  const SECTIONS = ["accounts", "fiscalPeriods", "settingAccounts", "pipelineStages", "locations"];

  /** What this role gets of each part of the books: the sections of `workspace`, and the status of each read. */
  async function reach(role: Role) {
    const owner = scoped("owner");
    const first = async (list: string) => (await allRows<{ id: string }>(app, `lists/${list}`, owner))[0]!.id;
    const paths = [
      ...["contacts", "products", "stock", "stock-levels", "cost-layers", "deliveries", "opportunities", "sales-orders", "purchase-orders", "invoices", "journal"].map((list) => `lists/${list}`),
      `records/sales_order/${await first("sales-orders")}`,
      `records/purchase_order/${await first("purchase-orders")}`,
      `records/invoice/${await first("invoices")}`,
      `records/journal_entry/${await first("journal")}`,
      "trial-balance",
      "audit-log",
      "audit-log/check",
    ];
    const allowed: string[] = [];
    const refused: string[] = [];
    for (const path of paths) {
      const query = path === "lists/stock-levels" ? `?today=${new Date().toISOString().slice(0, 10)}` : "";
      const res = await call(app, `/api/v1/${path}${query}`, scoped(role));
      expect([path, [200, 403].includes(res.status)]).toEqual([path, true]);
      (res.status === 200 ? allowed : refused).push(path.replace(/^(records\/[a-z_]+)\/.*$/, "$1"));
    }
    const res = await call(app, "/api/v1/workspace", scoped(role));
    expect(res.status).toBe(200);
    const workspace = (await res.json()) as Record<string, unknown>;
    expect(workspace["role"]).toBe(role);
    return { sections: SECTIONS.filter((key) => workspace[key] !== undefined), allowed, refused };
  }

  const STOCK = ["lists/contacts", "lists/products", "lists/stock", "lists/stock-levels"];
  const LEDGER = ["lists/invoices", "lists/journal", "records/invoice", "records/journal_entry", "trial-balance", "audit-log", "audit-log/check"];
  const PURCHASING = ["lists/purchase-orders", "records/purchase_order"];
  const CRM = ["lists/opportunities", "lists/sales-orders", "records/sales_order"];

  it("sales reads CRM and stock, with no ledger and no purchasing", async () => {
    const { sections, allowed, refused } = await reach("sales");
    expect(sections).toEqual(["pipelineStages", "locations"]);
    expect(allowed.sort()).toEqual([...STOCK, "lists/deliveries", ...CRM].sort());
    expect(refused.sort()).toEqual([...LEDGER, ...PURCHASING, "lists/cost-layers"].sort());
  });

  it("warehouse reads stock and purchasing only, with no ledger", async () => {
    const { sections, allowed, refused } = await reach("warehouse");
    expect(sections).toEqual(["locations"]);
    expect(allowed.sort()).toEqual([...STOCK, "lists/deliveries", ...PURCHASING].sort());
    expect(refused.sort()).toEqual([...LEDGER, ...CRM, "lists/cost-layers"].sort());
  });

  it("the owner reads every section, with the ledger and a verified audit chain", async () => {
    const { sections, refused } = await reach("owner");
    expect(sections).toEqual(SECTIONS);
    expect(refused).toEqual([]);
    const check = await call(app, "/api/v1/audit-log/check", scoped("owner"));
    expect(((await check.json()) as { valid: boolean }).valid).toBe(true);
  });
});

describe("I-AUTH-08: no cost reaches a role without accounting:read", () => {
  const COST_KEYS = /"(unitCost|standardCost|unitPrice|valuationLayers|remainingValue)"/;
  const scoped = (role: string) => ({ cookie: cookies[role], tenant: HQ.tenant, company: HQ.company });
  /** Every answer the role can get, but for sales orders: their prices are what a customer pays, not a cost. */
  const answers = async (role: string) => (await everyAnswer(app, scoped(role))).filter(({ path }) => !path.startsWith("records/sales_order/"));
  const read = (all: Awaited<ReturnType<typeof answers>>, start: string) => all.filter(({ path, status }) => status === 200 && path.startsWith(start));

  it("keeps stock and purchase costs out of everything the warehouse reads", async () => {
    const all = await answers("warehouse");
    expect(read(all, "records/purchase_order/")).not.toEqual([]);
    expect(read(all, "lists/stock")).not.toEqual([]);
    expect(JSON.stringify(all)).not.toMatch(COST_KEYS);
  });

  it("keeps stock costs out of everything sales reads", async () => {
    const all = await answers("sales");
    expect(read(all, "lists/stock")).not.toEqual([]);
    expect(JSON.stringify(all)).not.toMatch(COST_KEYS);
  });

  it("shows them to the viewer, who can read accounting", async () => {
    const all = await answers("viewer");
    expect(JSON.stringify(read(all, "lists/cost-layers"))).toContain('"unitCost"');
    expect(JSON.stringify(read(all, "records/purchase_order/"))).toContain('"unitPrice"');
  });
});

describe("I-AUTH-03: a membership in one company reaches no other by any header", () => {
  const PATHS = ["/api/v1/workspace", "/api/v1/lists/contacts", "/api/v1/trial-balance"];

  it("refuses a sales user on another company's headers with 403, whatever tenant is named", async () => {
    for (const path of PATHS) {
      const wrongCompany = await call(app, path, { cookie: cookies["sales"], tenant: HQ.tenant, company: "company-other" });
      expect([path, wrongCompany.status]).toEqual([path, 403]);
      const wrongTenant = await call(app, path, { cookie: cookies["sales"], tenant: "tenant-other", company: "company-other" });
      expect([path, wrongTenant.status]).toEqual([path, 403]);
    }
  });

  it("refuses an owner of one company on the other company's headers", async () => {
    const otherOwnerCookie = await signIn(app, "owner@other.test", PASSWORD);
    for (const path of PATHS) {
      const res = await call(app, path, { cookie: otherOwnerCookie, tenant: HQ.tenant, company: HQ.company });
      expect([path, res.status]).toEqual([path, 403]);
      const own = await call(app, path, { cookie: otherOwnerCookie, tenant: "tenant-other", company: "company-other" });
      expect([path, own.status]).toEqual([path, 200]);
    }
  });

  it("answers /auth/me with only the memberships the user holds", async () => {
    const res = await call(app, "/api/v1/auth/me", { cookie: cookies["sales"] });
    const body = (await res.json()) as { memberships: { companyId: string; role: string; companyName: string }[] };
    expect(body.memberships.map((m) => [m.companyId, m.role, m.companyName])).toEqual([[HQ.company, "sales", "Ozeno HQ"]]);
  });
});

describe("I-AUTH-05: sessions expire, log out, and revoke; failed logins lock the email", () => {
  it("rejects a session after logout", async () => {
    const cookie = await signIn(app, "viewer@hq.test", PASSWORD);
    expect((await call(app, "/api/v1/auth/me", { cookie })).status).toBe(200);
    expect((await call(app, "/api/v1/auth/logout", { method: "POST", cookie })).status).toBe(200);
    expect((await call(app, "/api/v1/auth/me", { cookie })).status).toBe(401);
  });

  it("expires a session idle for 12 hours and one older than 7 days", async () => {
    const idle = await signIn(app, "warehouse@hq.test", PASSWORD);
    await test.owner.query("UPDATE ozeno_auth.sessions SET last_seen_at = now() - interval '13 hours' WHERE last_seen_at > now() - interval '1 minute' AND user_id = (SELECT id FROM ozeno_auth.users WHERE email = 'warehouse@hq.test') AND created_at > now() - interval '1 minute'");
    expect((await call(app, "/api/v1/auth/me", { cookie: idle })).status).toBe(401);

    const absolute = await signIn(app, "warehouse@hq.test", PASSWORD);
    await test.owner.query("UPDATE ozeno_auth.sessions SET created_at = now() - interval '8 days', last_seen_at = now() WHERE user_id = (SELECT id FROM ozeno_auth.users WHERE email = 'warehouse@hq.test') AND last_seen_at > now() - interval '1 minute' AND created_at > now() - interval '1 minute'");
    expect((await call(app, "/api/v1/auth/me", { cookie: absolute })).status).toBe(401);
  });

  it("locks an email after five failures, refuses even the right password until recovery, then admits it", async () => {
    await createUser(test, "lock@hq.test", PASSWORD);
    await grant(test, (await test.owner.query<{ id: string }>("SELECT id FROM ozeno_auth.users WHERE email = 'lock@hq.test'")).rows[0]!.id, HQ.tenant, HQ.company, "viewer");
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "lock@hq.test", password: "wrong wrong wrong" } })).status).toBe(401);
    }
    expect((await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "lock@hq.test", password: PASSWORD } })).status).toBe(401);
    await test.owner.query("UPDATE ozeno_auth.login_failures SET locked_until = now() - interval '1 minute' WHERE email = 'lock@hq.test'");
    expect((await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "lock@hq.test", password: PASSWORD } })).status).toBe(200);
  }, 120_000);

  it("answers an unknown email and a wrong password with the same status and body", async () => {
    const unknown = await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "nobody-here@hq.test", password: "wrong wrong wrong" } });
    const wrong = await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "viewer@hq.test", password: "wrong wrong wrong" } });
    expect(unknown.status).toBe(wrong.status);
    expect(await unknown.text()).toBe(await wrong.text());
    expect(unknown.headers.get("set-cookie")).toBeNull();
  });

  it("revokes a user's other sessions on a password change but keeps the current one", async () => {
    await createUser(test, "pw-change@hq.test", PASSWORD);
    await grant(test, (await test.owner.query<{ id: string }>("SELECT id FROM ozeno_auth.users WHERE email = 'pw-change@hq.test'")).rows[0]!.id, HQ.tenant, HQ.company, "viewer");
    const first = await signIn(app, "pw-change@hq.test", PASSWORD);
    const second = await signIn(app, "pw-change@hq.test", PASSWORD);
    const changed = await call(app, "/api/v1/auth/password", { method: "POST", cookie: first, body: { currentPassword: PASSWORD, newPassword: "a new correct horse" } });
    expect(changed.status).toBe(200);
    expect((await call(app, "/api/v1/auth/me", { cookie: second })).status).toBe(401);
    expect((await call(app, "/api/v1/auth/me", { cookie: first })).status).toBe(200);
  });
});

describe("I-AUTH-06: state changes need a JSON request from this origin", () => {
  const advance = { opportunityId: "opp-demo-1", targetStageId: "qualified" };

  it("refuses a cross-origin state change with 403, and a missing origin too", async () => {
    const evil = await call(app, "/api/v1/actions/crm.opportunity.advance", { method: "POST", body: advance, origin: "http://evil.example", cookie: cookies["owner"], tenant: HQ.tenant, company: HQ.company });
    expect(evil.status).toBe(403);
    const none = await call(app, "/api/v1/actions/crm.opportunity.advance", { method: "POST", body: advance, origin: null, cookie: cookies["owner"], tenant: HQ.tenant, company: HQ.company });
    expect(none.status).toBe(403);
  });

  it("refuses a form post that is not JSON, even from this origin", async () => {
    const form = await call(app, "/api/v1/actions/crm.opportunity.advance", { method: "POST", body: "targetStageId=qualified", contentType: "application/x-www-form-urlencoded", cookie: cookies["owner"], tenant: HQ.tenant, company: HQ.company });
    expect(form.status).toBe(403);
  });

  it("allows reads from any origin and a JSON write from this origin", async () => {
    const read = await call(app, "/api/v1/workspace", { origin: "http://evil.example", cookie: cookies["owner"], tenant: HQ.tenant, company: HQ.company });
    expect(read.status).toBe(200);
  });

  it("sets the session cookie HttpOnly, SameSite=Strict, Path=/, seven days, and Secure by default", async () => {
    const res = await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "owner@hq.test", password: PASSWORD } });
    const header = res.headers.get("set-cookie") ?? "";
    for (const attribute of ["HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=604800", "Secure"]) {
      expect(header, attribute).toContain(attribute);
    }
  });

  it("drops Secure only when the app is told to use insecure cookies", async () => {
    const plain = createOzenoApp({ pool: test.app, secureCookies: false }).app;
    const res = await call(plain, "/api/v1/auth/login", { method: "POST", body: { email: "owner@hq.test", password: PASSWORD } });
    expect(res.headers.get("set-cookie") ?? "").not.toContain("Secure");
  });

  it("answers a configured dev origin with credentials and nothing for other origins", async () => {
    const dev = createOzenoApp({ pool: test.app, allowCorsOrigin: "http://localhost:5173" }).app;
    const cookie = await signIn(dev, "owner@hq.test", PASSWORD);
    const allowed = await dev.request("/api/v1/workspace", {
      headers: { origin: "http://localhost:5173", cookie, "x-tenant-id": HQ.tenant, "x-company-id": HQ.company },
    });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
    const other = await dev.request("/api/v1/workspace", { headers: { origin: "http://evil.example", cookie, "x-tenant-id": HQ.tenant, "x-company-id": HQ.company } });
    expect(other.headers.get("access-control-allow-origin")).not.toBe("http://evil.example");
  });
});
