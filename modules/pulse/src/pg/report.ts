import { sql, type SQL } from "drizzle-orm";
import { invoiceLines, invoices, settlements } from "@ozeno/accounting/pg";
import { opportunities, pipelineStages } from "@ozeno/crm/pg";
import { products, valuationLayers } from "@ozeno/inventory/pg";
import type { SecurityContext } from "@ozeno/kernel";
import { accounts, getCompany, journalEntries, journalLines, parties, sqlstateOf, type OzenoDb } from "@ozeno/kernel/db";
import { purchaseOrderLines, purchaseOrders } from "@ozeno/purchase/pg";
import { DATASETS, HIDDEN_STATUSES, NO_DATE, type Dataset, type Dimension, type Measure, type PulseQuerySpec, type PulseResult } from "../pivot.js";
import { companyOf, moneyOf, readWholeCompany, type Unit } from "./sql.js";

/**
 * One report question, answered by PostgreSQL (specs/pulse-slice2.spec.md §5). `runPulseQuery` answers the
 * same question over lists in memory; a test gives both the same records and compares them.
 *
 * Names in the question are checked against fixed lists before they get here, and values are always
 * parameters. The caller has checked the permissions.
 */

/** One heavy question must not hold a connection that others need. */
const MAX_SECONDS = 5;

export class ReportTooSlowError extends Error {
  constructor() {
    super(`This report took longer than ${MAX_SECONDS} seconds. Choose a shorter period`);
    this.name = "ReportTooSlowError";
  }
}

/** What a line of a document comes to, rounded as the document rounds it: the gross, its discount, then the tax. */
const lineTotal = (quantity: SQL, price: SQL, discountBps: SQL, taxBps: SQL, scale: SQL) => {
  const gross = sql`round(${quantity} * ${price}, ${scale})`;
  const net = sql`(${gross} - round(${gross} * ${discountBps} * 0.0001, ${scale}))`;
  return sql`sum(${net} + round(${net} * ${taxBps} * 0.0001, ${scale}))`;
};

/** The records a report is about, one row each. Columns carry the names used in questions. */
function facts(dataset: Dataset, company: SQL, unit: Unit): SQL {
  const inCompanyCurrency = sql`${unit.currency}::text AS currency, ${unit.scale}::int AS scale`;
  switch (dataset) {
    case "ledger_lines":
      return sql`
        SELECT l.account_id AS "accountId", a.type AS "accountType", e.entry_date AS day, ${inCompanyCurrency},
               l.debit, l.credit, l.debit - l.credit AS net
          FROM ${journalLines} l
          JOIN ${journalEntries} e ON (e.tenant_id, e.company_id) = ${company} AND e.id = l.entry_id
          JOIN ${accounts} a ON (a.tenant_id, a.company_id) = ${company} AND a.id = l.account_id
         WHERE (l.tenant_id, l.company_id) = ${company}`;
    case "invoices":
      return sql`
        SELECT d.direction, d.party_id AS "partyId", d.status, d.day, d.currency, d.scale, d.total AS grand_total, d.paid AS amount_paid,
               CASE WHEN d.status IN ('posted', 'partially_paid') THEN d.total - d.paid ELSE 0 END AS open_amount
          FROM (
            SELECT t.*, CASE WHEN t.saved IN ('draft', 'voided') THEN t.saved WHEN t.paid = 0 THEN 'posted' WHEN t.paid >= t.total THEN 'paid' ELSE 'partially_paid' END AS status
              FROM (
                SELECT i.direction, i.party_id, i.status AS saved, i.issue_date AS day, i.currency, i.scale::int AS scale, COALESCE(p.amount, 0) AS paid,
                       COALESCE(i.grand_total, (
                         SELECT ${lineTotal(sql`n.quantity`, sql`n.unit_price`, sql`n.discount_bps`, sql`n.tax_rate_bps`, sql`i.scale::int`)}
                           FROM ${invoiceLines} n WHERE (n.tenant_id, n.company_id) = ${company} AND n.invoice_id = i.id
                       )) AS total
                  FROM ${invoices} i
                  LEFT JOIN (
                    SELECT s.invoice_id, sum(s.amount) AS amount FROM ${settlements} s
                     WHERE (s.tenant_id, s.company_id) = ${company} AND s.reversed_on IS NULL
                     GROUP BY s.invoice_id
                  ) p ON p.invoice_id = i.id
                 WHERE (i.tenant_id, i.company_id) = ${company}
              ) t
          ) d`;
    case "opportunities":
      return sql`
        SELECT o.stage_id AS "stageId", s.category AS "stageCategory", o.party_id AS "partyId", o.expected_close_date AS day, o.currency, o.scale::int AS scale,
               o.expected_revenue,
               CASE WHEN s.category = 'open' THEN round(o.expected_revenue * o.probability_bps * 0.0001, o.scale::int) ELSE 0 END AS weighted_revenue
          FROM ${opportunities} o
          JOIN ${pipelineStages} s ON (s.tenant_id, s.company_id) = ${company} AND s.id = o.stage_id
         WHERE (o.tenant_id, o.company_id) = ${company}`;
    case "inventory_valuation":
      return sql`
        SELECT v.product_id AS "productId", v.received_date AS day, ${inCompanyCurrency}, v.remaining_value AS value
          FROM ${valuationLayers} v
         WHERE (v.tenant_id, v.company_id) = ${company}`;
    case "purchase_orders":
      return sql`
        SELECT o.vendor_party_id AS "vendorPartyId", o.status, o.order_date AS day, o.currency, o.scale::int AS scale, n.total AS grand_total
          FROM ${purchaseOrders} o
          JOIN (
            SELECT h.id, ${lineTotal(sql`l.ordered_qty`, sql`l.unit_price`, sql`0`, sql`l.tax_rate_bps`, sql`h.scale::int`)} AS total
              FROM ${purchaseOrderLines} l
              JOIN ${purchaseOrders} h ON (h.tenant_id, h.company_id) = ${company} AND h.id = l.order_id
             WHERE (l.tenant_id, l.company_id) = ${company}
             GROUP BY h.id
          ) n ON n.id = o.id
         WHERE (o.tenant_id, o.company_id) = ${company}`;
  }
}

