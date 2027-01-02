import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeTrialBalance } from "@ozeno/accounting";
import { PermissionDeniedError } from "@ozeno/kernel";
import { loadAuditChain, loadJournalEntries, withCompanyTransaction } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { baseSteps, CUSTOMERS, MARKER_CONTACT, PRODUCTS, SUPPLIERS } from "../../src/demo/base.js";
import { buildDemo, buildSteps, DemoRefusedError } from "../../src/demo/build.js";
import { CAST, CAST_KEYS, DEMO_COMPANY, type CastIds } from "../../src/demo/cast.js";
import { daysBefore, HISTORY_DAYS } from "../../src/demo/dates.js";
import { COMMANDS } from "../../src/actions.js";
import { contextOf, runSteps, type Scope, type Step } from "../../src/demo/runner.js";
import { hashNewPassword } from "../../src/password.js";
import { companyMembers, createCompanyWithMembers, type PasswordRecord } from "../../src/provision.js";

/** specs/demo-company.spec.md §10: the cast, the step runner and the Base chapter. The other chapters are in demo-chapters.test.ts. */

const TODAY = "2026-10-15";
/** The chapters have their own file. Here the Base chapter stands for the build. */
const BASE = { today: TODAY, chapters: ["base"] } as const;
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

/** What `admin create-demo` does on the owner login: the company and the cast, nothing else. */
async function provision(database: TestDatabase, companyId = `kayu-raya-${++created}`): Promise<{ readonly scope: Scope; readonly ids: CastIds }> {
  const scope = { tenantId: DEMO_COMPANY.tenantId, companyId };
  await createCompanyWithMembers(
    database.owner,
    { ...scope, name: DEMO_COMPANY.name, currency: DEMO_COMPANY.currency, scale: DEMO_COMPANY.scale },
    CAST_KEYS.map((key) => ({ email: CAST[key].email, role: CAST[key].role, record })),
  );
  const members = (await companyMembers(database.owner, scope))!;
  return { scope, ids: Object.fromEntries(CAST_KEYS.map((key) => [key, members.find((member) => member.email === CAST[key].email)!.id])) as CastIds };
}

async function tableNames(database: TestDatabase): Promise<readonly string[]> {
  const tables = await database.owner.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'ozeno' AND tablename NOT IN ('schema_migrations', 'companies') ORDER BY 1");
  return tables.rows.map((table) => table.name);
}

async function rowsOf(database: TestDatabase, scope: Scope, table: string): Promise<readonly Record<string, unknown>[]> {
  return (await database.owner.query(`SELECT * FROM ozeno."${table}" WHERE tenant_id = $1 AND company_id = $2`, [scope.tenantId, scope.companyId])).rows as Record<string, unknown>[];
}

/** Every row of the company exactly as stored. */
async function exact(database: TestDatabase, scope: Scope): Promise<string> {
  const out: string[] = [];
  for (const table of await tableNames(database)) {
    out.push(table, ...(await rowsOf(database, scope, table)).map((row) => JSON.stringify(row)).sort());
  }
  return out.join("\n");
}

/** timestamp and timestamptz. Plain dates are kept: they are part of what the demo promises. */
const TIMESTAMP_TYPES = new Set([1114, 1184]);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/**
 * What two builds must share (DEMO-02): every row's codes, names, numbers, amounts, dates and statuses.
 * Ids and timestamps are blanked, because the system assigns many of them, and the audit log is left out
 * because each of its rows is chained to the time it was written.
 */
async function content(database: TestDatabase, scope: Scope, sameDatabase = false): Promise<string> {
  const out: string[] = [];
  for (const table of (await tableNames(database)).filter((name) => name !== "audit_events")) {
    const result = await database.owner.query(`SELECT * FROM ozeno."${table}" WHERE tenant_id = $1 AND company_id = $2`, [scope.tenantId, scope.companyId]);
    // Some counters run through the whole database, not one company, so they only agree between databases.
    const blank = new Set(["company_id", ...(sameDatabase ? ["seq"] : []), ...result.fields.filter((field) => TIMESTAMP_TYPES.has(field.dataTypeID) || field.name.endsWith("_xid")).map((field) => field.name)]);
    const rows = (result.rows as Record<string, unknown>[]).map((row) =>
      JSON.stringify(row, (key, value: unknown) => (blank.has(key) ? "" : value)).replace(UUID, "id"),
    );
    out.push(table, ...rows.sort());
  }
  return out.join("\n");
}

