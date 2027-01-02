import { sql, type SQL } from "drizzle-orm";
import { findPostingSettings, invoices, settlements } from "@ozeno/accounting/pg";
import { opportunities, pipelineStages } from "@ozeno/crm/pg";
import { loadValuationAccounts, valuationLayers } from "@ozeno/inventory/pg";
import { createMoney, type CurrencyCode, type Money } from "@ozeno/kernel";
import { accounts, getCompany, journalEntries, journalLines, parties, toMinorUnits, type AuthorizedContext, type OzenoDb } from "@ozeno/kernel/db";
import { purchaseOrders } from "@ozeno/purchase/pg";
import { sumByCurrency } from "../source.js";
import { briefDays, type BriefDays, type BriefTotals, type LedgerTotals, type Owed } from "../totals.js";

/**
 * The totals of the daily brief, added up by PostgreSQL (specs/pulse-slice2.spec.md §2). `computeTotals` is
 * the same over lists in memory; a test gives both the same records and compares them.
 * Each part needs the permissions of section 3, and is absent without them.
 */

interface Unit {
  readonly currency: string;
  readonly scale: number;
}

const signed = (text: string, scale: number): bigint => (text.startsWith("-") ? -toMinorUnits(text.slice(1), scale) : toMinorUnits(text, scale));
const moneyOf = (text: string | null, { currency, scale }: Unit): Money => createMoney(signed(text ?? "0", scale), currency, scale);

/** One row for each account with anything posted to it up to today. This is the only pass over the whole ledger. */
async function accountTotals(db: OzenoDb, company: SQL, { today, period, previous }: BriefDays) {
  const net = (from: string, to: string) => sql`COALESCE(sum(l.debit - l.credit) FILTER (WHERE e.entry_date BETWEEN ${from}::date AND ${to}::date), 0)::text`;
  const { rows } = await db.execute<{ id: string; type: string; debits: string; credits: string; now: string; before: string }>(sql`
    SELECT a.id, a.type, sum(l.debit)::text AS debits, sum(l.credit)::text AS credits,
           ${net(period.from, period.to)} AS now, ${net(previous.from, previous.to)} AS before
      FROM ${journalLines} l
      JOIN ${journalEntries} e ON e.tenant_id = l.tenant_id AND e.company_id = l.company_id AND e.id = l.entry_id
      JOIN ${accounts} a ON a.tenant_id = l.tenant_id AND a.company_id = l.company_id AND a.id = l.account_id
     WHERE (l.tenant_id, l.company_id) = ${company} AND e.entry_date <= ${today}::date
     GROUP BY a.id, a.type`);
  return rows;
}

interface OwedRow extends Record<string, unknown>, Unit {
  readonly direction: string;
  readonly party_id: string;
  readonly party: string;
  readonly open: string;
  readonly customers: number;
  readonly total: string;
  readonly late: string | null;
  readonly oldest_days: number | null;
  readonly place: number;
}

/**
 * The two contacts who owe or are owed most in each currency, each with the totals over all contacts. The
 * rules are those of `openAmountAsOf`: a payment counts from its date until the date it was reversed.
 */
