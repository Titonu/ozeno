/**
 * @ozeno/pulse/pivot — Report questions, and their answers over lists in memory (specs/pulse-slice2.spec.md §5, AGPLv3)
 *
 * The server answers them in PostgreSQL (`readReport`). `runPulseQuery` is the second opinion the tests
 * compare it with, so the two share the question and the shape of the answer, and nothing else.
 */

import { computeInvoiceTotals } from "@ozeno/accounting";
import { computeWeightedPipeline } from "@ozeno/crm";
import { createMoney, isValidIsoCalendarDate, type Money, type SecurityContext } from "@ozeno/kernel";
import { computePurchaseOrderTotals } from "@ozeno/purchase";
import { z } from "zod";
import { assertSourceScope, compareText, currencyKey, layerValue, openAmount, PulseError, type PulseSource } from "./source.js";

/** The period of a deal without an expected close date. */
export const NO_DATE = "(none)";

/** Documents that never counted; hidden unless the query filters on `status`. */
export const HIDDEN_STATUSES: Partial<Record<Dataset, readonly string[]>> = {
  invoices: ["draft", "voided"],
  purchase_orders: ["cancelled"],
};

/** Everything a question can name. Anything else is refused. */
export const DATASETS = {
  ledger_lines: {
    dimensions: ["accountId", "accountType"],
    time: "entryDate",
    money: ["debit", "credit", "net"],
    counts: ["line_count"],
  },
  invoices: {
    dimensions: ["direction", "status", "partyId"],
    time: "issueDate",
    money: ["grand_total", "amount_paid", "open_amount"],
    counts: ["count"],
  },
  opportunities: {
    dimensions: ["stageId", "stageCategory", "partyId"],
    time: "expectedCloseDate",
    money: ["expected_revenue", "weighted_revenue"],
    counts: ["count"],
  },
  inventory_valuation: {
    dimensions: ["productId"],
    time: "receivedDate",
    money: ["value"],
    counts: ["layer_count"],
  },
  purchase_orders: {
    dimensions: ["vendorPartyId", "status"],
    time: "orderDate",
    money: ["grand_total"],
    counts: ["count"],
  },
} as const;

export type Dataset = keyof typeof DATASETS;

const DIMENSIONS = ["accountId", "accountType", "direction", "status", "partyId", "stageId", "stageCategory", "productId", "vendorPartyId"] as const;
const TIMES = ["entryDate", "issueDate", "expectedCloseDate", "receivedDate", "orderDate"] as const;
const MEASURES = [
  "debit",
  "credit",
  "net",
  "line_count",
  "grand_total",
  "amount_paid",
  "open_amount",
  "expected_revenue",
  "weighted_revenue",
  "value",
  "layer_count",
  "count",
] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type Measure = (typeof MEASURES)[number];

const MAX_ROWS = 1000;
const value = z.string().min(1).max(200);
// PostgreSQL has no year 0000.
const day = z.string().refine((text) => isValidIsoCalendarDate(text) && text >= "0001-01-01", "Give a date as YYYY-MM-DD");
const filterField = z.enum([...DIMENSIONS, "currency"]).describe("A field this report can be grouped by, or currency.");
const WHERE_IDS = "An id comes from the tool that lists such records, for example accounting.account.list for accountId.";

const filterSchema = z.discriminatedUnion("op", [
  z.object({ field: filterField, op: z.literal("eq").describe("The field has exactly this value."), value: value.describe(`The id or word the field must have. ${WHERE_IDS}`) }).strict(),
  z.object({ field: filterField, op: z.literal("in").describe("The field has one of these values."), values: z.array(value).min(1).max(100).describe(`The ids or words the field may have. ${WHERE_IDS}`) }).strict(),
  z
    .object({
      field: z.enum(TIMES).describe("The date of what the report is about."),
      op: z.literal("between").describe("The date is from the first day to the last, both included."),
      from: day.describe("First day to include, as YYYY-MM-DD. Left out, from the start.").optional(),
      to: day.describe("Last day to include, as YYYY-MM-DD. Left out, with no end.").optional(),
    })
    .strict(),
]);

