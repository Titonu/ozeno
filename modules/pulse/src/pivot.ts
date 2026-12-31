/**
 * @ozeno/pulse/pivot — Allowlisted pivot AST & in-memory executor (specs/pulse.spec.md §3.3, AGPLv3)
 */

import { computeInvoiceTotals } from "@ozeno/accounting";
import { computeWeightedPipeline } from "@ozeno/crm";
import { createMoney, isValidIsoCalendarDate, type Money, type SecurityContext } from "@ozeno/kernel";
import { computePurchaseOrderTotals } from "@ozeno/purchase";
import { z } from "zod";
import { assertSourceScope, compareText, layerValue, openAmount, PulseError, type PulseSource } from "./source.js";

const NO_VALUE = "(none)";

/** Documents that never counted; hidden unless the query filters on `status`. */
const HIDDEN_STATUSES: Partial<Record<Dataset, readonly string[]>> = {
  invoices: ["draft", "voided"],
  purchase_orders: ["cancelled"],
};

const DATASETS = {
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
    dimensions: ["stageId", "stageCategory", "partyId", "ownerId"],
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

type Dataset = keyof typeof DATASETS;

const filterSchema = z.discriminatedUnion("op", [
  z.object({ field: z.string(), op: z.literal("eq"), value: z.string() }).strict(),
  z.object({ field: z.string(), op: z.literal("in"), values: z.array(z.string()).min(1) }).strict(),
  z.object({ field: z.string(), op: z.literal("between"), from: z.string(), to: z.string() }).strict(),
]);

export const PulseQuerySpec = z
  .object({
    dataset: z.enum(["ledger_lines", "invoices", "opportunities", "inventory_valuation", "purchase_orders"]),
    dimensions: z.array(z.string()).default([]),
    measures: z.array(z.string()).min(1),
    filters: z.array(filterSchema).default([]),
    timeGrain: z.enum(["day", "month", "quarter", "year"]).optional(),
    orderBy: z.object({ field: z.string(), direction: z.enum(["asc", "desc"]) }).strict().optional(),
    limit: z.number().int().min(1).max(1000).default(1000),
  })
  .strict()
  .superRefine((spec, refine) => {
    const def = DATASETS[spec.dataset];
    const dimensions: readonly string[] = def.dimensions;
    const measures: readonly string[] = [...def.money, ...def.counts];
    const reject = (message: string): void => refine.addIssue({ code: z.ZodIssueCode.custom, message });
    for (const d of spec.dimensions) {
      if (!dimensions.includes(d)) reject(`Unknown dimension "${d}" for ${spec.dataset}`);
    }
    for (const m of spec.measures) {
      if (!measures.includes(m)) reject(`Unknown measure "${m}" for ${spec.dataset}`);
    }
    for (const f of spec.filters) {
      if (f.field !== "currency" && f.field !== def.time && !dimensions.includes(f.field)) {
        reject(`Unknown filter field "${f.field}" for ${spec.dataset}`);
      }
      if (f.op === "between" && (f.field !== def.time || ![f.from, f.to].every(isValidIsoCalendarDate))) {
        reject(`"between" requires ISO dates on "${def.time}"`);
      }
    }
    if (new Set(spec.measures).size !== spec.measures.length) reject("Duplicate measures");
    const order = spec.orderBy?.field;
    if (
      order !== undefined &&
      !spec.dimensions.includes(order) &&
      !spec.measures.includes(order) &&
      !(order === "period" && spec.timeGrain !== undefined)
    ) {
      reject(`orderBy field "${order}" is not part of the query`);
    }
  });

export type PulseQuerySpec = z.infer<typeof PulseQuerySpec>;

interface Fact {
  readonly fields: Readonly<Record<string, string>>;
  readonly date: string | undefined;
  readonly money: Readonly<Record<string, Money>>;
}

function collectFacts(dataset: Dataset, source: PulseSource): readonly Fact[] {
  switch (dataset) {
    case "ledger_lines": {
      const types = new Map(source.accounts.map((a) => [a.id, a.type]));
      return source.journalEntries.flatMap((entry) =>
        entry.lines.map((line) => ({
          fields: { accountId: line.accountId, accountType: types.get(line.accountId) ?? NO_VALUE },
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
          stageCategory: source.pipelineStages.find((s) => s.id === o.stageId)?.category ?? NO_VALUE,
          partyId: o.partyId,
          ownerId: o.ownerId,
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
  if (date === undefined) return NO_VALUE;
  if (grain === "day") return date;
  if (grain === "month") return date.slice(0, 7);
  if (grain === "year") return date.slice(0, 4);
  return `${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
}

export interface PulseRow {
  readonly keys: Readonly<Record<string, string>>;
  /** Present whenever a money measure is requested; money values are minor units in this currency. */
  readonly currency?: string;
  readonly scale?: number;
  readonly values: Readonly<Record<string, bigint | number>>;
}

export interface PulseResult {
  readonly rows: readonly PulseRow[];
  readonly truncated: boolean;
  readonly epistemicState: "ozeno_jade";
}

export function runPulseQuery(ctx: SecurityContext, source: PulseSource, input: unknown): PulseResult {
  assertSourceScope(ctx, source);
  const spec = PulseQuerySpec.parse(input);
  const def = DATASETS[spec.dataset];
  const moneyNames: readonly string[] = def.money;
  const moneyMeasures = spec.measures.filter((m) => moneyNames.includes(m));
  const groups = new Map<string, PulseRow>();
  const hidden = spec.filters.some((f) => f.field === "status") ? [] : (HIDDEN_STATUSES[spec.dataset] ?? []);

  for (const fact of collectFacts(spec.dataset, source)) {
    const amounts = Object.values(fact.money);
    const unit = amounts[0];
    if (unit === undefined) throw new PulseError(`No money basis for ${spec.dataset}`);
    const fieldValue = (field: string): string | undefined =>
      field === "currency" ? unit.currency : field === def.time ? fact.date : fact.fields[field];
    const matches = spec.filters.every((f) => {
      const value = fieldValue(f.field);
      if (value === undefined) return false;
      if (f.op === "eq") return value === f.value;
      if (f.op === "in") return f.values.includes(value);
      return value >= f.from && value <= f.to;
    });
    if (!matches || hidden.includes(fact.fields["status"] ?? "")) continue;

    const keys: Record<string, string> = {};
    for (const d of spec.dimensions) keys[d] = fact.fields[d] ?? NO_VALUE;
    if (spec.timeGrain !== undefined) keys["period"] = toPeriod(fact.date, spec.timeGrain);
    const currency = moneyMeasures.length > 0 ? { currency: unit.currency, scale: unit.scale } : {};
    const id = JSON.stringify([keys, currency]);
    const values: Record<string, bigint | number> = { ...groups.get(id)?.values };
    for (const m of spec.measures) {
      values[m] = moneyNames.includes(m)
        ? ((values[m] as bigint | undefined) ?? 0n) + fact.money[m]!.minorUnits
        : ((values[m] as number | undefined) ?? 0) + 1;
    }
    groups.set(id, { keys, ...currency, values });
  }

  const unitOf = (row: PulseRow): string => `${row.currency ?? ""}:${row.scale ?? ""}`;
  const rows = [...groups.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([, row]) => row);
  const order = spec.orderBy;
  if (order !== undefined) {
    const sign = order.direction === "asc" ? 1 : -1;
    const isMeasure = spec.measures.includes(order.field);
    rows.sort((a, b) => {
      if (!isMeasure) return sign * compareText(a.keys[order.field] ?? "", b.keys[order.field] ?? "");
      // Money is never compared across currencies: partition by currency first.
      const byUnit = moneyNames.includes(order.field) ? compareText(unitOf(a), unitOf(b)) : 0;
      if (byUnit !== 0) return byUnit;
      const x = a.values[order.field]!;
      const y = b.values[order.field]!;
      return sign * (x < y ? -1 : x > y ? 1 : 0);
    });
  }

  return Object.freeze({
    rows: rows.slice(0, spec.limit),
    truncated: rows.length > spec.limit,
    epistemicState: "ozeno_jade",
  });
}
