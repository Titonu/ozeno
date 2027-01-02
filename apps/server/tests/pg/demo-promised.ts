import { expect } from "vitest";
import { z } from "zod";
import { computeTrialBalance } from "@ozeno/accounting";
import { loadJournalEntries } from "@ozeno/kernel/db";
import { tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { readBrief } from "../../src/brief.js";
import { OPENING_DOCUMENTS, PRODUCTS } from "../../src/demo/base.js";
import type { CastIds } from "../../src/demo/cast.js";
import { daysBefore } from "../../src/demo/dates.js";
import { demoId } from "../../src/demo/ids.js";
import { LOW_PRODUCTS, WRITE_OFF } from "../../src/demo/plan.js";
import { contextOf, readAs, type Scope } from "../../src/demo/runner.js";
import { saleId } from "../../src/demo/selling.js";

/** What specs/demo-company.spec.md §6 promises of a built demo company, for every test that builds one. */

export interface Company {
  readonly scope: Scope;
  readonly ids: CastIds;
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
async function found(database: TestDatabase, { scope, ids }: Company, today: string, days: readonly number[]) {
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
    // One after another: a transaction runs one query at a time.
    const briefs = [];
    for (const later of days) {
      briefs.push(await readBrief(db, ctx, daysBefore(today, -later)));
    }
    return {
      balanced: trial.totalDebits === trial.totalCredits && trial.totalDebits > 0n,
      briefs,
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

/**
 * DEMO-06: every line of the table in section 6. The Today lines are read on each of `days`, counted
 * from the day of the build: that day and six days later, unless told otherwise.
 */
export async function expectPromised(database: TestDatabase, company: Company, today: string, days: readonly number[] = [0, 6]): Promise<void> {
  const facts = await found(database, company, today, days);
  expect(facts.balanced).toBe(true);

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