export const PulseQuerySpec = z
  .object({
    dataset: z.enum(["ledger_lines", "invoices", "opportunities", "inventory_valuation", "purchase_orders"]).describe("What the report is about."),
    dimensions: z.array(z.enum(DIMENSIONS)).max(3).default([]).describe("What to group by. Left out, one row per currency, or per period."),
    measures: z.array(z.enum(MEASURES)).min(1).max(4).describe("The figures to show."),
    filters: z.array(filterSchema).max(20).default([]).describe("Only records that match all of these."),
    timeGrain: z.enum(["day", "month", "quarter", "year"]).describe("Also group by the date, in periods of this length.").optional(),
    orderBy: z
      .object({
        field: z.enum([...DIMENSIONS, ...MEASURES, "period"]).describe("A field or figure of this report, or period with timeGrain."),
        direction: z.enum(["asc", "desc"]).describe("desc puts the largest or latest first."),
      })
      .strict()
      .describe("Left out, rows come by period and then by name.")
      .optional(),
    limit: z.number().int().min(1).max(MAX_ROWS).default(100).describe("Rows in the answer, 1000 at most. Left out, 100. The totals always cover every row."),
  })
  .strict()
  .superRefine((spec, refine) => {
    const def = DATASETS[spec.dataset];
    const dimensions: readonly string[] = def.dimensions;
    const measures: readonly string[] = [...def.money, ...def.counts];
    const reject = (message: string, ...path: (string | number)[]): void => refine.addIssue({ code: "custom", message, path });
    spec.dimensions.forEach((name, index) => {
      if (!dimensions.includes(name)) reject(`Unknown dimension "${name}" for ${spec.dataset}`, "dimensions", index);
    });
    spec.measures.forEach((name, index) => {
      if (!measures.includes(name)) reject(`Unknown measure "${name}" for ${spec.dataset}`, "measures", index);
    });
    spec.filters.forEach((filter, index) => {
      if (filter.op === "between") {
        if (filter.field !== def.time) reject(`The date of ${spec.dataset} is "${def.time}"`, "filters", index, "field");
        if (filter.from === undefined && filter.to === undefined) reject("Give the first day, the last day or both", "filters", index, "from");
        if (filter.from !== undefined && filter.to !== undefined && filter.from > filter.to) reject("The last day is before the first", "filters", index, "to");
      } else if (filter.field !== "currency" && !dimensions.includes(filter.field)) {
        reject(`Unknown filter field "${filter.field}" for ${spec.dataset}`, "filters", index, "field");
      }
    });
    if (new Set(spec.dimensions).size !== spec.dimensions.length) reject("Duplicate dimensions", "dimensions");
    if (new Set(spec.measures).size !== spec.measures.length) reject("Duplicate measures", "measures");
    const order: string | undefined = spec.orderBy?.field;
    const sortable: readonly string[] = [...spec.dimensions, ...spec.measures, ...(spec.timeGrain === undefined ? [] : ["period"])];
    if (order !== undefined && !sortable.includes(order)) reject(`orderBy field "${order}" is not part of the query`, "orderBy", "field");
  });

export type PulseQuerySpec = z.infer<typeof PulseQuerySpec>;

interface Name {
  readonly name: string;
  /** What its rows are sorted by, when that is not the name. */
  readonly sort?: string;
}

interface Fact {
  readonly fields: Readonly<Partial<Record<Dimension, string>>>;
  readonly date: string | undefined;
  readonly money: Readonly<Partial<Record<Measure, Money>>>;
}

