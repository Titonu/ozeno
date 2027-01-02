import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadAuditChain } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { proposalEngine } from "../../src/actions.js";
import { createAgent, revokeAgent } from "../../src/agents.js";
import { loginUser } from "../../src/auth.js";
import { ASSISTANT_NAME, assistantComplete, assistantIdentity, DemoAssistantGoneError, DemoNotReadyError, DemoSignInError, PROPOSALS, runAssistant } from "../../src/demo/assistant.js";
import { productId } from "../../src/demo/base.js";
import { LOW_PRODUCTS } from "../../src/demo/plan.js";
import { buildDemo } from "../../src/demo/build.js";
import { CAST, CAST_KEYS, DEMO_COMPANY, type CastIds } from "../../src/demo/cast.js";
import { demoId } from "../../src/demo/ids.js";
import { contextOf, readAs, type Scope } from "../../src/demo/runner.js";
import { saleId } from "../../src/demo/selling.js";
import { hashNewPassword } from "../../src/password.js";
import { companyMembers, createCompanyWithMembers, type PasswordRecord } from "../../src/provision.js";

/** specs/demo-company.spec.md §3, §6 and §10 for the Assistant chapter: the agent, its proposals and running it again. */

const TODAY = "2026-10-15";
/** DEMO-04: the first and last day of a year, both ends of February, and a month end. */
const DAYS = ["2027-01-01", "2026-12-31", "2027-02-28", "2028-02-29", "2026-04-30"] as const;
const RIGHTS = ["crm:read", "crm:write", "accounting:read", "accounting:write", "purchase:read", "purchase:write", "inventory:read"] as const;
const PASSWORD = "correct horse battery";
const WAITING = ["accounting.payment.record", "crm.contact.create", "purchase.order.create"];

let test: TestDatabase;
let second: TestDatabase | undefined;
let record: PasswordRecord;
let created = 0;

beforeAll(async () => {
  test = await createTestDatabase();
  record = await hashNewPassword(PASSWORD);
}, 240_000);

afterAll(async () => {
  await disposeTestDatabase(test);
  if (second !== undefined) {
    await disposeTestDatabase(second);
  }
}, 240_000);

interface Company {
  readonly scope: Scope;
  readonly ids: CastIds;
}

/** A company with every chapter the people write. */
async function company(database: TestDatabase, companyId = `kayu-raya-${++created}`, options: Parameters<typeof buildDemo>[3] = { today: TODAY }): Promise<Company> {
  const scope = { tenantId: DEMO_COMPANY.tenantId, companyId };
  await createCompanyWithMembers(
    database.owner,
    { ...scope, name: DEMO_COMPANY.name, currency: DEMO_COMPANY.currency, scale: DEMO_COMPANY.scale },
    CAST_KEYS.map((key) => ({ email: CAST[key].email, role: CAST[key].role, record })),
  );
  const members = (await companyMembers(database.owner, scope))!;
  const ids = Object.fromEntries(CAST_KEYS.map((key) => [key, members.find((member) => member.email === CAST[key].email)!.id])) as CastIds;
  expect(await buildDemo(database.app, scope, ids, options)).toBe("built");
  return { scope, ids };
}

const TIMESTAMP_TYPES = new Set([1114, 1184]);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const HASH = /[0-9a-f]{64}/g;

/** Every row of the company, exactly as stored. */
async function content(database: TestDatabase, scope: Scope): Promise<string> {
  const tables = await database.owner.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'ozeno' AND tablename NOT IN ('schema_migrations', 'companies') ORDER BY 1");
  const out: string[] = [];
  for (const { name } of tables.rows) {
    const result = await database.owner.query(`SELECT * FROM ozeno."${name}" WHERE tenant_id = $1 AND company_id = $2`, [scope.tenantId, scope.companyId]);
    out.push(name, ...(result.rows as Record<string, unknown>[]).map((row) => JSON.stringify(row)).sort());
  }
  return out.join("\n");
}

/**
 * What was proposed, about what, and how it was decided, with ids and timestamps blanked. The previews are
 * left out: each holds the moment and the transaction of its own trial run. The input of each proposal
 * is compared here, so the deal the approved one made is the same on both sides.
 */
async function proposed(database: TestDatabase, scope: Scope): Promise<string> {
  const out: string[] = [];
  for (const name of ["proposals", "proposal_subjects"]) {
    const result = await database.owner.query(`SELECT * FROM ozeno."${name}" WHERE tenant_id = $1 AND company_id = $2`, [scope.tenantId, scope.companyId]);
    const blank = new Set(["company_id", ...result.fields.filter((field) => TIMESTAMP_TYPES.has(field.dataTypeID) || field.name.endsWith("_xid")).map((field) => field.name)]);
    out.push(name, ...(result.rows as Record<string, unknown>[]).map((row) => JSON.stringify(row, (key, value: unknown) => (blank.has(key) ? "" : value)).replace(UUID, "id").replace(HASH, "hash")).sort());
  }
  return out.join("\n");
}

