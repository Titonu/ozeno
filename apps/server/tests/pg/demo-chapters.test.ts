import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PermissionDeniedError } from "@ozeno/kernel";
import { loadAuditChain } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { buildDemo, buildSteps, stepsFor } from "../../src/demo/build.js";
import { CAST, CAST_KEYS, DEMO_COMPANY, type CastIds } from "../../src/demo/cast.js";
import { contextOf, type Scope, type Step } from "../../src/demo/runner.js";
import { hashNewPassword } from "../../src/password.js";
import { expectPromised, type Company } from "./demo-promised.js";
import { companyMembers, createCompanyWithMembers, type PasswordRecord } from "../../src/provision.js";

/** specs/demo-company.spec.md §10, for the Buying, Stock, Selling and Books chapters: DEMO-02 to 06 and 09. */

const TODAY = "2026-10-15";
/** DEMO-04: the first and last day of a year, both ends of February, and a month end. */
const DAYS = ["2027-01-01", "2026-12-31", "2027-02-28", "2028-02-29", "2026-04-30"] as const;

let test: TestDatabase;
let second: TestDatabase | undefined;
let record: PasswordRecord;
let created = 0;

beforeAll(async () => {
  test = await createTestDatabase();
  record = await hashNewPassword("correct horse battery");
}, 240_000);

afterAll(async () => {
  await disposeTestDatabase(test);
  if (second !== undefined) {
    await disposeTestDatabase(second);
  }
}, 240_000);

async function provision(database: TestDatabase, companyId = `kayu-raya-${++created}`): Promise<Company> {
  const scope = { tenantId: DEMO_COMPANY.tenantId, companyId };
  await createCompanyWithMembers(
    database.owner,
    { ...scope, name: DEMO_COMPANY.name, currency: DEMO_COMPANY.currency, scale: DEMO_COMPANY.scale },
    CAST_KEYS.map((key) => ({ email: CAST[key].email, role: CAST[key].role, record })),
  );
  const members = (await companyMembers(database.owner, scope))!;
  return { scope, ids: Object.fromEntries(CAST_KEYS.map((key) => [key, members.find((member) => member.email === CAST[key].email)!.id])) as CastIds };
}

const TIMESTAMP_TYPES = new Set([1114, 1184]);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** Every row's codes, names, numbers, amounts, dates and statuses, with ids and timestamps blanked (DEMO-02). */
async function content(database: TestDatabase, scope: Scope, exact = false): Promise<string> {
  const tables = await database.owner.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'ozeno' AND tablename NOT IN ('schema_migrations', 'companies') ORDER BY 1");
  const out: string[] = [];
  for (const { name } of tables.rows.filter((table) => exact || table.name !== "audit_events")) {
    const result = await database.owner.query(`SELECT * FROM ozeno."${name}" WHERE tenant_id = $1 AND company_id = $2`, [scope.tenantId, scope.companyId]);
    // A deal's move to another stage keeps the moment it was made, as text.
    const blank = new Set(exact ? [] : ["company_id", "occurred_at", ...result.fields.filter((field) => TIMESTAMP_TYPES.has(field.dataTypeID) || field.name.endsWith("_xid")).map((field) => field.name)]);
    const rows = (result.rows as Record<string, unknown>[]).map((row) => {
      const text = JSON.stringify(row, (key, value: unknown) => (blank.has(key) ? "" : value));
      return exact ? text : text.replace(UUID, "id");
    });
    out.push(name, ...rows.sort());
  }
  return out.join("\n");
}