function collectFacts(dataset: Dataset, source: PulseSource): readonly Fact[] {
  switch (dataset) {
    case "ledger_lines": {
      const types = new Map(source.accounts.map((a) => [a.id, a.type]));
      return source.journalEntries.flatMap((entry) =>
        entry.lines.map((line) => ({
          fields: { accountId: line.accountId, accountType: types.get(line.accountId) ?? "" },
          date: entry.entryDate,
          money: {
            debit: line.debit,
            credit: line.credit,
            net: createMoney(line.debit.minorUnits - line.credit.minorUnits, entry.currency, line.debit.scale),
          },
        })),
      );
    }
    case "invoices":
      return source.invoices.map((i) => ({
        fields: { direction: i.direction, status: i.status, partyId: i.partyId },
        date: i.issueDate,
        money: {
          grand_total: computeInvoiceTotals(i.lines, i.currency, i.scale).grandTotal,
          amount_paid: i.amountPaid,
          open_amount: openAmount(i),
        },
      }));
    case "opportunities":
      return source.opportunities.map((o) => ({
        fields: {
          stageId: o.stageId,
          stageCategory: source.pipelineStages.find((s) => s.id === o.stageId)?.category ?? "",
          partyId: o.partyId,
        },
        date: o.expectedCloseDate,
        money: {
          expected_revenue: o.expectedRevenue,
          weighted_revenue: computeWeightedPipeline([o], source.pipelineStages).totalWeighted,
        },
      }));
    case "inventory_valuation":
      return source.inventory.valuationLayers.map((layer) => ({
        fields: { productId: layer.productId },
        date: layer.receivedDate,
        money: { value: layerValue(layer) },
      }));
    case "purchase_orders":
      return source.purchaseOrders.map((po) => ({
        fields: { vendorPartyId: po.vendorPartyId, status: po.status },
        date: po.orderDate,
        money: { grand_total: computePurchaseOrderTotals(po.lines, po.currency, po.scale).grandTotal },
      }));
  }
}

