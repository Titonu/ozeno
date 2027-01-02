import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrencyCode } from "@ozeno/kernel";
import { createMoney, type SecurityContext } from "@ozeno/kernel";
import { createAccount, loadAuditChain, recordChanges, ROLE_PERMISSIONS, runCommand, type AuthorizedContext, type Role } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createDraftInvoice } from "@ozeno/accounting/pg";
import { createOpportunity, createSalesOrder } from "@ozeno/crm/pg";
import { findDefaultLocation } from "@ozeno/inventory/pg";
import { createPurchaseOrder } from "@ozeno/purchase/pg";
import { COMMANDS } from "../../src/actions.js";
import { createOzenoApp } from "../../src/app.js";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "./seed-fixture.js";
import { allRows, call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle, everyAnswer } from "./fixtures.js";

/** specs/setup.spec.md §9, over HTTP. */

const PASSWORD = "correct horse battery";
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];
const HQ = { tenant: DEMO_TENANT_ID, company: DEMO_COMPANY_ID };
const SETUP = { firstMonth: "2026-07", warehouseCode: "MAIN", warehouseName: "Main warehouse" };
const usd = (minor: bigint) => createMoney(minor, "USD", 2);

interface Scope {
  readonly tenant: string;
  readonly company: string;
}

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
const users: Record<string, string> = {};
let created = 0;

const actor = (scope: Scope): SecurityContext => ({ tenantId: scope.tenant, companyId: scope.company, actorType: "human", actorId: "fixture" });
const run = (role: string, action: string, input: unknown, scope: Scope = HQ) =>
  call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, cookie: cookies[role], ...scope });

async function ok(role: string, action: string, input: unknown, scope: Scope = HQ): Promise<Record<string, unknown>> {
  const res = await run(role, action, input, scope);
  const body = (await res.json()) as Record<string, unknown>;
  expect([action, res.status, body["error"]]).toEqual([action, 200, undefined]);
  return body;
}

async function emptyCompany(): Promise<Scope> {
  const scope = { tenant: HQ.tenant, company: `company-${++created}` };
  await provisionCompany(test, scope.tenant, scope.company, `Company ${created}`);
  for (const role of ROLES) {
    await grant(test, users[role]!, scope.tenant, scope.company, role);
  }
  return scope;
}

async function rows(table: string, scope: Scope = HQ): Promise<readonly Record<string, unknown>[]> {
  return (await test.owner.query(`SELECT * FROM ozeno."${table}" WHERE tenant_id = $1 AND company_id = $2`, [scope.tenant, scope.company])).rows as Record<string, unknown>[];
}

/** What a proposal is allowed to add to. */
const PROPOSAL_TABLES = ["proposals", "proposal_previews", "proposal_subjects", "audit_events"];

/** Every row of the company, bookkeeping included, except in the tables left out. */
async function state(scope: Scope = HQ, leftOut: readonly string[] = []): Promise<string> {
  const tables = await test.owner.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'ozeno' AND tablename <> 'schema_migrations' ORDER BY 1");
  const out: string[] = [];
  for (const { name } of tables.rows.filter((table) => !leftOut.includes(table.name))) {
    out.push(name, ...(await rows(name, scope)).map((row) => JSON.stringify(row)).sort());
  }
  return out.join("\n");
}

const workspace = async (role: string, scope: Scope = HQ) => {
  const res = await call(app, "/api/v1/workspace", { cookie: cookies[role], ...scope });
  expect([role, res.status]).toEqual([role, 200]);
  return (await res.json()) as Record<string, unknown>;
};