async function owedTotals(db: OzenoDb, company: SQL, today: string): Promise<readonly OwedRow[]> {
  const { rows } = await db.execute<OwedRow>(sql`
    WITH paid AS (
      SELECT s.invoice_id, sum(s.amount) AS amount
        FROM ${settlements} s
       WHERE (s.tenant_id, s.company_id) = ${company} AND s.settled_on <= ${today}::date AND (s.reversed_on IS NULL OR s.reversed_on > ${today}::date)
       GROUP BY s.invoice_id
    ), items AS (
      SELECT i.direction, i.party_id, i.currency, i.scale, i.grand_total - COALESCE(paid.amount, 0) AS open,
             ${today}::date - COALESCE(i.due_date, i.issue_date) AS days_late
        FROM ${invoices} i LEFT JOIN paid ON paid.invoice_id = i.id
       WHERE (i.tenant_id, i.company_id) = ${company} AND i.status <> 'draft' AND COALESCE(i.posted_on, i.issue_date) <= ${today}::date
         AND (i.status <> 'voided' OR i.voided_on > ${today}::date)
    ), contacts AS (
      SELECT direction, currency, scale, party_id, sum(open) AS open,
             sum(open) FILTER (WHERE days_late > 0) AS late, max(days_late) FILTER (WHERE days_late > 0) AS oldest_days
        FROM items WHERE open > 0
       GROUP BY direction, currency, scale, party_id
    ), ranked AS (
      SELECT direction, currency, scale, party_id, open::text AS open,
             (count(*) OVER side)::int AS customers, (sum(open) OVER side)::text AS total,
             (sum(late) OVER side)::text AS late, max(oldest_days) OVER side AS oldest_days,
             (row_number() OVER (PARTITION BY direction, currency, scale ORDER BY open DESC, party_id COLLATE "C"))::int AS place
        FROM contacts
      WINDOW side AS (PARTITION BY direction, currency, scale)
    )
    SELECT r.*, p.name AS party
      FROM ranked r JOIN ${parties} p ON (p.tenant_id, p.company_id) = ${company} AND p.id = r.party_id
     WHERE r.place <= 2
     ORDER BY r.direction, r.currency COLLATE "C", r.scale, r.place`);
  return rows;
}

function owedOn(rows: readonly OwedRow[], direction: string): Owed {
  const first = rows.filter((row) => row.direction === direction && row.place === 1);
  return {
    open: first.map((row) => moneyOf(row.total, row)),
    late: first.flatMap((row) => (row.late === null || row.oldest_days === null ? [] : [{ amount: moneyOf(row.late, row), oldestDays: row.oldest_days }])),
  };
}

/** Money went through these in a payment that stands today, and no mark says that they hold money. */
async function unmarkedPaymentAccounts(db: OzenoDb, company: SQL, today: string, documentAccountIds: readonly string[]) {
  const { rows } = await db.execute<{ id: string; name: string }>(sql`
    SELECT a.id, a.code || ' ' || a.name AS name
      FROM ${accounts} a
     WHERE (a.tenant_id, a.company_id) = ${company} AND a.type = 'asset' AND NOT a.is_cash
       AND a.id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(documentAccountIds)}::jsonb))
       AND EXISTS (
         SELECT 1 FROM ${settlements} s
           JOIN ${journalLines} l ON l.tenant_id = s.tenant_id AND l.company_id = s.company_id AND l.entry_id = s.entry_id
          WHERE s.tenant_id = a.tenant_id AND s.company_id = a.company_id AND l.account_id = a.id
            AND s.settled_on <= ${today}::date AND (s.reversed_on IS NULL OR s.reversed_on > ${today}::date))
     ORDER BY a.code COLLATE "C"`);
  return rows;
}

