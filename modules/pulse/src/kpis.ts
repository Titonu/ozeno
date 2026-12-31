/**
 * @ozeno/pulse/kpis — Deterministic KPI pack (specs/pulse.spec.md §3.2, AGPLv3)
 */

import { computeWeightedPipeline, type Opportunity } from "@ozeno/crm";
import { evaluateReorderRules, type ReplenishmentSuggestion } from "@ozeno/inventory";
import { createMoney, isValidIsoCalendarDate, type Money, type SecurityContext } from "@ozeno/kernel";
import {
  assertSourceScope,
  compareText,
  currencyKey,
  Decimal,
  layerValue,
  ledgerNet,
  openAmount,
  PulseError,
  roundHalfUp,
  sumByCurrency,
  type PulseSource,
} from "./source.js";

export interface PulseThresholds {
  readonly overdueWarningDays: number;
  readonly arConcentrationBps: number;
  readonly marginCompressionBps: number;
  readonly ppvSpikeBps: number;
}

export const DEFAULT_PULSE_THRESHOLDS: PulseThresholds = Object.freeze({
  overdueWarningDays: 30,
  arConcentrationBps: 4000,
  marginCompressionBps: 500,
  ppvSpikeBps: 200,
});

export interface PulseConfig {
  readonly cashAccountIds: readonly string[];
  readonly cogsAccountIds: readonly string[];
  readonly inventoryAssetAccountId: string;
  readonly stockInterimAccountId: string;
  readonly purchasePriceVarianceAccountId?: string;
  readonly thresholds?: Partial<PulseThresholds>;
}

export interface PulseWindow {
  readonly asOfDate: string;
  readonly period: { readonly from: string; readonly to: string };
}

export interface MarginRatio {
  readonly currency: string;
  readonly scale: number;
  readonly bps: number | null;
}

export interface PulseKpis {
  readonly cashBalance: readonly Money[];
  readonly openAr: readonly Money[];
  readonly openAp: readonly Money[];
  readonly overdueAr: readonly Money[];
  readonly overdueAp: readonly Money[];
  readonly netCashPosition: readonly Money[];
  readonly revenue: readonly Money[];
  readonly cogs: readonly Money[];
  readonly grossMarginBps: readonly MarginRatio[];
  readonly weightedPipeline: readonly Money[];
  readonly inventoryValue: readonly Money[];
  readonly inventoryValueByProduct: readonly { readonly productId: string; readonly value: Money }[];
  readonly stockInterimBalance: readonly Money[];
  readonly openPoCount: number;
  readonly reorderAlertCount: number | null;
  readonly pendingProposalCount: number;
  readonly unreconciledBankLineCount: number | null;
}

export function assertWindow(window: PulseWindow): void {
  const { asOfDate, period } = window;
  if (![asOfDate, period.from, period.to].every(isValidIsoCalendarDate) || period.from > period.to) {
    throw new PulseError(`Invalid Pulse window (asOfDate ${asOfDate}, period ${period.from}..${period.to})`);
  }
}

const negate = (amounts: readonly Money[]): readonly Money[] =>
  amounts.map((m) => createMoney(-m.minorUnits, m.currency, m.scale));

export function computeProfitability(
  source: PulseSource,
  config: PulseConfig,
  period: PulseWindow["period"],
): Pick<PulseKpis, "revenue" | "cogs" | "grossMarginBps"> {
  const revenueIds = new Set(source.accounts.filter((a) => a.type === "revenue").map((a) => a.id));
  const revenue = negate(ledgerNet(source.journalEntries, revenueIds, period.from, period.to));
  const cogs = ledgerNet(source.journalEntries, new Set(config.cogsAccountIds), period.from, period.to);
  const groups = sumByCurrency([...revenue, ...cogs].map((m) => createMoney(0n, m.currency, m.scale)));
  const amountIn = (amounts: readonly Money[], key: string): bigint =>
    amounts.find((m) => currencyKey(m) === key)?.minorUnits ?? 0n;
  const grossMarginBps = groups.map((group) => {
    const rev = amountIn(revenue, currencyKey(group));
    const margin = rev - amountIn(cogs, currencyKey(group));
    return {
      currency: group.currency,
      scale: group.scale,
      bps: rev > 0n ? Number(roundHalfUp(new Decimal(margin.toString()).mul(10_000).div(rev.toString()))) : null,
    };
  });
  return { revenue, cogs, grossMarginBps };
}