/** Where the name next to an id comes from, and what its rows are sorted by. `n` is the named record. */
const NAMED: Partial<Record<Dimension, { readonly table: SQL; readonly name: SQL; readonly sort: SQL }>> = {
  accountId: { table: sql`${accounts}`, name: sql`n.code || ' ' || n.name`, sort: sql`n.code || ' ' || n.name` },
  partyId: { table: sql`${parties}`, name: sql`n.name`, sort: sql`n.name` },
  vendorPartyId: { table: sql`${parties}`, name: sql`n.name`, sort: sql`n.name` },
  // Stages are read in the order a deal goes through them.
  stageId: { table: sql`${pipelineStages}`, name: sql`n.name`, sort: sql`lpad(n.sequence::text, 10, '0')` },
  productId: { table: sql`${products}`, name: sql`n.sku || ' ' || n.name`, sort: sql`n.sku || ' ' || n.name` },
};

const PERIOD: Readonly<Record<NonNullable<PulseQuerySpec["timeGrain"]>, SQL>> = {
  day: sql`to_char(f.day, 'YYYY-MM-DD')`,
  month: sql`to_char(f.day, 'YYYY-MM')`,
  quarter: sql`to_char(f.day, 'YYYY-"Q"Q')`,
  year: sql`to_char(f.day, 'YYYY')`,
};

const list = (values: readonly string[]) => sql.join(values.map((value) => sql`${value}::text`), sql`, `);
const comma = (parts: readonly SQL[]) => sql.join([...parts], sql`, `);

function conditions(spec: PulseQuerySpec): SQL {
  const parts = spec.filters.map((filter) => {
    if (filter.op === "between") {
      return sql`f.day BETWEEN ${filter.from ?? "0001-01-01"}::date AND ${filter.to ?? "9999-12-31"}::date`;
    }
    return sql`f.${sql.identifier(filter.field)} IN (${list(filter.op === "eq" ? [filter.value] : filter.values)})`;
  });
  const hidden = HIDDEN_STATUSES[spec.dataset];
  if (hidden !== undefined && !spec.filters.some((filter) => filter.field === "status")) {
    parts.push(sql`f.status NOT IN (${list(hidden)})`);
  }
  return parts.length === 0 ? sql`true` : sql.join(parts, sql` AND `);
}

interface Row extends Record<string, unknown> {
  /** Null on the totals. */
  readonly place: number | null;
  readonly matched: number | null;
  readonly period: string | null;
  readonly currency: string | null;
  readonly scale: number | null;
  readonly ids: readonly string[] | null;
  readonly names: readonly (string | null)[] | null;
  readonly amounts: readonly string[];
}

/**
 * Groups, then numbers the groups in the order asked for. The totals are added up from every group, so they
 * are right when the list is cut short.
 */
