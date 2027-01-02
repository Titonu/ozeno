import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { computeTrialBalance } from "@ozeno/accounting";
import { PermissionDeniedError } from "@ozeno/kernel";
import { loadAuditChain, loadJournalEntries } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { readBrief } from "../../src/brief.js";
import { OPENING_DOCUMENTS, PRODUCTS } from "../../src/demo/base.js";
import { buildDemo, buildSteps, stepsFor } from "../../src/demo/build.js";
import { CAST, CAST_KEYS, DEMO_COMPANY, type CastIds } from "../../src/demo/cast.js";
import { daysBefore } from "../../src/demo/dates.js";
import { demoId } from "../../src/demo/ids.js";
import { LOW_PRODUCTS, WRITE_OFF } from "../../src/demo/plan.js";
import { contextOf, readAs, type Scope, type Step } from "../../src/demo/runner.js";
import { saleId } from "../../src/demo/selling.js";
import { hashNewPassword } from "../../src/password.js";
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

interface Company {
  readonly scope: Scope;
  readonly ids: CastIds;
}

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

const money = z.object({ minor: z.string() });
const rowsOf = <T extends z.ZodType>(row: T) => z.object({ rows: z.array(row) });
const salesOrder = z.object({ status: z.string(), lines: z.array(z.object({ quantity: z.string(), delivered: z.string() })) });
const purchaseOrder = z.object({ status: z.string(), lines: z.array(z.object({ ordered: z.string(), received: z.string(), billed: z.string() })) });
const invoice = z.object({ id: z.string(), status: z.string(), contact: z.string(), direction: z.string(), dueDate: z.string().optional(), total: money, unpaid: money.optional() });
const invoiceDetail = z.object({ status: z.string(), payments: z.array(z.object({ reversedOn: z.string().optional() })) });
const deal = z.object({ stageId: z.string(), lostReason: z.string().optional() });
const level = z.object({ code: z.string(), minimum: z.string(), onHand: z.string() });
const period = z.object({ startDate: z.string(), endDate: z.string(), status: z.string() });

/** What section 6 promises, read the way the screens read it, as the owner. */
async function found(database: TestDatabase, { scope, ids }: Company, today: string) {
  const ctx = contextOf(scope, ids, "sari");
  return tx(database, ctx, async (db) => {
    const read = readAs(db, ctx, "sari");
    const all = async <T extends z.ZodType>(name: string, row: T, input: Record<string, unknown> = {}): Promise<z.infer<T>[]> => {
      const rows: z.infer<T>[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = rowsOf(row).extend({ nextCursor: z.string().optional() }).parse(await read(name, { ...input, limit: 100, ...(cursor === undefined ? {} : { cursor }) }));
        rows.push(...page.rows);
        if (page.nextCursor === undefined) {
          return rows;
        }
        cursor = page.nextCursor;
      }
    };
    const sale = async (key: string) => salesOrder.parse(await read("crm.order.get", { orderId: saleId(key) }));
    const purchase = async (key: string) => purchaseOrder.parse(await read("purchase.order.get", { orderId: demoId(`purchase/${key}`) }));
    const invoices = await all("accounting.invoice.list", invoice);
    const kafe = invoices.find((each) => each.contact === "Kafe Ruang Tengah" && each.direction === "customer_invoice" && each.status === "posted");
    const trial = computeTrialBalance(await loadJournalEntries(db, ctx));
    return {
      balanced: trial.totalDebits === trial.totalCredits && trial.totalDebits > 0n,
      briefs: [await readBrief(db, ctx, today), await readBrief(db, ctx, daysBefore(today, -6))],
      deals: await all("crm.opportunity.list", deal),
      sales: { garis: await sale("garis"), pantai: await sale("pantai"), sekolah: await sale("sekolah"), resto: await sale("resto"), galeri: await sale("galeri"), villa: await sale("villa") },
      purchases: { desks: await purchase("desks"), beds: await purchase("beds"), hardware: await purchase("hardware"), wax: await purchase("wax"), billed: await all("purchase.order.list", z.object({ status: z.string() }), { status: "billed" }) },
      invoices,
      kafe: kafe === undefined ? undefined : invoiceDetail.parse(await read("accounting.invoice.get", { invoiceId: kafe.id })),
      levels: await all("inventory.reorder.list", level),
      periods: await all("accounting.period.list", period),
    };
  });
}

const amount = (text: string): bigint => BigInt(text);

