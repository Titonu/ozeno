import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { listInvoices, loadInvoices } from "@ozeno/accounting/pg";
import { listOpportunities, listSalesOrders, loadOpportunity, loadSalesOrder } from "@ozeno/crm/pg";
import type { OzenoDb } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { listPurchaseOrders, loadPurchaseOrder } from "@ozeno/purchase/pg";
import { provisionCompany } from "./fixtures.js";

/**
 * specs/page-loading.spec.md, PR A: a whole list gives the same records as loading each alone, and takes
 * as many queries for a large company as for a small one.
 */

let test: TestDatabase;

const scope = (companyId: string) => ({ tenantId: "lists", companyId, actorType: "human" as const, actorId: "tester" });
const LARGE = scope("large");
const SMALL = scope("small");
const EMPTY = scope("empty");

/**
 * Companies with the same ids. One document in five has no lines, and the lines and payments are stored in
 * an order that is not the order they are read in. Written directly, because posting hundreds would be slow.
 */
async function fill(company: string, count: number): Promise<void> {
  const client = await test.owner.connect();
  const lines = `generate_series(1, ${count}) n CROSS JOIN generate_series(3, 1, -1) l WHERE n % 5 <> 0 AND l <= 1 + n % 3`;
  const key = `'lists', '${company}'`;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`INSERT INTO ozeno.journal_entries (tenant_id, company_id, id, number, entry_date, posted_at, posted_by, source_type, source_id, created_xid)
      SELECT ${key}, 'pay-' || n || '-' || p, n * 2 - p, '2026-03-01', now(), 'tester', 'payment', 'x', pg_current_xact_id() FROM generate_series(1, ${count}) n CROSS JOIN generate_series(0, 1) p`);
    await client.query(`INSERT INTO ozeno.invoices (tenant_id, company_id, id, number, direction, party_id, currency, scale, issue_date, due_date, status, grand_total, functional_total, posted_entry_id, posted_on)
      SELECT ${key}, 'doc-' || n, CASE WHEN n % 4 > 0 THEN n END, CASE WHEN n % 2 = 0 THEN 'vendor_bill' ELSE 'customer_invoice' END, 'p', 'USD', 2, date '2026-01-01' + n % 9, CASE WHEN n % 3 = 0 THEN date '2026-06-01' END,
             CASE WHEN n % 4 > 0 THEN 'posted' ELSE 'draft' END, CASE WHEN n % 4 > 0 THEN 30 END, CASE WHEN n % 4 > 0 THEN 30 END, CASE WHEN n % 4 > 0 THEN 'e-' || n END, CASE WHEN n % 4 > 0 THEN date '2026-02-01' END
        FROM generate_series(1, ${count}) n`);
    await client.query(`INSERT INTO ozeno.invoice_lines (tenant_id, company_id, invoice_id, line_no, description, quantity, unit_price, discount_bps, tax_rate_bps, account_id)
      SELECT ${key}, 'doc-' || n, l, 'Line ' || n || '.' || l, l, n, 100 * l, 1100, 'sales' FROM ${lines}`);
    await client.query(`INSERT INTO ozeno.settlements (tenant_id, company_id, invoice_id, entry_id, settled_on, amount, reversal_entry_id, reversed_on)
      SELECT ${key}, 'doc-' || n, 'pay-' || n || '-' || p, '2026-03-01', 10 + p, CASE WHEN n % 3 = 0 AND p = 0 THEN 'back-' || n END, CASE WHEN n % 3 = 0 AND p = 0 THEN date '2026-03-09' END
        FROM generate_series(1, ${count}) n CROSS JOIN generate_series(0, 1) p WHERE n % 4 > 1`);
    await client.query(`INSERT INTO ozeno.opportunities (tenant_id, company_id, id, party_id, owner_id, title, stage_id, expected_revenue, currency, scale, probability_bps, probability_source, expected_close_date)
      SELECT ${key}, 'doc-' || n, 'p', 'tester', 'Deal ' || n, 'lead', n, 'USD', 2, 1000, 'manual', CASE WHEN n % 2 = 0 THEN date '2026-05-01' END FROM generate_series(1, ${count}) n`);
    await client.query(`INSERT INTO ozeno.sales_orders (tenant_id, company_id, id, number, party_id, currency, scale, order_date, status, invoice_id)
      SELECT ${key}, 'doc-' || n, n, 'p', 'USD', 2, '2026-01-05', CASE WHEN n % 2 = 0 THEN 'invoiced' ELSE 'confirmed' END, CASE WHEN n % 2 = 0 THEN 'doc-' || n END FROM generate_series(1, ${count}) n`);
    await client.query(`INSERT INTO ozeno.sales_order_lines (tenant_id, company_id, order_id, line_no, description, quantity, unit_price, discount_bps, tax_rate_bps, revenue_account_id, product_id, delivered_qty)
      SELECT ${key}, 'doc-' || n, l, 'Line ' || n || '.' || l, l, n, 0, 0, 'sales', CASE WHEN l = 1 THEN 'product' END, 0 FROM ${lines}`);
    await client.query(`INSERT INTO ozeno.purchase_orders (tenant_id, company_id, id, number, vendor_party_id, currency, scale, order_date, status)
      SELECT ${key}, 'doc-' || n, n, 'p', 'USD', 2, '2026-01-05', 'confirmed' FROM generate_series(1, ${count}) n`);
    await client.query(`INSERT INTO ozeno.purchase_order_lines (tenant_id, company_id, order_id, line_id, line_no, product_id, description, ordered_qty, unit_price, tax_rate_bps, account_id)
      SELECT ${key}, 'doc-' || n, 'line-' || l, l, 'product', 'Line ' || n || '.' || l, l, n, 0, 'interim' FROM ${lines}`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  test = await createTestDatabase();
  for (const { companyId } of [LARGE, SMALL, EMPTY]) {
    await provisionCompany(test, "lists", companyId, companyId);
  }
  await fill("large", 60);
  await fill("small", 3);
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

type Ctx = typeof LARGE;
type Listed = { readonly id: string; readonly companyId: string; readonly lines?: readonly { readonly description: string }[] };

const LISTS: readonly {
  readonly name: string;
  readonly list: (db: OzenoDb, ctx: Ctx) => Promise<readonly Listed[]>;
  readonly one: (db: OzenoDb, ctx: Ctx, id: string) => Promise<Listed | undefined>;
  readonly newestFirst: boolean;
}[] = [
  { name: "invoices", list: listInvoices, one: async (db, ctx, id) => (await loadInvoices(db, ctx, [id]))[0], newestFirst: false },
  { name: "deals", list: listOpportunities, one: loadOpportunity, newestFirst: false },
  { name: "sales orders", list: listSalesOrders, one: loadSalesOrder, newestFirst: true },
  { name: "purchase orders", list: listPurchaseOrders, one: async (db, ctx, id) => (await loadPurchaseOrder(db, ctx, id)).order, newestFirst: true },
];

/** Every query sent while `run` was working, as the number of its parameters. */
async function parametersOf(run: () => Promise<unknown>): Promise<readonly number[]> {
  const spy = vi.spyOn(Client.prototype, "query");
  try {
    await run();
    return (spy.mock.calls as readonly (readonly unknown[])[]).map(([, values]) => (Array.isArray(values) ? values.length : 0));
  } finally {
    spy.mockRestore();
  }
}

describe.each(LISTS)("the whole list of $name", ({ list, one, newestFirst }) => {
  it("equals each record loaded alone, in the stated order, from this company only", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => `doc-${index + 1}`);
    await tx(test, LARGE, async (db) => {
      const listed = await list(db, LARGE);
      // By id, or by number from the last one.
      const { rows } = await db.execute<{ id: string }>("SELECT id FROM ozeno.opportunities ORDER BY id");
      expect(listed.map((record) => record.id)).toEqual(newestFirst ? [...ids].reverse() : rows.map((row) => row.id));
      expect(listed.every((record) => record.companyId === "large")).toBe(true);
      for (const record of listed) {
        expect(record).toEqual(await one(db, LARGE, record.id));
      }
      // Against the rows written above, since both loads share their code.
      for (const { id, lines } of listed.filter((record) => record.lines !== undefined)) {
        const n = Number(id.slice(4));
        expect(lines?.map((line) => line.description)).toEqual(n % 5 === 0 ? [] : [1, 2, 3].slice(0, 1 + (n % 3)).map((no) => `Line ${n}.${no}`));
      }
    });
  });

  it("takes the same queries and parameters for a large company as for a small one", async () => {
    const large = await parametersOf(() => tx(test, LARGE, (db) => list(db, LARGE)));
    const small = await parametersOf(() => tx(test, SMALL, (db) => list(db, SMALL)));
    expect(large.length).toBeGreaterThan(0);
    expect(large).toEqual(small);
  });

  it("is empty for a company without records", async () => {
    expect(await tx(test, EMPTY, (db) => list(db, EMPTY))).toEqual([]);
  });
});