const agents = async (database: TestDatabase, scope: Scope): Promise<readonly { id: string; name: string }[]> =>
  (await database.owner.query<{ id: string; name: string }>("SELECT id, name FROM ozeno_auth.agents WHERE tenant_id = $1 AND company_id = $2", [scope.tenantId, scope.companyId])).rows;

const proposalsOf = async (database: TestDatabase, { scope, ids }: Company) => (await proposalEngine.list(database.app, contextOf(scope, ids, "sari"))).proposals.filter((each) => each.agent.name === ASSISTANT_NAME);

const order = z.object({ status: z.string() });
const rows = z.object({ rows: z.array(z.object({ id: z.string() }).loose()) });

/** DEMO-06, the Approvals row: three proposals wait, one was approved and one rejected with its reason. */
async function expectApprovals(built: Company): Promise<void> {
  const found = await proposalsOf(test, built);
  expect(found).toHaveLength(PROPOSALS.length);
  expect(found.filter((each) => each.status === "pending").map((each) => each.action).sort()).toEqual(WAITING);
  expect(found.filter((each) => each.status === "approved").map((each) => [each.action, each.decidedBy])).toEqual([["crm.opportunity.create", built.ids.dewi]]);
  expect(found.filter((each) => each.status === "rejected").map((each) => [each.action, each.decidedBy, (each.decisionReason ?? "").length > 10])).toEqual([["crm.order.cancel", built.ids.dewi, true]]);
  // Each says why, in the agent's own words, and names what it is about.
  expect(found.every((each) => (each.reason ?? "").length > 20 && (each.subject ?? "").length > 0)).toBe(true);
  // Still waiting six days on: a proposal expires after seven.
  const sixDays = Date.now() + 6 * 86_400_000;
  expect(found.filter((each) => each.status === "pending").every((each) => Date.parse(each.expiresAt) > sixDays)).toBe(true);
  expect(await assistantComplete(test.app, built.scope, built.ids)).toBe(true);
}