export function replenishmentSuggestions(
  ctx: SecurityContext,
  source: PulseSource,
): readonly ReplenishmentSuggestion[] | null {
  return source.reorderRules === undefined
    ? null
    : evaluateReorderRules(
        source.inventory,
        source.reorderRules,
        ctx.tenantId,
        ctx.companyId,
        source.incomingQtyByKey,
      );
}

function weightedPipeline(source: PulseSource): readonly Money[] {
  const groups = new Map<string, Opportunity[]>();
  for (const opp of source.opportunities) {
    const key = currencyKey(opp.expectedRevenue);
    groups.set(key, [...(groups.get(key) ?? []), opp]);
  }
  return sumByCurrency(
    [...groups.values()].map((opps) => computeWeightedPipeline(opps, source.pipelineStages).totalWeighted),
  );
}

export function computePulseKpis(
  ctx: SecurityContext,
  source: PulseSource,
  config: PulseConfig,
  window: PulseWindow,
): PulseKpis {
  assertSourceScope(ctx, source);
  assertWindow(window);
  const { asOfDate } = window;

  const cashBalance = ledgerNet(source.journalEntries, new Set(config.cashAccountIds), undefined, asOfDate);
  const open = (direction: "customer_invoice" | "vendor_bill", overdueOnly: boolean): readonly Money[] =>
    sumByCurrency(
      source.invoices
        .filter(
          (i) =>
            i.direction === direction &&
            (i.status === "posted" || i.status === "partially_paid") &&
            (!overdueOnly || (i.dueDate ?? i.issueDate) < asOfDate),
        )
        .map(openAmount),
    );
  const openAr = open("customer_invoice", false);
  const openAp = open("vendor_bill", false);

  const byProduct = new Map<string, Money[]>();
  for (const layer of source.inventory.valuationLayers) {
    byProduct.set(layer.productId, [...(byProduct.get(layer.productId) ?? []), layerValue(layer)]);
  }
  const suggestions = replenishmentSuggestions(ctx, source);

  return Object.freeze({
    cashBalance,
    openAr,
    openAp,
    overdueAr: open("customer_invoice", true),
    overdueAp: open("vendor_bill", true),
    netCashPosition: sumByCurrency([...cashBalance, ...openAr, ...negate(openAp)]),
    ...computeProfitability(source, config, window.period),
    weightedPipeline: weightedPipeline(source),
    inventoryValue: sumByCurrency(source.inventory.valuationLayers.map(layerValue)),
    inventoryValueByProduct: [...byProduct.entries()]
      .sort(([a], [b]) => compareText(a, b))
      .flatMap(([productId, values]) => sumByCurrency(values).map((value) => ({ productId, value }))),
    stockInterimBalance: negate(
      ledgerNet(source.journalEntries, new Set([config.stockInterimAccountId]), undefined, asOfDate),
    ),
    openPoCount: source.purchaseOrders.filter(
      (po) => po.status === "confirmed" || po.status === "partially_received" || po.status === "received",
    ).length,
    reorderAlertCount: suggestions === null ? null : suggestions.length,
    pendingProposalCount: source.proposals.filter((p) => p.status === "pending").length,
    unreconciledBankLineCount:
      source.bankStatementLines === undefined
        ? null
        : source.bankStatementLines.filter((l) => l.status === "unmatched").length,
  });
}