describe("loading invoices by id", () => {
  it("gives the payments of each invoice in the order of their entries, and does not count one taken back", async () => {
    const invoices = new Map((await tx(test, LARGE, (db) => listInvoices(db, LARGE))).map((invoice) => [invoice.id, invoice]));
    const facts = (id: string) => [invoices.get(id)?.status, invoices.get(id)?.amountPaid.minorUnits, invoices.get(id)?.settlements?.map((payment) => [payment.entryId, payment.reversedOn])];
    expect(facts("doc-2")).toEqual(["partially_paid", 2100n, [["pay-2-1", undefined], ["pay-2-0", undefined]]]);
    expect(facts("doc-3")).toEqual(["partially_paid", 1100n, [["pay-3-1", undefined], ["pay-3-0", "2026-03-09"]]]);
    expect(facts("doc-5")).toEqual(["posted", 0n, undefined]);
  });

  it("keeps the order by id, leaves out ids that do not exist, and gives nothing for no ids", async () => {
    await tx(test, LARGE, async (db) => {
      expect((await loadInvoices(db, LARGE, ["doc-7", "doc-12", "gone", "doc-3"])).map((invoice) => invoice.id)).toEqual(["doc-12", "doc-3", "doc-7"]);
      expect(await loadInvoices(db, LARGE, [])).toEqual([]);
    });
  });
});