function question(spec: PulseQuerySpec, company: SQL, unit: Unit): SQL {
  const moneyNames: readonly string[] = DATASETS[spec.dataset].money;
  const hasMoney = spec.measures.some((measure) => moneyNames.includes(measure));
  const at = (prefix: string, index: number) => sql.identifier(`${prefix}${index}`);

  const grouped = [
    ...spec.dimensions.map((dimension, index) => sql`f.${sql.identifier(dimension)} AS ${at("d", index)}`),
    sql`${spec.timeGrain === undefined ? sql`NULL::text` : sql`COALESCE(${PERIOD[spec.timeGrain]}, ${sql.raw(`'${NO_DATE}'`)})`} AS period`,
    // Counts alone need no currency, so they are not split by it.
    hasMoney ? sql`f.currency, f.scale` : sql`NULL::text AS currency, NULL::int AS scale`,
  ];
  const keys = spec.dimensions.length + 3;
  const measures = spec.measures.map((measure, index) => sql`${moneyNames.includes(measure) ? sql`sum(f.${sql.identifier(measure)})` : sql`count(*)`} AS ${at("m", index)}`);

  const names = spec.dimensions.flatMap((dimension, index) => {
    const named = NAMED[dimension];
    return named === undefined
      ? []
      : [sql`LEFT JOIN LATERAL (SELECT ${named.name} AS name, ${named.sort} AS sort FROM ${named.table} n WHERE (n.tenant_id, n.company_id) = ${company} AND n.id = g.${at("d", index)}) ${at("n", index)} ON true`];
  });
  const sortOf = (index: number, down: SQL) => {
    const id = sql`g.${at("d", index)} COLLATE "C"${down}`;
    return NAMED[spec.dimensions[index]!] === undefined ? id : sql`${at("n", index)}.sort COLLATE "C"${down}, ${id}`;
  };
  const up = sql``;
  const usual = [sql`g.period COLLATE "C"`, ...spec.dimensions.map((_, index) => sortOf(index, up)), sql`g.currency COLLATE "C"`, sql`g.scale`];

  const order = spec.orderBy;
  const first: SQL[] = [];
  if (order !== undefined) {
    const down = order.direction === "desc" ? sql` DESC` : up;
    const measure = spec.measures.indexOf(order.field as Measure);
    const dimension = spec.dimensions.indexOf(order.field as Dimension);
    if (measure >= 0) {
      // Amounts in different currencies are never compared.
      first.push(...(moneyNames.includes(order.field) ? [sql`g.currency COLLATE "C"`, sql`g.scale`] : []), sql`g.${at("m", measure)}${down}`);
    } else {
      first.push(dimension >= 0 ? sortOf(dimension, down) : sql`g.period COLLATE "C"${down}`);
    }
  }

  const array = (parts: readonly SQL[]) => (parts.length === 0 ? sql`ARRAY[]::text[]` : sql`ARRAY[${comma(parts)}]::text[]`);
  return sql`
    WITH facts AS (${facts(spec.dataset, company, unit)}),
    grouped AS MATERIALIZED (
      SELECT ${comma([...grouped, ...measures])}
        FROM facts f
       WHERE ${conditions(spec)}
       GROUP BY ${sql.raw(Array.from({ length: keys }, (_, index) => index + 1).join(", "))}
    ), ranked AS (
      SELECT row_number() OVER (ORDER BY ${comma([...first, ...usual])}) AS place, NULL::bigint AS matched, g.period, g.currency, g.scale,
             ${array(spec.dimensions.map((_, index) => sql`g.${at("d", index)}`))} AS ids,
             ${array(spec.dimensions.map((dimension, index) => (NAMED[dimension] === undefined ? sql`NULL` : sql`${at("n", index)}.name`)))} AS names,
             ${array(spec.measures.map((_, index) => sql`g.${at("m", index)}`))} AS amounts
        FROM grouped g ${sql.join(names, sql` `)}
    )
    SELECT place::int, matched::int, period, currency, scale, ids, names, amounts
      FROM (
        SELECT * FROM ranked WHERE place <= ${spec.limit}::int
        UNION ALL
        SELECT NULL, count(*), NULL, g.currency, g.scale, NULL, NULL, ${array(spec.measures.map((_, index) => sql`sum(g.${at("m", index)})`))}
          FROM grouped g GROUP BY g.currency, g.scale
      ) answer
     ORDER BY place NULLS FIRST, currency COLLATE "C", scale`;
}

/** The caller has checked that the reader may read what the question is about. */
export async function readReport(db: OzenoDb, ctx: Pick<SecurityContext, "tenantId" | "companyId">, spec: PulseQuerySpec): Promise<PulseResult> {
  const { functionalCurrency, scale } = await getCompany(db, ctx);
  await readWholeCompany(db);
  await db.execute(sql`SELECT set_config('statement_timeout', ${`${MAX_SECONDS}s`}, true)`);
  let rows: readonly Row[];
  try {
    ({ rows } = await db.execute<Row>(question(spec, companyOf(ctx), { currency: functionalCurrency, scale })));
  } catch (error) {
    throw sqlstateOf(error) === "57014" ? new ReportTooSlowError() : error;
  }

  const moneyNames: readonly string[] = DATASETS[spec.dataset].money;
  const values = ({ amounts, currency, scale: decimals }: Row): PulseResult["totals"][number] =>
    Object.fromEntries(
      spec.measures.map((measure, index) => {
        const text = amounts[index] ?? "0";
        return [measure, moneyNames.includes(measure) && currency !== null && decimals !== null ? moneyOf(text, { currency, scale: decimals }) : Number(text)];
      }),
    );
  const groups = rows.filter((row) => row.place !== null);
  const totals = rows.filter((row) => row.place === null);
  const matched = totals.reduce((count, row) => count + (row.matched ?? 0), 0);
  return {
    rows: groups.map((row) => ({
      keys: { ...(row.period === null ? {} : { period: row.period }), ...Object.fromEntries(spec.dimensions.map((dimension, index) => [dimension, row.ids?.[index] ?? ""])) },
      names: Object.fromEntries(spec.dimensions.flatMap((dimension, index) => (row.names?.[index] == null ? [] : [[dimension, row.names[index]]]))),
      values: values(row),
    })),
    totals: totals.map(values),
    matched,
    truncated: matched > groups.length,
  };
}