async function newAgent(permissions: readonly string[] = AGENT_PERMISSIONS, scope: Scope = HQ): Promise<string> {
  const res = await call(app, "/api/v1/agents", { method: "POST", body: { name: `Agent ${++created}`, permissions }, cookie: cookies["owner"], ...scope });
  return ((await res.json()) as { token: string }).token;
}
const asAgent = (token: string, path: string, body?: unknown) =>
  app.request(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** What one action needs to run on the demo company, so every rule below covers every action. */
interface Sample {
  readonly roles: readonly Role[];
  /** What an agent may send, or null when the action is for people only. */
  readonly agent: (() => Promise<Record<string, unknown>>) | null;
  /** What a person may send. The agent's input when left out. */
  readonly person?: () => Promise<Record<string, unknown>>;
  /** The refusal to send the same request again, for an action that creates a record with a chosen id. */
  readonly creates?: string;
  /** Needs a company of its own that is not set up. */
  readonly empty?: true;
}

const unique = (prefix: string) => `${prefix}-${++created}`;
const contact = async () => (await ok("owner", "crm.contact.create", { id: randomUUID(), kind: "organization", name: unique("Contact") }))["id"] as string;
const account = async () => (await ok("owner", "accounting.account.create", { id: randomUUID(), code: unique("7"), name: "Travel", type: "expense" }))["id"] as string;
const product = async () =>
  ((await ok("owner", "inventory.product.create", { id: randomUUID(), sku: unique("SKU"), name: "Widget", uom: "unit", costingMethod: "fifo" }))["product"] as { id: string }).id;

async function salesOrder(partyId = "party-acme", status: "draft" | "confirmed" = "confirmed"): Promise<string> {
  const id = unique("so");
  await tx(test, actor(HQ), (db) =>
    createSalesOrder(db, actor(HQ), { id, partyId, currency: "USD" as CurrencyCode, scale: 2, orderDate: "2026-04-05", lines: [{ description: "Work", quantity: "1", unitPrice: usd(10_000n), discountBps: 0, taxRateBps: 0, revenueAccountId: "4000-rev" }] }),
  );
  if (status === "draft") {
    return id;
  }
  await test.owner.query("UPDATE ozeno.sales_orders SET status = 'sent' WHERE id = $1", [id]);
  await test.owner.query("UPDATE ozeno.sales_orders SET status = 'confirmed' WHERE id = $1", [id]);
  return id;
}

async function purchaseOrder(productId = "prod-bolt", vendorPartyId = "party-vendor-1", accountId = "2150-stock-interim", status: "rfq" | "confirmed" = "confirmed"): Promise<string> {
  const id = unique("po");
  await tx(test, actor(HQ), (db) =>
    createPurchaseOrder(db, actor(HQ), { id, vendorPartyId, currency: "USD" as CurrencyCode, scale: 2, orderDate: "2026-04-06", lines: [{ lineId: `${id}-L1`, productId, description: "Titanium Bolt", orderedQty: "10", unitPrice: usd(12_345n), taxRateBps: 0, accountId }] }),
  );
  if (status === "rfq") {
    return id;
  }
  await test.owner.query("UPDATE ozeno.purchase_orders SET status = 'sent' WHERE id = $1", [id]);
  await test.owner.query("UPDATE ozeno.purchase_orders SET status = 'confirmed' WHERE id = $1", [id]);
  return id;
}
async function postedBill(): Promise<string> {
  const input = { id: randomUUID(), partyId: "party-vendor-1", issueDate: "2026-04-07", lines: [{ description: "Cleaning", quantity: "1", unitPriceMinor: "12345", taxRateBps: 0, accountId: "5200-inv-loss" }] };
  await ok("owner", "accounting.bill.post", input);
  return input.id;
}
async function payment(): Promise<string> {
  const id = randomUUID();
  await ok("owner", "accounting.payment.record", { id, invoiceId: await postedBill(), amountMinor: "12345", paymentDate: "2026-04-10", accountId: "1010-cash" });
  return id;
}
const receipt = async () => {
  const orderId = await purchaseOrder();
  return { orderId, lineId: `${orderId}-L1`, quantity: "2", receiveDate: "2026-04-08" };
};
const details = { email: "canary@private.test", phone: "+62 811 000 111" };
const CANARY_NAME = "Canary Lastname";
const newContact = async () => ({ id: randomUUID(), kind: "person", name: CANARY_NAME });

const SAMPLES: Readonly<Record<string, Sample>> = {
  "company.setup": { roles: ["owner"], agent: null, person: async () => SETUP, empty: true },
  "crm.contact.create": { roles: ["owner", "sales"], agent: newContact, person: async () => ({ ...(await newContact()), ...details }), creates: "parties" },
  "crm.contact.update": { roles: ["owner", "sales"], agent: null, person: async () => ({ contactId: await contact(), name: CANARY_NAME, ...details }) },
  "purchase.contact.create": { roles: ["owner", "accountant"], agent: newContact, person: async () => ({ ...(await newContact()), ...details }), creates: "parties" },
  "purchase.contact.update": { roles: ["owner", "accountant"], agent: null, person: async () => ({ contactId: await contact(), name: CANARY_NAME, ...details }) },
  "inventory.product.create": {
    roles: ["owner", "warehouse"],
    agent: async () => ({ id: randomUUID(), sku: unique("SKU"), name: "Widget", uom: "unit", costingMethod: "avco", barcode: unique("899") }),
    creates: "products",
  },
  "inventory.product.update": { roles: ["owner", "warehouse"], agent: async () => ({ productId: await product(), name: "Better widget" }) },
  "accounting.account.create": { roles: ["owner", "accountant"], agent: async () => ({ id: randomUUID(), code: unique("6"), name: "Rent", type: "expense" }), creates: "accounts" },
  "accounting.account.update": { roles: ["owner", "accountant"], agent: async () => ({ accountId: await account(), name: "Travel and hotels", isActive: false }) },
  "accounting.period.open_year": {
    roles: ["owner", "accountant"],
    agent: null,
    person: async () => {
      const next = await test.owner.query<{ next: string }>("SELECT (max(end_date) + 1)::text AS next FROM ozeno.fiscal_periods WHERE tenant_id = $1 AND company_id = $2", [HQ.tenant, HQ.company]);
      return { startDate: next.rows[0]!.next };
    },
  },
  "accounting.period.close": { roles: ["owner", "accountant"], agent: null, person: async () => ({ periodId: "fy2026" }) },
  "crm.opportunity.advance": {
    roles: ["owner", "sales"],
    agent: async () => {
      const id = unique("opp");
      await tx(test, actor(HQ), (db) =>
        createOpportunity(db, actor(HQ), { id, partyId: "party-acme", ownerId: "x", title: "Factory rollout", stageId: "lead", expectedRevenue: usd(777_77n), probabilityBps: 1000, probabilitySource: "stage_default" }),
      );
      return { opportunityId: id, targetStageId: "qualified" };
    },
  },
  "crm.opportunity.create": {
    roles: ["owner", "sales"],
    agent: async () => ({ id: randomUUID(), partyId: "party-acme", title: "New line", expectedRevenueMinor: "77777", expectedCloseDate: "2026-09-30" }),
    creates: "opportunities",
  },
  "crm.order.create": {
    roles: ["owner", "sales"],
    agent: async () => ({ id: randomUUID(), partyId: "party-acme", orderDate: "2026-04-05", lines: [{ description: "Work", quantity: "1.5", unitPriceMinor: "12345", taxRateBps: 1100 }] }),
    creates: "sales_orders",
  },
  "crm.order.confirm": { roles: ["owner", "sales"], agent: async () => ({ orderId: await salesOrder("party-acme", "draft"), confirmedDate: "2026-04-06" }) },
  "crm.order.cancel": { roles: ["owner", "sales"], agent: async () => ({ orderId: await salesOrder() }) },
  "purchase.order.create": {
    roles: ["owner", "accountant"],
    agent: async () => ({ id: randomUUID(), vendorPartyId: "party-vendor-1", orderDate: "2026-04-06", lines: [{ productId: "prod-bolt", quantity: "10", unitPriceMinor: "12345", taxRateBps: 0 }] }),
    creates: "purchase_orders",
  },
  "purchase.order.confirm": { roles: ["owner", "accountant"], agent: async () => ({ orderId: await purchaseOrder("prod-bolt", "party-vendor-1", "2150-stock-interim", "rfq"), confirmedDate: "2026-04-07" }) },
  "purchase.order.cancel": { roles: ["owner", "accountant"], agent: async () => ({ orderId: await purchaseOrder() }) },
  "accounting.bill.post": {
    roles: ["owner", "accountant"],
    agent: async () => ({ id: randomUUID(), partyId: "party-vendor-1", issueDate: "2026-04-07", dueDate: "2026-05-07", lines: [{ description: "Cleaning", quantity: "1", unitPriceMinor: "12345", taxRateBps: 1000, accountId: "5200-inv-loss" }] }),
    creates: "invoices",
  },
  "accounting.payment.record": {
    roles: ["owner", "accountant"],
    agent: async () => ({ id: randomUUID(), invoiceId: await postedBill(), amountMinor: "10000", paymentDate: "2026-04-10", accountId: "1010-cash" }),
    creates: "journal_entries",
  },
  "accounting.payment.reverse": { roles: ["owner", "accountant"], agent: async () => ({ paymentId: await payment(), reversalDate: "2026-04-11" }) },
  "accounting.invoice.void": { roles: ["owner", "accountant"], agent: async () => ({ invoiceId: await postedBill(), voidDate: "2026-04-08" }) },
  "accounting.journal.post": {
    roles: ["owner", "accountant"],
    agent: async () => ({
      id: randomUUID(),
      entryDate: "2026-04-10",
      memo: "Bank fee",
      lines: [
        { accountId: "5200-inv-loss", side: "debit", amountMinor: "500" },
        { accountId: "1010-cash", side: "credit", amountMinor: "500" },
      ],
    }),
    creates: "journal_entries",
  },
  "accounting.opening_invoice.post": {
    roles: ["owner", "accountant"],
    agent: async () => ({ id: randomUUID(), direction: "customer_invoice", partyId: "party-acme", description: "Old invoice 88", issueDate: "2025-11-20", dueDate: "2025-12-20", postingDate: "2026-01-01", amountMinor: "77777" }),
    creates: "invoices",
  },
  "inventory.opening_stock.post": {
    roles: ["owner"],
    agent: async () => ({ id: randomUUID(), productId: "prod-bolt", quantity: "3", unitCostMinor: "12345", postingDate: "2026-01-01" }),
    creates: "stock_moves",
  },
  "inventory.stock.write_off": {
    roles: ["owner", "warehouse"],
    agent: async () => ({ id: randomUUID(), productId: "prod-sensor", quantity: "1", writeOffDate: "2026-04-12", reason: "Broken in transport" }),
    creates: "stock_moves",
  },
  "inventory.reorder_rule.set": {
    roles: ["owner", "warehouse"],
    agent: async () => ({ productId: await product(), minQty: "1", targetQty: "5" }),
  },
  "inventory.reorder_rule.remove": {
    roles: ["owner", "warehouse"],
    agent: async () => {
      const productId = await product();
      await ok("owner", "inventory.reorder_rule.set", { productId, minQty: "1", targetQty: "5" });
      return { productId };
    },
  },
  "crm.order.deliver_line": {
    roles: ["owner", "warehouse"],
    agent: async () => {
      const orderId = randomUUID();
      await ok("owner", "crm.order.create", { id: orderId, partyId: "party-acme", orderDate: "2026-04-05", lines: [{ productId: "prod-sensor", description: "Sensor at 123.45 each", quantity: "2", unitPriceMinor: "12345", taxRateBps: 0 }] });
      await ok("owner", "crm.order.confirm", { orderId, confirmedDate: "2026-04-06" });
      return { id: randomUUID(), orderId, lineNo: 1, quantity: "1", deliveryDate: "2026-04-07" };
    },
    creates: "stock_moves",
  },
  "accounting.default_accounts.save": { roles: ["owner", "accountant"], agent: null, person: async () => ({ salesAccountId: "4000-rev", openingBalanceAccountId: "3000-opening" }) },
  "crm.order.invoice_and_post": { roles: ["owner", "accountant", "sales"], agent: async () => ({ orderId: await salesOrder(), issueDate: "2026-04-07" }) },
  "purchase.order.receive_line": { roles: ["owner", "accountant", "warehouse"], agent: receipt },
  "purchase.order.bill_and_post": {
    roles: ["owner", "accountant"],
    agent: async () => {
      const input = await receipt();
      await ok("owner", "purchase.order.receive_line", input);
      return { orderId: input.orderId, issueDate: "2026-04-09", lines: [{ lineId: input.lineId, billedQty: "2", billedUnitPriceMinor: "12345" }] };
    },
  },
};
const inputFor = (sample: Sample) => (sample.person ?? sample.agent)!();
/** Closing the year makes every later posting in 2026 fail, so it runs last. */
const ordered = Object.entries(SAMPLES).sort(([a], [b]) => Number(a === "accounting.period.close") - Number(b === "accounting.period.close"));

/** The table below closes the demo's year. The tests after it still need to post in it. */
async function reopenPeriods(): Promise<void> {
  await test.owner.query("ALTER TABLE ozeno.fiscal_periods DISABLE TRIGGER keep_period_closed");
  await test.owner.query("UPDATE ozeno.fiscal_periods SET status = 'open' WHERE company_id = $1", [HQ.company]);
  await test.owner.query("ALTER TABLE ozeno.fiscal_periods ENABLE TRIGGER keep_period_closed");
}

beforeAll(async () => {
  test = await createTestDatabase();
  await provisionCompany(test, HQ.tenant, HQ.company, "Demo");
  await seedDemoWorkspace(test.app, { ...actor(HQ), actorType: "system", actorId: "seed" });
  ({ app } = createOzenoApp({ pool: test.app, secureCookies: false, log: () => undefined }));
  for (const role of ROLES) {
    users[role] = await createUser(test, `${role}@setup.test`, PASSWORD);
    await grant(test, users[role], HQ.tenant, HQ.company, role);
    cookies[role] = await signIn(app, `${role}@setup.test`, PASSWORD);
  }
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("I-SET-01: setup creates everything or nothing, once", () => {
  it("gives an empty company what it needs to post, and can never run again", async () => {
    const scope = await emptyCompany();
    expect(await workspace("warehouse", scope)).toMatchObject({ needsSetup: true });
    await ok("owner", "company.setup", SETUP, scope);
    expect(await workspace("warehouse", scope)).toMatchObject({ needsSetup: false });

    const periods = (await test.owner.query<{ s: string; e: string; status: string }>("SELECT start_date::text AS s, end_date::text AS e, status FROM ozeno.fiscal_periods WHERE company_id = $1 ORDER BY 1", [scope.company])).rows;
    expect(periods).toHaveLength(12);
    expect(periods[0]).toEqual({ s: "2026-07-01", e: "2026-07-31", status: "open" });
    expect(periods[7]).toEqual({ s: "2027-02-01", e: "2027-02-28", status: "open" });
    expect(periods[11]).toEqual({ s: "2027-06-01", e: "2027-06-30", status: "open" });

    const accounts = new Map((await rows("accounts", scope)).map((row) => [row["id"], row]));
    const [posting] = await rows("posting_settings", scope);
    const [stock] = await rows("inventory_settings", scope);
    const typeOf = (id: unknown) => accounts.get(id)?.["type"];
    expect(
      [posting!["ar_account_id"], posting!["tax_receivable_account_id"], posting!["ap_account_id"], posting!["tax_payable_account_id"], posting!["sales_account_id"], posting!["opening_balance_account_id"]].map(typeOf),
    ).toEqual(["asset", "asset", "liability", "liability", "revenue", "equity"]);
    expect([stock!["inventory_asset_account_id"], stock!["stock_interim_account_id"], stock!["cogs_account_id"], stock!["inventory_loss_account_id"]].map(typeOf)).toEqual(["asset", "liability", "expense", "expense"]);
    expect(accounts.size).toBe(14);
    expect([...accounts.values()].filter((row) => row["is_cash"]).map((row) => row["name"])).toEqual(["Bank", "Cash"]);
    expect((await rows("locations", scope)).map((row) => row["type"]).sort()).toEqual(["customer", "internal", "internal", "inventory_loss", "vendor"]);
    expect((await rows("pipeline_stages", scope)).length).toBe(6);

    const before = await state(scope);
    expect((await run("owner", "company.setup", SETUP, scope)).status).toBe(409);
    expect((await run("owner", "company.setup", SETUP)).status).toBe(409);
    expect(await state(scope)).toBe(before);
  });

  it("cannot be blocked by an account added too early", async () => {
    const scope = await emptyCompany();
    expect((await run("owner", "accounting.account.create", { code: "1", name: "Bank", type: "asset" }, scope)).status).toBe(409);
    await ok("owner", "company.setup", SETUP, scope);
  });

  it("lets one of two requests through when they arrive together", async () => {
    const scope = await emptyCompany();
    const results = await Promise.all([run("owner", "company.setup", SETUP, scope), run("owner", "company.setup", SETUP, scope)]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await rows("fiscal_periods", scope)).toHaveLength(12);
  });

  it("is refused when any account exists, and leaves nothing behind when a step fails", async () => {
    const some = await emptyCompany();
    await tx(test, actor(some), (db) => createAccount(db, actor(some), { id: "a", code: "1", name: "Bank", type: "asset" }));
    expect((await run("owner", "company.setup", SETUP, some)).status).toBe(409);
    const scope = await emptyCompany();
    const before = await state(scope);
    await test.owner.query("ALTER TABLE ozeno.pipeline_stages RENAME TO pipeline_stages_away");
    try {
      expect((await run("owner", "company.setup", SETUP, scope)).status).toBe(500);
    } finally {
      await test.owner.query("ALTER TABLE ozeno.pipeline_stages_away RENAME TO pipeline_stages");
    }
    expect(await state(scope)).toBe(before);
    for (const wrong of [{ ...SETUP, firstMonth: "2026-13" }, { ...SETUP, warehouseCode: " " }, { ...SETUP, warehouseCode: "A/B" }, { ...SETUP, extra: 1 }]) {
      expect((await run("owner", "company.setup", wrong, scope)).status).toBe(400);
    }
    expect(await state(scope)).toBe(before);
  });
});

describe("default stock location", () => {
  it("is the warehouse's stock room, and the first code for a company without a warehouse record", async () => {
    const scope = await emptyCompany();
    await ok("owner", "company.setup", SETUP, scope);
    const [warehouse] = await rows("warehouses", scope);
    expect(await tx(test, actor(scope), (db) => findDefaultLocation(db, actor(scope), "internal"))).toBe(warehouse!["stock_location_id"]);
    expect(await tx(test, actor(HQ), (db) => findDefaultLocation(db, actor(HQ), "internal"))).toBe("loc-wh-main");
  });
});

describe("I-SET-04, 06 and 07: every action, every role", () => {
  it("has a sample for every registered action", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual([...COMMANDS.keys()].sort());
  });

  it.each(ordered)("%s: refuses other roles without writing, and runs once", async (name, sample) => {
    const scope = sample.empty === true ? await emptyCompany() : HQ;
    const input = await inputFor(sample);
    const before = await state(scope);
    for (const role of ROLES.filter((candidate) => !sample.roles.includes(candidate))) {
      const res = await run(role, name, input, scope);
      expect([role, res.status]).toEqual([role, 403]);
    }
    expect(await state(scope)).toBe(before);
    await ok(sample.roles[sample.roles.length - 1]!, name, input, scope);
    if (sample.creates !== undefined) {
      const after = await state(scope);
      const again = await run("owner", name, input, scope);
      expect([again.status, await again.json()]).toEqual([409, { error: "This record already exists" }]);
      expect(await state(scope)).toBe(after);
      // The same id in capitals is the same id.
      expect((await run("owner", name, { ...input, id: String(input["id"]).toUpperCase() }, scope)).status).toBe(409);
      expect((await run("owner", name, { ...input, id: "not-a-uuid" }, scope)).status).toBe(400);
    }
  });

  it("keeps names, emails and phone numbers out of the log, and says which fields were set", async () => {
    const events = await tx(test, actor(HQ), (db) => loadAuditChain(db, actor(HQ)));
    const all = JSON.stringify(events);
    for (const secret of [CANARY_NAME, details.email, details.phone]) {
      expect(all).not.toContain(secret);
    }
    const update = events.filter((event) => event.entity === "command" && event.recordId === "crm.contact.update").at(-1);
    const payload = JSON.parse(update?.payload ?? "null") as { input: Record<string, unknown>; privateFields: string[] };
    expect(Object.keys(payload.input)).toEqual(["contactId"]);
    expect(payload.privateFields).toEqual(["email", "name", "phone"]);
  });

  it("declares the contact fields private in every action that writes a contact", async () => {
    await reopenPeriods();
    const writers: string[] = [];
    for (const [name, sample] of ordered) {
      const scope = sample.empty === true ? await emptyCompany() : HQ;
      const ctx: AuthorizedContext = { ...actor(scope), permissions: ROLE_PERMISSIONS.owner };
      const command = COMMANDS.get(name)!;
      const input = command.input.parse(await inputFor(sample));
      const { changes } = await tx(test, ctx, (db) => recordChanges(db, () => runCommand(db, ctx, command, input)));
      if (changes.some((change) => change.table === "parties")) {
        writers.push(name);
        expect([name, [...(command.privateFields ?? [])].sort()]).toEqual([name, ["email", "name", "phone"]]);
      }
    }
    expect(writers.sort()).toEqual(["crm.contact.create", "crm.contact.update", "purchase.contact.create", "purchase.contact.update"]);
  });

  it("answers 404 to an action that does not exist, and 403 to any agent", async () => {
    for (const name of ["no.such.action", "constructor", "purchase.settings.save"]) {
      expect((await run("owner", name, {})).status).toBe(404);
    }
    const token = await newAgent();
    expect((await asAgent(token, "/api/v1/actions/crm.contact.create", await newContact())).status).toBe(403);
  });
});

describe("I-SET-05 and 06: what agents may propose", () => {
  beforeAll(() => reopenPeriods());

  it.each(Object.entries(SAMPLES))("%s", async (name, sample) => {
    const token = await newAgent();
    if (sample.agent === null) {
      const res = await asAgent(token, "/api/v1/proposals", { action: name, input: await inputFor(sample) });
      expect(res.status).toBe(404);
      return;
    }
    const input = await sample.agent();
    const before = await state(HQ, PROPOSAL_TABLES);
    // I-MCPS-02 and 03: the tool changes no business row, and gives the same preview and the same audit event as the HTTP route.
    const asTool = await callTool(await mcpClient(app, token), name, { input });
    expect(asTool).toEqual({ value: expect.objectContaining({ status: "pending" }) as unknown });
    const viaTool = (asTool as { value: { id: string; title: string; subject: string; preview: Record<string, unknown> } }).value;
    const res = await asAgent(token, "/api/v1/proposals", { action: name, input });
    const proposal = (await res.json()) as { id: string; subject: string; preview: { version: number; changes: unknown[] } };
    expect([res.status, proposal]).toEqual([201, expect.objectContaining({ status: "pending" })]);
    expect(await state(HQ, PROPOSAL_TABLES)).toBe(before);
    expect([viaTool.subject, { ...viaTool.preview, createdAt: "" }]).toEqual([proposal.subject, { ...proposal.preview, createdAt: "" }]);
    const event = async (id: string) => {
      const found = await test.owner.query<Record<string, unknown>>("SELECT entity, action, actor_type, actor_id, agent_id, payload::text AS payload FROM ozeno.audit_events WHERE entity = 'proposal' AND record_id = $1", [id]);
      return JSON.stringify(found.rows).replaceAll(id, "ID");
    };
    expect(await event(viaTool.id)).toBe(await event(proposal.id));
    expect(await event(viaTool.id)).toContain("submit");
    expect(proposal.subject).toEqual(expect.stringMatching(/\S/));
    // No price or cost, and no id, in the line people scan.
    expect(proposal.subject).not.toMatch(/12,?345|123\.45|100\.00|777|[0-9a-f]{8}-[0-9a-f]{4}-|party-|prod-|so-|po-|opp-/);
    const approved = await call(app, `/api/v1/proposals/${proposal.id}/approve`, { method: "POST", body: { version: proposal.preview.version }, cookie: cookies["owner"], ...HQ });
    expect([approved.status, await approved.json()]).toEqual([200, expect.objectContaining({ status: "approved" })]);
  });

  it("refuses a contact's email or phone number from an agent", async () => {
    const token = await newAgent();
    for (const action of ["crm.contact.create", "purchase.contact.create"]) {
      for (const extra of [{ email: details.email }, { phone: details.phone }]) {
        expect((await asAgent(token, "/api/v1/proposals", { action, input: { ...(await newContact()), ...extra } })).status).toBe(400);
      }
    }
    const listed = (await (await asAgent(token, "/api/v1/actions")).json()) as { actions: { name: string; inputSchema: { properties: object } }[] };
    expect(Object.keys(listed.actions.find((action) => action.name === "crm.contact.create")!.inputSchema.properties).sort()).toEqual(["id", "kind", "name"]);
    const stored = JSON.stringify([await rows("proposals"), await rows("proposal_previews")]);
    expect(stored).toContain(CANARY_NAME);
    expect(stored).not.toContain(details.email);
    expect(stored).not.toContain(details.phone);
  });

  it("shows the subject only to those who may read what it names, and never changes it", async () => {
    const token = await newAgent(["purchase:receive"]);
    const proposal = (await (await asAgent(token, "/api/v1/proposals", { action: "purchase.order.receive_line", input: await receipt() })).json()) as { id: string; subject: string | null };
    expect(proposal.subject).toBeNull();
    const seen = (await (await call(app, `/api/v1/proposals/${proposal.id}`, { cookie: cookies["warehouse"], ...HQ })).json()) as { subject: string };
    expect(seen.subject).toEqual(expect.stringMatching(/^PO \d+, Apex Industrial Supply, 2 Titanium Bolt$/));
    await expect(test.owner.query("UPDATE ozeno.proposals SET subject = 'other' WHERE id = $1", [proposal.id])).rejects.toThrow(/Only the decision/);
  });
});

describe("accounts and periods", () => {
  it("keeps an account the settings use active, and every account's type", async () => {
    for (const id of ["1100-ar", "2200-tax-out", "4000-rev", "1400-inventory", "5200-inv-loss"]) {
      const res = await run("owner", "accounting.account.update", { accountId: id, isActive: false });
      expect([id, res.status, await res.json()]).toEqual([id, 409, { error: expect.stringMatching(/settings/) as unknown, field: "isActive" }]);
    }
    await ok("owner", "accounting.account.update", { accountId: "1100-ar", name: "Receivables" });
    expect((await run("owner", "accounting.account.update", { accountId: "1100-ar", type: "expense" })).status).toBe(400);
    expect((await run("owner", "accounting.account.update", { accountId: "1100-ar" })).status).toBe(400);
    expect((await run("owner", "accounting.account.update", { accountId: "nope", name: "X" })).status).toBe(404);
  });

  it("names the field when a code, SKU or barcode is taken", async () => {
    const taken = await run("owner", "accounting.account.create", { code: "1100", name: "Again", type: "asset" });
    expect([taken.status, await taken.json()]).toEqual([409, { error: 'Another account already has the code "1100"', field: "code" }]);
    const code = await run("owner", "accounting.account.update", { accountId: "1100-ar", code: "1010" });
    expect([code.status, await code.json()]).toMatchObject([409, { field: "code" }]);
    const base = { name: "Bolt", uom: "unit", costingMethod: "fifo" };
    expect(await (await run("owner", "inventory.product.create", { ...base, sku: "BLT-100" })).json()).toMatchObject({ field: "sku" });
    expect(await (await run("owner", "inventory.product.create", { ...base, sku: unique("S"), barcode: "899000100002" })).json()).toMatchObject({ field: "barcode" });
    expect(await (await run("owner", "inventory.product.update", { productId: "prod-sensor", barcode: "899000100002" })).json()).toMatchObject({ field: "barcode" });
  });

  it("refuses standard cost, tracking, and a change of unit or costing method", async () => {
    const base = { sku: unique("S"), name: "Bolt", uom: "unit" };
    for (const input of [{ ...base, costingMethod: "standard" }, { ...base, costingMethod: "fifo", tracking: "lot" }, { ...base, costingMethod: "fifo", standardCost: "1" }]) {
      expect((await run("owner", "inventory.product.create", input)).status).toBe(400);
    }
    for (const change of [{ uom: "box" }, { costingMethod: "avco" }, { sku: "X" }]) {
      expect((await run("owner", "inventory.product.update", { productId: "prod-bolt", ...change })).status).toBe(400);
    }
  });

  it("opens the 12 months after the last period once, and closes only the oldest open period", async () => {
    const scope = await emptyCompany();
    expect((await run("owner", "accounting.period.open_year", { startDate: "2027-07-01" }, scope)).status).toBe(409);
    await ok("owner", "company.setup", SETUP, scope);
    expect((await run("accountant", "accounting.period.open_year", { startDate: "2027-08-01" }, scope)).status).toBe(409);
    await ok("accountant", "accounting.period.open_year", { startDate: "2027-07-01" }, scope);
    expect((await run("accountant", "accounting.period.open_year", { startDate: "2027-07-01" }, scope)).status).toBe(409);
    const periods = (await workspace("accountant", scope))["fiscalPeriods"] as { id: string; startDate: string; endDate: string; status: string }[];
    expect(periods).toHaveLength(24);
    expect(periods[23]).toMatchObject({ startDate: "2028-06-01", endDate: "2028-06-30", status: "open" });
    expect((await run("accountant", "accounting.period.close", { periodId: periods[1]!.id }, scope)).status).toBe(409);
    await ok("accountant", "accounting.period.close", { periodId: periods[0]!.id }, scope);
    expect((await run("accountant", "accounting.period.close", { periodId: periods[0]!.id }, scope)).status).toBe(409);
    expect((await run("accountant", "accounting.period.close", { periodId: "nope" }, scope)).status).toBe(404);
    await ok("accountant", "accounting.period.close", { periodId: periods[1]!.id }, scope);
    expect(await workspace("sales", scope)).not.toHaveProperty("fiscalPeriods");
  });
});

describe("I-SET-09: nothing inactive on a new document", () => {
  it("refuses an inactive contact, account or product", async () => {
    const party = await contact();
    const expense = await account();
    const item = await product();
    await ok("owner", "crm.contact.update", { contactId: party, isActive: false });
    await ok("owner", "accounting.account.update", { accountId: expense, isActive: false });
    await ok("owner", "inventory.product.update", { productId: item, isActive: false });
    const bill = (partyId: string, accountId: string) =>
      tx(test, actor(HQ), (db) =>
        createDraftInvoice(db, actor(HQ), { direction: "vendor_bill", partyId, currency: "USD" as CurrencyCode, scale: 2, issueDate: "2026-04-07", lines: [{ description: "Hotel", quantity: "1", unitPrice: usd(100n), taxRateBps: 0, revenueOrExpenseAccountId: accountId }] }),
      );
    const deal = (partyId: string) =>
      tx(test, actor(HQ), (db) =>
        createOpportunity(db, actor(HQ), { partyId, ownerId: "x", title: "T", stageId: "lead", expectedRevenue: usd(1n), probabilityBps: 1000, probabilitySource: "stage_default" }),
      );
    await expect(bill(party, "5200-inv-loss")).rejects.toThrow(/inactive/);
    await expect(bill("party-acme", expense)).rejects.toThrow(/inactive/);
    await expect(salesOrder(party)).rejects.toThrow(/inactive/);
    await expect(deal(party)).rejects.toThrow(/inactive/);
    await expect(purchaseOrder("prod-bolt", party)).rejects.toThrow(/inactive/);
    await expect(purchaseOrder(item)).rejects.toThrow(/inactive/);
    await expect(purchaseOrder("prod-bolt", "party-vendor-1", expense)).rejects.toThrow(/inactive/);
    await ok("owner", "crm.contact.update", { contactId: party, isActive: true });
    await expect(deal(party)).resolves.toBeDefined();
  });

  it("refuses to invoice an order whose customer was made inactive after it was confirmed", async () => {
    const party = await contact();
    const orderId = await salesOrder(party);
    await ok("owner", "crm.contact.update", { contactId: party, isActive: false });
    const res = await run("owner", "crm.order.invoice_and_post", { orderId, issueDate: "2026-04-07" });
    expect([res.status, await res.json()]).toEqual([409, { error: expect.stringMatching(/inactive/) as unknown }]);
  });
});

describe("the stock list", () => {
  it("shows each place that can hold stock, not the warehouse around it", async () => {
    const scope = await emptyCompany();
    await ok("owner", "company.setup", SETUP, scope);
    await ok("owner", "inventory.product.create", { sku: "A", name: "Widget", uom: "unit", costingMethod: "fifo" }, scope);
    const rows = await allRows<{ readonly locationId: string; readonly onHand: string }>(app, "lists/stock", { cookie: cookies["warehouse"], ...scope });
    const { locations } = (await workspace("warehouse", scope)) as { locations: readonly { id: string; code: string }[] };
    expect(rows.map((row) => [locations.find((place) => place.id === row.locationId)?.code, row.onHand])).toEqual([[`${SETUP.warehouseCode}/Stock`, "0"]]);
  });
});

describe("I-SET-10: no cost without accounting:read", () => {
  it("shows warehouse staff a product without cost fields", async () => {
    const body = await ok("warehouse", "inventory.product.create", { sku: unique("SKU"), name: "Widget", uom: "unit", costingMethod: "fifo" });
    const answers = await everyAnswer(app, { cookie: cookies["warehouse"], ...HQ });
    expect(answers.filter(({ path, status }) => status === 200 && path.startsWith("lists/products"))).not.toEqual([]);
    expect(JSON.stringify([body, answers])).not.toMatch(/cost"|standardCost|unitPrice|valuationLayers/i);
  });
});