describe("the demo company's chapters", () => {
  let built: Company;

  it("DEMO-09 and DEMO-06: builds every chapter in under a minute, and holds what section 6 promises", async () => {
    built = await provision(test);
    const started = Date.now();
    expect(await buildDemo(test.app, built.scope, built.ids, { today: TODAY })).toBe("built");
    expect(Date.now() - started).toBeLessThan(60_000);
    await expectPromised(test, built, TODAY);
  }, 180_000);

  it("holds about 150 documents for 25 contacts and 20 products", async () => {
    const count = async (table: string, where = "true"): Promise<number> =>
      (await test.owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ozeno."${table}" WHERE company_id = $1 AND ${where}`, [built.scope.companyId])).rows[0]!.n;
    expect([await count("parties"), await count("products")]).toEqual([25, 20]);
    const documents = (await count("sales_orders")) + (await count("purchase_orders")) + (await count("invoices"));
    expect(documents).toBeGreaterThan(120);
    expect(documents).toBeLessThan(200);
  });

  it("DEMO-05: every step is a cast member's, and all four who work appear", async () => {
    const ctx = contextOf(built.scope, built.ids, "sari");
    const events = await tx(test, ctx, (db) => loadAuditChain(db, ctx));
    expect(events.filter((event) => event.actorType === "system").map((event) => [event.entity, event.action])).toEqual([["company", "create"]]);
    const people = new Set(events.filter((event) => event.actorType === "person").map((event) => event.actorId));
    expect([...people].sort()).toEqual([built.ids.sari, built.ids.budi, built.ids.dewi, built.ids.agus].sort());
  });

  it("DEMO-08: every email address is an invented one, also after the chapters changed some", async () => {
    const emails = await test.owner.query<{ email: string }>("SELECT email FROM ozeno.parties WHERE company_id = $1 AND email IS NOT NULL", [built.scope.companyId]);
    expect(emails.rows.length).toBeGreaterThan(10);
    expect(emails.rows.filter((row) => !row.email.endsWith(".example"))).toEqual([]);
  });

  it("DEMO-03: a second run answers already-present and changes no row", async () => {
    const before = await content(test, built.scope, true);
    expect(await buildDemo(test.app, built.scope, built.ids, { today: TODAY })).toBe("already-present");
    expect(await content(test, built.scope, true)).toBe(before);
  }, 60_000);

  it("builds only the chapters asked for, with the ones they need", async () => {
    const part = await provision(test);
    expect(await buildDemo(test.app, part.scope, part.ids, { today: TODAY, chapters: ["stock"] })).toBe("built");
    const count = async (table: string): Promise<number> => (await test.owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ozeno."${table}" WHERE company_id = $1`, [part.scope.companyId])).rows[0]!.n;
    // Stock needs Buying and Base, and neither Selling nor Books.
    expect([(await count("purchase_orders")) > 10, await count("sales_orders"), (await count("reorder_rules")) > 0]).toEqual([true, 0, true]);
  }, 120_000);

  it("DEMO-07: a failure in the very last step leaves the company empty, and the next run builds it whole", async () => {
    const company = await provision(test);
    const empty = await content(test, company.scope, true);
    // A viewer may not add a contact, so this is refused after all 500 steps before it have run.
    const failing: Step = { date: TODAY, as: "rina", action: "crm.contact.create", input: { kind: "person", name: "Nobody" } };
    await expect(buildSteps(test.app, company.scope, company.ids, [...stepsFor(TODAY), failing])).rejects.toThrow(PermissionDeniedError);
    expect(await content(test, company.scope, true)).toBe(empty);
    expect(await buildDemo(test.app, company.scope, company.ids, { today: TODAY })).toBe("built");
    await expectPromised(test, company, TODAY);
  }, 180_000);

  it.each(DAYS)("DEMO-04: builds, balances and keeps its promises when today is %s", async (today) => {
    const company = await provision(test);
    expect(await buildDemo(test.app, company.scope, company.ids, { today })).toBe("built");
    await expectPromised(test, company, today);
  }, 180_000);

  // Last, because the application login has one password for the whole cluster: a second database takes it over.
  it("DEMO-02: another database built for the same day holds the same records", async () => {
    const here = await content(test, built.scope);
    expect(here.length).toBeGreaterThan(100_000);
    second = await createTestDatabase();
    const other = await provision(second, built.scope.companyId);
    expect(await buildDemo(second.app, other.scope, other.ids, { today: TODAY })).toBe("built");
    expect(await content(second, other.scope)).toBe(here);
  }, 240_000);
});