function toPeriod(date: string | undefined, grain: NonNullable<PulseQuerySpec["timeGrain"]>): string {
  if (date === undefined) return NO_DATE;
  if (grain === "day") return date;
  if (grain === "month") return date.slice(0, 7);
  if (grain === "year") return date.slice(0, 4);
  return `${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
}

/** What each id is called. */
function namesOf(source: PulseSource): Partial<Record<Dimension, ReadonlyMap<string, Name>>> {
  const contacts = new Map(source.parties.map((party) => [party.id, { name: party.name }]));
  return {
    accountId: new Map(source.accounts.map((account) => [account.id, { name: `${account.code} ${account.name}` }])),
    partyId: contacts,
    vendorPartyId: contacts,
    // Stages are read in the order a deal goes through them.
    stageId: new Map(source.pipelineStages.map((stage) => [stage.id, { name: stage.name, sort: String(stage.sequence).padStart(10, "0") }])),
    productId: new Map(source.inventory.products.map((product) => [product.id, { name: `${product.sku} ${product.name}` }])),
  };
}

/** An amount, or a count as a number. */
export type PulseValues = Readonly<Record<string, Money | number>>;

export interface PulseRow {
  /** The period and the id or word of each field the question groups by. */
  readonly keys: Readonly<Record<string, string>>;
  /** What the ids among them are called. */
  readonly names: Readonly<Record<string, string>>;
  readonly values: PulseValues;
}

export interface PulseResult {
  readonly rows: readonly PulseRow[];
  /** Over every row that matched, one for each currency, also when the list is cut short. */
  readonly totals: readonly PulseValues[];
  /** How many rows matched. */
  readonly matched: number;
  readonly truncated: boolean;
}

export function runPulseQuery(ctx: SecurityContext, source: PulseSource, input: unknown): PulseResult {
  assertSourceScope(ctx, source);
  const spec = PulseQuerySpec.parse(input);
  const def = DATASETS[spec.dataset];
  const moneyNames: readonly string[] = def.money;
  const hasMoney = spec.measures.some((measure) => moneyNames.includes(measure));
  const names = namesOf(source);
  const hidden = spec.filters.some((f) => f.field === "status") ? [] : (HIDDEN_STATUSES[spec.dataset] ?? []);

  /** Adds one record, or one group, to what was added up before. */
  const plus = (before: PulseValues | undefined, of: (measure: Measure) => Money | number): PulseValues =>
    Object.fromEntries(
      spec.measures.map((measure): readonly [Measure, Money | number] => {
        const sum = before?.[measure];
        const more = of(measure);
        if (typeof more === "number") return [measure, (typeof sum === "number" ? sum : 0) + more];
        return [measure, typeof sum === "object" ? createMoney(sum.minorUnits + more.minorUnits, more.currency, more.scale) : more];
      }),
    );

  const groups = new Map<string, { readonly row: PulseRow; readonly unit: string }>();
  for (const fact of collectFacts(spec.dataset, source)) {
    const basis = Object.values(fact.money)[0];
    if (basis === undefined) throw new PulseError(`No money basis for ${spec.dataset}`);
    const matches = spec.filters.every((f) => {
      if (f.op === "between") {
        return fact.date !== undefined && (f.from === undefined || fact.date >= f.from) && (f.to === undefined || fact.date <= f.to);
      }
      const found = f.field === "currency" ? basis.currency : fact.fields[f.field];
      return found !== undefined && (f.op === "eq" ? found === f.value : f.values.includes(found));
    });
    if (!matches || hidden.includes(fact.fields.status ?? "")) continue;

    const keys: Record<string, string> = spec.timeGrain === undefined ? {} : { period: toPeriod(fact.date, spec.timeGrain) };
    const called: Record<string, string> = {};
    for (const dimension of spec.dimensions) {
      const id = fact.fields[dimension] ?? "";
      keys[dimension] = id;
      const name = names[dimension]?.get(id)?.name;
      if (name !== undefined) called[dimension] = name;
    }
    const unit = hasMoney ? currencyKey(basis) : "";
    const id = JSON.stringify([keys, unit]);
    const values = plus(groups.get(id)?.row.values, (measure) => fact.money[measure] ?? 1);
    groups.set(id, { row: { keys, names: called, values }, unit });
  }

  type Group = { readonly row: PulseRow; readonly unit: string };
  const byField = (field: Dimension | "period", a: Group, b: Group): number => {
    const sortOf = ({ row }: Group) => {
      const name = field === "period" ? undefined : names[field]?.get(row.keys[field] ?? "");
      return name?.sort ?? name?.name ?? "";
    };
    return compareText(sortOf(a), sortOf(b)) || compareText(a.row.keys[field] ?? "", b.row.keys[field] ?? "");
  };
  const usual = (a: Group, b: Group): number => {
    for (const field of ["period", ...spec.dimensions] as const) {
      const order = byField(field, a, b);
      if (order !== 0) return order;
    }
    return compareText(a.unit, b.unit);
  };
  const order = spec.orderBy;
  const asked = (a: Group, b: Group): number => {
    if (order === undefined) return 0;
    const sign = order.direction === "asc" ? 1 : -1;
    const [x, y] = [a.row.values[order.field], b.row.values[order.field]];
    if (x === undefined || y === undefined) return sign * byField(order.field as Dimension | "period", a, b);
    if (typeof x === "number" || typeof y === "number") return sign * (Number(x) - Number(y));
    // Amounts in different currencies are never compared.
    return compareText(a.unit, b.unit) || sign * (x.minorUnits < y.minorUnits ? -1 : x.minorUnits > y.minorUnits ? 1 : 0);
  };
  const sorted = [...groups.values()].sort((a, b) => asked(a, b) || usual(a, b));

  const totals = new Map<string, PulseValues>();
  for (const { row, unit } of sorted) {
    totals.set(unit, plus(totals.get(unit), (measure) => row.values[measure] ?? 0));
  }
  return Object.freeze({
    rows: sorted.slice(0, spec.limit).map(({ row }) => row),
    totals: [...totals].sort(([a], [b]) => compareText(a, b)).map(([, values]) => values),
    matched: sorted.length,
    truncated: sorted.length > spec.limit,
  });
}