async function ledgerTotals(db: OzenoDb, ctx: AuthorizedContext, company: SQL, unit: Unit, days: BriefDays): Promise<LedgerTotals> {
  const posting = await findPostingSettings(db, ctx);
  const stock = await loadValuationAccounts(db, ctx);
  const { rows: marked } = await db.execute<{ id: string }>(sql`SELECT a.id FROM ${accounts} a WHERE (a.tenant_id, a.company_id) = ${company} AND a.is_cash`);
  const byAccount = await accountTotals(db, company, days);
  const owed = await owedTotals(db, company, days.today);

  type Row = (typeof byAccount)[number];
  const add = (rows: readonly Row[], amount: (row: Row) => bigint) =>
    sumByCurrency([createMoney(rows.reduce((total, row) => total + amount(row), 0n), unit.currency, unit.scale)]);
  const only = (...ids: readonly string[]) => byAccount.filter((row) => ids.includes(row.id));
  const balance = (row: Row) => signed(row.debits, unit.scale) - signed(row.credits, unit.scale);
  const now = (row: Row) => signed(row.now, unit.scale);
  const before = (row: Row) => signed(row.before, unit.scale);
  const revenue = byAccount.filter((row) => row.type === "revenue");
  const total = (side: "debits" | "credits") => createMoney(byAccount.reduce((sum, row) => sum + signed(row[side], unit.scale), 0n), unit.currency, unit.scale);
  const variance = stock?.purchasePriceVarianceAccountId;

  return {
    posted: byAccount.length === 0 ? [] : [{ debits: total("debits"), credits: total("credits") }],
    ...(marked.length === 0 ? {} : { cash: add(only(...marked.map((account) => account.id)), balance) }),
    unmarkedPaymentAccounts: await unmarkedPaymentAccounts(
      db,
      company,
      days.today,
      [posting?.accounts.arAccountId, posting?.accounts.taxReceivableAccountId, stock?.inventoryAssetAccountId].filter((id) => id !== undefined),
    ),
    customers: owedOn(owed, "customer_invoice"),
    suppliers: owedOn(owed, "vendor_bill"),
    largestDebtors: owed
      .filter((row) => row.direction === "customer_invoice")
      .map((row) => ({ contact: { id: row.party_id, name: row.party }, amount: moneyOf(row.open, row), customers: row.customers })),
    revenue: { now: add(revenue, (row) => -now(row)), before: add(revenue, (row) => -before(row)) },
    ...(stock === undefined
      ? {}
      : {
          costOfGoodsSold: { now: add(only(stock.cogsAccountId), now), before: add(only(stock.cogsAccountId), before) },
          goodsNotBilled: add(only(stock.stockInterimAccountId), (row) => -balance(row)),
        }),
    ...(variance === undefined ? {} : { priceVariance: add(only(variance), now) }),
  };
}

/** Each deal is weighted and rounded first, then added, as on the Sales page. */
async function openDeals(db: OzenoDb, company: SQL): Promise<readonly Money[]> {
  const { rows } = await db.execute<{ currency: string; scale: number; weighted: string }>(sql`
    SELECT o.currency, o.scale, sum(round(o.expected_revenue * o.probability_bps / 10000, o.scale))::text AS weighted
      FROM ${opportunities} o
      JOIN ${pipelineStages} s ON s.tenant_id = o.tenant_id AND s.company_id = o.company_id AND s.id = o.stage_id
     WHERE (o.tenant_id, o.company_id) = ${company} AND s.category = 'open'
     GROUP BY o.currency, o.scale`);
  return sumByCurrency(rows.map((row) => moneyOf(row.weighted, row)));
}

export async function readBriefTotals(db: OzenoDb, ctx: AuthorizedContext, today: string): Promise<BriefTotals> {
  const days = briefDays(today);
  const { functionalCurrency: currency, scale } = await getCompany(db, ctx);
  const unit = { currency, scale };
  const company = sql`(${ctx.tenantId}::text, ${ctx.companyId}::text)`;
  const can = (permission: Parameters<AuthorizedContext["permissions"]["has"]>[0]) => ctx.permissions.has(permission);

  // One after another: a transaction client cannot run queries in parallel.
  const ledger = can("accounting:read") ? await ledgerTotals(db, ctx, company, unit, days) : undefined;
  const stock =
    can("accounting:read") && can("inventory:read")
      ? (await db.execute<{ value: string | null }>(sql`SELECT sum(v.remaining_value)::text AS value FROM ${valuationLayers} v WHERE (v.tenant_id, v.company_id) = ${company}`)).rows[0]
      : undefined;
  const deals = can("crm:read") ? await openDeals(db, company) : undefined;
  const orders = can("purchase:read")
    ? (await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM ${purchaseOrders} o WHERE (o.tenant_id, o.company_id) = ${company} AND o.status IN ('confirmed', 'partially_received', 'received')`)).rows[0]
    : undefined;

  return {
    days,
    currency: currency as CurrencyCode,
    scale,
    ...(ledger === undefined ? {} : { ledger }),
    ...(stock === undefined ? {} : { stockValue: sumByCurrency([moneyOf(stock.value, unit)]) }),
    ...(deals === undefined ? {} : { openDeals: deals }),
    ...(orders === undefined ? {} : { openPurchaseOrders: orders.n }),
  };
}