const count = async (database: TestDatabase, scope: Scope, table: string): Promise<number> => (await rowsOf(database, scope, table)).length;

describe("the demo company, PT Kayu Raya", () => {
  let built: { readonly scope: Scope; readonly ids: CastIds };

  it("builds the Base chapter into a new company, and the ledger balances", async () => {
    built = await provision(test);
    expect(await buildDemo(test.app, built.scope, built.ids, BASE)).toBe("built");

    const ctx = { ...built.scope, actorType: "human" as const, actorId: built.ids.sari };
    const trial = computeTrialBalance(await tx(test, ctx, (db) => loadJournalEntries(db, ctx)));
    expect(trial.totalDebits.toString()).toBe(trial.totalCredits.toString());
    expect(trial.totalDebits > 0n).toBe(true);
    expect(await count(test, built.scope, "parties")).toBe(CUSTOMERS.length + SUPPLIERS.length);
    expect(await count(test, built.scope, "products")).toBe(PRODUCTS.length);
    expect(CUSTOMERS.length + SUPPLIERS.length).toBe(25);
    expect(PRODUCTS.length).toBe(20);
  });

  it("keeps the company in rupiah without decimals", async () => {
    const companies = await test.owner.query("SELECT functional_currency, scale FROM ozeno.companies WHERE company_id = $1", [built.scope.companyId]);
    expect(companies.rows).toEqual([{ functional_currency: "IDR", scale: 0 }]);
  });

  it("DEMO-05: only creating the company is the system's; every step is a cast member's", async () => {
    const ctx = { ...built.scope, actorType: "human" as const, actorId: built.ids.sari };
    const events = await tx(test, ctx, (db) => loadAuditChain(db, ctx));
    const system = events.filter((event) => event.actorType === "system");
    expect(system.map((event) => [event.entity, event.action])).toEqual([["company", "create"]]);
    const people = new Set(events.filter((event) => event.actorType === "person").map((event) => event.actorId));
    expect(people.size).toBeGreaterThanOrEqual(4);
    expect([...people].every((id) => Object.values(built.ids).includes(id))).toBe(true);
    expect(events.every((event) => event.actorType === "system" || event.actorType === "person")).toBe(true);
  });

  it("DEMO-03: a second run answers already-present and changes no row", async () => {
    const before = await exact(test, built.scope);
    expect(await buildDemo(test.app, built.scope, built.ids, BASE)).toBe("already-present");
    expect(await buildDemo(test.app, built.scope, built.ids, { today: "2026-11-20", chapters: ["base"] })).toBe("already-present");
    expect(await exact(test, built.scope)).toBe(before);
  });

  it("DEMO-08: every email address is an invented one", async () => {
    const emails = (await rowsOf(test, built.scope, "parties")).map((row) => row["email"]).filter((email): email is string => typeof email === "string");
    expect(emails.length).toBeGreaterThan(10);
    expect([...emails, ...CAST_KEYS.map((key) => CAST[key].email)].filter((email) => !email.endsWith(".example"))).toEqual([]);
  });

  it("builds the same on the application login alone", async () => {
    const fresh = await provision(test);
    expect(await buildDemo(test.app, fresh.scope, fresh.ids, BASE)).toBe("built");
    expect(await content(test, fresh.scope, true)).toBe(await content(test, built.scope, true));
  });

  it("DEMO-07 and DEMO-03: a failure in the last step leaves the company empty, and the next run builds it whole", async () => {
    const fresh = await provision(test);
    const empty = await exact(test, fresh.scope);
    // A viewer may not add a contact, so the last step is refused after every other one has run.
    const failing: Step = { date: TODAY, as: "rina", action: "crm.contact.create", input: { kind: "person", name: "Nobody" } };
    // Through the build's own transaction, which is the one that ships.
    await expect(buildSteps(test.app, fresh.scope, fresh.ids, [...baseSteps(TODAY), failing])).rejects.toThrow(PermissionDeniedError);
    expect(await exact(test, fresh.scope)).toBe(empty);
    for (const table of ["accounts", "fiscal_periods", "parties"]) {
      expect([table, await count(test, fresh.scope, table)]).toEqual([table, 0]);
    }

    expect(await buildDemo(test.app, fresh.scope, fresh.ids, BASE)).toBe("built");
    expect(await content(test, fresh.scope, true)).toBe(await content(test, built.scope, true));
  });

  it("refuses a company that holds anything but the demo, and changes nothing", async () => {
    const fresh = await provision(test);
    const setup = baseSteps(TODAY).slice(0, 1);
    expect(setup[0]!.action).toBe("company.setup");
    await withCompanyTransaction(test.app, fresh.scope, (db) => runSteps(db, fresh.scope, fresh.ids, setup));
    const before = await exact(test, fresh.scope);
    await expect(buildDemo(test.app, fresh.scope, fresh.ids, BASE)).rejects.toThrow(DemoRefusedError);
    expect(await exact(test, fresh.scope)).toBe(before);
  });

  it.each(["2027-01-02", "2026-12-31", "2028-02-29", "2027-04-30"])("builds and balances when today is %s", async (today) => {
    const fresh = await provision(test);
    expect(await buildDemo(test.app, fresh.scope, fresh.ids, { today, chapters: ["base"] })).toBe("built");
    const ctx = { ...fresh.scope, actorType: "human" as const, actorId: fresh.ids.sari };
    const trial = computeTrialBalance(await tx(test, ctx, (db) => loadJournalEntries(db, ctx)));
    expect(trial.totalDebits.toString()).toBe(trial.totalCredits.toString());
    // The history starts 120 days back, so the year it starts in and today's year are both open.
    const periods = (await rowsOf(test, fresh.scope, "fiscal_periods")).map((row) => String(row["id"])).sort();
    expect(periods.at(0)).toBe(`${daysBefore(today, HISTORY_DAYS).slice(0, 4)}-01-01`);
    expect(periods.at(-1)?.slice(0, 7)).toBe(`${today.slice(0, 4)}-12`);
  });

  it("refuses a day that is not a date, or that setup could not open a fiscal year for", async () => {
    const fresh = await provision(test);
    const empty = await exact(test, fresh.scope);
    for (const today of ["2026-02-30", "1999-06-01", "2000-02-01", "2100-01-01"]) {
      await expect(buildDemo(test.app, fresh.scope, fresh.ids, { today, chapters: ["base"] })).rejects.toThrow(/YYYY-MM-DD/);
    }
    expect(await exact(test, fresh.scope)).toBe(empty);
  });

  it("still knows its own company after the first contact is renamed", async () => {
    const fresh = await provision(test);
    expect(await buildDemo(test.app, fresh.scope, fresh.ids, BASE)).toBe("built");
    const dewi = contextOf(fresh.scope, fresh.ids, "dewi");
    const rename = COMMANDS.get("crm.contact.update")!;
    await tx(test, dewi, (db) => rename.run(db, dewi, rename.input.parse({ contactId: MARKER_CONTACT.id, name: "Nusa Indah Resort" })));
    const before = await exact(test, fresh.scope);
    expect(await buildDemo(test.app, fresh.scope, fresh.ids, BASE)).toBe("already-present");
    expect(await exact(test, fresh.scope)).toBe(before);
  });

  // Last, because the application login has one password for the whole cluster: a second database takes it over.
  it("DEMO-02, for the Base chapter: another database built for the same day holds the same records", async () => {
    const here = await content(test, built.scope);
    expect(here.length).toBeGreaterThan(10_000);
    second = await createTestDatabase();
    const other = await provision(second, built.scope.companyId);
    expect(await buildDemo(second.app, other.scope, other.ids, BASE)).toBe("built");
    expect(await content(second, other.scope)).toBe(here);
  });
});