/** DEMO-06: every line of the table in section 6. */
async function expectPromised(database: TestDatabase, company: Company, today: string): Promise<void> {
  const facts = await found(database, company, today);
  expect(facts.balanced).toBe(true);

  // Today, on the day of the build and six days later.
  for (const brief of facts.briefs) {
    const late = brief.findings.find((finding) => finding.check === "customers_late");
    expect(late?.check === "customers_late" && late.oldestDays > 14).toBe(true);
    const most = brief.findings.find((finding) => finding.check === "one_customer_owes_most");
    // The finding is only made when three or more customers owe.
    expect(most?.check === "one_customer_owes_most" ? [most.contact.name, most.shareBps > 4000] : most).toEqual(["Hotel Nusa Indah", true]);
    const notBilled = brief.figures.goodsNotBilled;
    expect(notBilled !== undefined && !("unknown" in notBilled) && notBilled.some((each) => each.minorUnits > 0n)).toBe(true);
  }

  // Sales.
  expect([...new Set(facts.deals.map((each) => each.stageId))].sort()).toEqual(["lead", "lost", "negotiation", "proposal", "qualified", "won"]);
  expect(facts.deals.filter((each) => each.stageId === "lost").every((each) => (each.lostReason ?? "").length > 0)).toBe(true);
  const { garis, pantai, sekolah, resto, galeri, villa } = facts.sales;
  expect([garis.status, garis.lines.every((line) => line.delivered === "0")]).toEqual(["confirmed", true]);
  expect([pantai.status, pantai.lines.some((line) => line.delivered !== "0" && line.delivered !== line.quantity)]).toEqual(["confirmed", true]);
  expect([sekolah.status, sekolah.lines.every((line) => line.delivered === line.quantity)]).toEqual(["confirmed", true]);
  expect([resto.status, villa.status, galeri.status]).toEqual(["invoiced", "invoiced", "cancelled"]);
  const toCustomers = facts.invoices.filter((each) => each.direction === "customer_invoice");
  expect(toCustomers.some((each) => each.contact === "Resto Dapur Ibu" && each.status === "posted" && each.unpaid?.minor === each.total.minor)).toBe(true);
  expect(toCustomers.some((each) => each.contact === "Villa Teratai Ubud" && each.status === "partially_paid")).toBe(true);
  expect(toCustomers.filter((each) => each.status === "paid").length).toBeGreaterThan(20);

  // Purchasing.
  const { desks, beds, hardware, wax, billed } = facts.purchases;
  expect([desks.status, desks.lines.every((line) => line.received === "0")]).toEqual(["confirmed", true]);
  expect(beds.status).toBe("partially_received");
  expect([hardware.status, hardware.lines.every((line) => line.received === line.ordered && line.billed === "0")]).toEqual(["received", true]);
  expect(wax.status).toBe("cancelled");
  expect(billed.length).toBeGreaterThan(10);
  const fromSuppliers = facts.invoices.filter((each) => each.direction === "vendor_bill");
  expect(fromSuppliers.filter((each) => each.status === "paid").length).toBeGreaterThan(10);
  // The newest bills are open and none is late, so "you are late paying" stays quiet.
  expect(fromSuppliers.some((each) => each.status === "posted")).toBe(true);
  expect(fromSuppliers.filter((each) => each.status === "posted" && (each.dueDate ?? "") < today)).toEqual([]);

  // Stock.
  const under = facts.levels.filter((each) => amount(each.onHand) < amount(each.minimum)).map((each) => each.code);
  expect(under.sort()).toEqual([...LOW_PRODUCTS].sort());
  const writeOffs = await database.owner.query("SELECT quantity::numeric::text AS quantity FROM ozeno.stock_moves WHERE company_id = $1 AND reference = $2", [company.scope.companyId, WRITE_OFF.reason]);
  expect(writeOffs.rows).toEqual([{ quantity: "1.000000" }]);

  // Accounting.
  expect(facts.invoices.filter((each) => each.status === "voided").map((each) => [each.contact, each.direction])).toEqual([["Ratna Kusuma", "customer_invoice"]]);
  expect(facts.kafe?.payments.map((payment) => payment.reversedOn !== undefined)).toEqual([true]);
  const closed = facts.periods.filter((each) => each.status === "closed");
  expect(closed.length).toBeGreaterThan(0);
  // Closed months are old ones: the month of today and the one before it stay open.
  expect(closed.every((each) => each.endDate < daysBefore(today, 50))).toBe(true);
  expect(facts.periods.some((each) => each.status === "open" && each.startDate <= today && today <= each.endDate)).toBe(true);
  // Opening balances: the bank balance, the stock, and the three documents from the old books, paid since.
  const bank = await database.owner.query(
    "SELECT l.debit::numeric::text AS debit FROM ozeno.journal_entries e JOIN ozeno.journal_lines l ON l.company_id = e.company_id AND l.entry_id = e.id WHERE e.company_id = $1 AND e.memo LIKE 'Bank balance brought in%' AND l.debit > 0",
    [company.scope.companyId],
  );
  expect(bank.rows).toEqual([{ debit: "385000000.000000" }]);
  const openingStock = await database.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno.journal_entries WHERE company_id = $1 AND memo = 'Opening stock'", [company.scope.companyId]);
  expect(openingStock.rows[0]?.n).toBe(PRODUCTS.filter((product) => product.opening !== "0").length);
  const old = OPENING_DOCUMENTS.map(({ id }) => facts.invoices.find((each) => each.id === id));
  expect(old.map((each) => [each?.status, each?.total.minor])).toEqual([["paid", "18500000"], ["paid", "42750000"], ["paid", "27300000"]]);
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