describe("the demo company's assistant", () => {
  let built: Company;

  it("is not there, and is known to be missing, before its chapter runs", async () => {
    built = await company(test);
    expect(await agents(test, built.scope)).toEqual([]);
    expect(await assistantComplete(test.app, built.scope, built.ids)).toBe(false);
  }, 120_000);

  it("DEMO-06: leaves three proposals waiting, one approved and one rejected with its reason", async () => {
    expect(await runAssistant(test.app, built.scope, built.ids, PASSWORD, TODAY)).toBe(true);
    await expectApprovals(built);
  }, 120_000);

  it("proposes the purchase order for a product that is low, and uses a fixed key for each proposal", async () => {
    const sari = contextOf(built.scope, built.ids, "sari");
    const restock = (await proposalsOf(test, built)).find((each) => each.action === "purchase.order.create")!;
    const input = z.object({ lines: z.array(z.object({ productId: z.string() })) }).parse((await proposalEngine.get(test.app, sari, restock.id)).input);
    expect(LOW_PRODUCTS.map((sku) => productId(sku))).toContain(input.lines[0]?.productId);
    const keys = await test.owner.query<{ key: string }>("SELECT idempotency_key AS key FROM ozeno.proposals WHERE company_id = $1 ORDER BY 1", [built.scope.companyId]);
    expect(keys.rows.map((row) => row.key)).toEqual(PROPOSALS.map((each) => each.key).sort());
  });



  it("changed only what was approved: the waiting and the rejected proposals left the records as they were", async () => {
    const ctx = contextOf(built.scope, built.ids, "sari");
    await tx(test, ctx, async (db) => {
      const read = readAs(db, ctx, "sari");
      // Approved: the deal exists. Rejected: the order is still confirmed.
      expect(rows.parse(await read("crm.opportunity.list", { search: "second café" })).rows.map((row) => row.id)).toEqual([demoId("deal/proposed-kopi-senja")]);
      expect(order.parse(await read("crm.order.get", { orderId: saleId("garis") })).status).toBe("confirmed");
      // Waiting: no order for the oil, no payment on the hotel's invoice, no new contact.
      expect(rows.parse(await read("purchase.order.list", { search: "Toko Cat", status: "rfq" })).rows).toEqual([]);
      expect(rows.parse(await read("accounting.invoice.list", { search: "Hotel Nusa Indah", status: "posted" })).rows).toHaveLength(1);
      expect(rows.parse(await read("contact.list", { search: "Bukit Cemara" })).rows).toEqual([]);
    });
  });

  it("DEMO-05: four people and one agent appear in the audit log, and nobody else but the tool that created the company", async () => {
    const [assistant] = await agents(test, built.scope);
    const ctx = contextOf(built.scope, built.ids, "sari");
    const events = await tx(test, ctx, (db) => loadAuditChain(db, ctx));
    expect(events.filter((event) => event.actorType === "system").map((event) => [event.entity, event.action])).toEqual([["company", "create"]]);
    expect([...new Set(events.filter((event) => event.actorType === "agent").map((event) => event.actorId))]).toEqual([assistant?.id]);
    expect([...new Set(events.filter((event) => event.actorType === "person").map((event) => event.actorId))].sort()).toEqual([built.ids.sari, built.ids.budi, built.ids.dewi, built.ids.agus].sort());
  });

  it("creates one agent with the owner signed in, keeps no session and no more rights than it was given", async () => {
    expect((await agents(test, built.scope)).map((agent) => agent.name)).toEqual([ASSISTANT_NAME]);
    const sessions = await test.owner.query("SELECT 1 FROM ozeno_auth.sessions WHERE user_id = $1", [built.ids.sari]);
    expect(sessions.rows).toEqual([]);
    const granted = await test.owner.query<{ permissions: string[] }>("SELECT permissions FROM ozeno_auth.agents WHERE company_id = $1", [built.scope.companyId]);
    expect([...granted.rows[0]!.permissions].sort()).toEqual(["accounting:read", "accounting:write", "crm:read", "crm:write", "inventory:read", "purchase:read", "purchase:write"]);
  });

  it("DEMO-03: a second run changes no row and adds no agent", async () => {
    const before = await content(test, built.scope);
    expect(await runAssistant(test.app, built.scope, built.ids, PASSWORD, "2026-10-21")).toBe(false);
    expect(await content(test, built.scope)).toBe(before);
    expect(await agents(test, built.scope)).toHaveLength(1);
  }, 60_000);

  it("every waiting proposal can still be approved: nothing after it touched what it depends on", async () => {
    for (const [action, who] of [["accounting.payment.record", "budi"], ["purchase.order.create", "budi"], ["crm.contact.create", "dewi"]] as const) {
      const person = contextOf(built.scope, built.ids, who);
      const waiting = (await proposalsOf(test, built)).find((each) => each.action === action)!;
      const { preview } = await proposalEngine.get(test.app, person, waiting.id);
      expect([action, (await proposalEngine.approve(test.app, person, waiting.id, preview.version)).status]).toEqual([action, "approved"]);
    }
    // Decided by people since, the chapter still counts as built.
    expect(await assistantComplete(test.app, built.scope, built.ids)).toBe(true);
  }, 60_000);

  it("stops when the password does not sign the owner in, and changes nothing", async () => {
    const other = await company(test);
    const before = await content(test, other.scope);
    await expect(runAssistant(test.app, other.scope, other.ids, "not the password at all", TODAY)).rejects.toThrow(DemoSignInError);
    expect(await content(test, other.scope)).toBe(before);
    expect(await agents(test, other.scope)).toEqual([]);
    // Once the wait after the wrong password is over, the chapter is built whole.
    await test.owner.query("UPDATE ozeno_auth.login_failures SET wait_until = now()");
    await runAssistant(test.app, other.scope, other.ids, PASSWORD, TODAY);
    expect(await assistantComplete(test.app, other.scope, other.ids)).toBe(true);
  }, 180_000);

  it("DEMO-03: finishes a chapter that stopped half way, with the assistant it finds", async () => {
    const half = await company(test);
    // As if the build had stopped after the agent and its first two proposals.
    const session = (await loginUser(test.app, CAST.sari.email, PASSWORD))!;
    const agent = assistantIdentity(half.scope, (await createAgent(test.app, session, half.scope, ASSISTANT_NAME, RIGHTS)).id, RIGHTS);
    for (const proposal of PROPOSALS.filter((each) => each.action.startsWith("crm."))) {
      const ctx = contextOf(half.scope, half.ids, "sari");
      const input = await tx(test, ctx, (db) => Promise.resolve(proposal.input(readAs(db, ctx, "sari"), TODAY)));
      await proposalEngine.submit(test.app, agent.context, agent.name, { action: proposal.action, input, reason: proposal.reason, idempotencyKey: proposal.key });
    }
    // The deal's proposal ended before anybody decided it, as one that expires does. It is made and approved again.
    const ended = (await proposalEngine.list(test.app, agent.context)).proposals.find((each) => each.action === "crm.opportunity.create")!;
    await proposalEngine.withdraw(test.app, agent.context, ended.id);
    expect(await assistantComplete(test.app, half.scope, half.ids)).toBe(false);

    await runAssistant(test.app, half.scope, half.ids, PASSWORD, TODAY);
    expect(await assistantComplete(test.app, half.scope, half.ids)).toBe(true);
    expect(await agents(test, half.scope)).toHaveLength(1);
    const found = await proposalsOf(test, half);
    expect(found.map((each) => each.action).sort()).toEqual([...PROPOSALS.map((each) => each.action), "crm.opportunity.create"].sort());
    expect(found.filter((each) => each.status === "withdrawn").map((each) => each.action)).toEqual(["crm.opportunity.create"]);
    expect(found.filter((each) => each.status === "pending").map((each) => each.action).sort()).toEqual(WAITING);
    expect(found.filter((each) => each.status !== "pending").map((each) => [each.action, each.status]).sort()).toEqual([["crm.opportunity.create", "approved"], ["crm.opportunity.create", "withdrawn"], ["crm.order.cancel", "rejected"]]);

    // An assistant that was revoked cannot be finished: its waiting proposals could never be approved.
    const again = (await loginUser(test.app, CAST.sari.email, PASSWORD))!;
    expect(await revokeAgent(test.app, again, half.scope, agent.context.actorId)).toBe(true);
    await expect(runAssistant(test.app, half.scope, half.ids, PASSWORD, TODAY)).rejects.toThrow(DemoAssistantGoneError);
    expect(await agents(test, half.scope)).toHaveLength(1);
  }, 240_000);

  it("refuses a company that lacks a chapter its proposals are about, before it creates anything", async () => {
    const part = await company(test, undefined, { today: TODAY, chapters: ["buying", "stock"] });
    const before = await content(test, part.scope);
    await expect(runAssistant(test.app, part.scope, part.ids, PASSWORD, TODAY)).rejects.toThrow(DemoNotReadyError);
    expect(await content(test, part.scope)).toBe(before);
    expect(await agents(test, part.scope)).toEqual([]);
  }, 120_000);

  it("refuses a day no open period holds, before it creates anything, and is then built for the right day", async () => {
    const old = await company(test, undefined, { today: "2026-12-31" });
    const before = await content(test, old.scope);
    await expect(runAssistant(test.app, old.scope, old.ids, PASSWORD, "2027-01-02")).rejects.toThrow(/no open period holds 2027-01-02.*--today/);
    expect(await content(test, old.scope)).toBe(before);
    expect(await agents(test, old.scope)).toEqual([]);
    expect(await runAssistant(test.app, old.scope, old.ids, PASSWORD, "2026-12-31")).toBe(true);
    await expectApprovals(old);
  }, 180_000);

  it("refuses an agent of the same name that holds other rights, and proposes nothing in its name", async () => {
    const other = await company(test);
    const session = (await loginUser(test.app, CAST.sari.email, PASSWORD))!;
    await createAgent(test.app, session, other.scope, ASSISTANT_NAME, ["crm:read"]);
    await expect(runAssistant(test.app, other.scope, other.ids, PASSWORD, TODAY)).rejects.toThrow(DemoAssistantGoneError);
    expect(await proposalsOf(test, other)).toEqual([]);
    expect(await agents(test, other.scope)).toHaveLength(1);
  }, 120_000);

  it("two runs at the same time end with one working assistant and each proposal once", async () => {
    const raced = await company(test);
    const twin = new Pool({ connectionString: (test.app as unknown as { options: { connectionString: string } }).options.connectionString, max: 4 });
    try {
      await Promise.all([runAssistant(test.app, raced.scope, raced.ids, PASSWORD, TODAY), runAssistant(twin, raced.scope, raced.ids, PASSWORD, TODAY)]);
    } finally {
      await twin.end();
    }
    const working = await test.owner.query("SELECT 1 FROM ozeno_auth.agents WHERE company_id = $1 AND revoked_at IS NULL", [raced.scope.companyId]);
    expect(working.rows).toHaveLength(1);
    await expectApprovals(raced);
  }, 180_000);

  it.each(DAYS)("DEMO-04: the Approvals row holds when today is %s", async (today) => {
    const dated = await company(test, undefined, { today });
    expect(await runAssistant(test.app, dated.scope, dated.ids, PASSWORD, today)).toBe(true);
    await expectApprovals(dated);
  }, 180_000);

  // Last, because the application login has one password for the whole cluster: a second database takes it over.
  it("DEMO-02: another database built for the same day holds the same proposals", async () => {
    const fresh = await company(test);
    await runAssistant(test.app, fresh.scope, fresh.ids, PASSWORD, TODAY);
    const here = await proposed(test, fresh.scope);
    expect(here.split("\n").length).toBeGreaterThan(PROPOSALS.length);
    second = await createTestDatabase();
    const other = await company(second, fresh.scope.companyId);
    await runAssistant(second.app, other.scope, other.ids, PASSWORD, TODAY);
    expect(await proposed(second, other.scope)).toBe(here);
  }, 300_000);
});
