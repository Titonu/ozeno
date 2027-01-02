/**
 * @ozeno/pulse/totals — What the daily brief adds up (specs/pulse-slice2.spec.md §2, §3, AGPLv3)
 *
 * The server calculates these totals in PostgreSQL (pg/totals.ts). `computeTotals` does the same over lists
 * in memory: it is the second opinion the tests compare with, and no server code calls it.
 */

import { openAmountAsOf, type DocumentDirection } from "@ozeno/accounting";
import { computeWeightedPipeline, type Opportunity } from "@ozeno/crm";
import { evaluateReorderRules } from "@ozeno/inventory";
import { createMoney, isValidIsoCalendarDate, type CurrencyCode, type Money, type SecurityContext } from "@ozeno/kernel";
import { assertSourceScope, compareText, currencyKey, layerValue, ledgerNet, PulseError, sumByCurrency, type PulseSource } from "./source.js";

const PERIOD_DAYS = 30;
const DAY_MS = 86_400_000;
const toDay = (isoDate: string): number => Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS;
const fromDay = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);

export interface Days {
  readonly from: string;
  readonly to: string;
}

export interface BriefDays {
  readonly today: string;
  /** The last 30 days, today included. */
  readonly period: Days;
  /** The 30 days before those. */
  readonly previous: Days;
}

export function briefDays(today: string): BriefDays {
  if (!isValidIsoCalendarDate(today)) {
    throw new PulseError(`Invalid date "${today}"`);
  }
  const day = toDay(today);
  const endingOn = (last: number): Days => ({ from: fromDay(last - PERIOD_DAYS + 1), to: fromDay(last) });
  return { today, period: endingOn(day), previous: endingOn(day - PERIOD_DAYS) };
}

export interface Named {
  readonly id: string;
  readonly name: string;
}

/** What is left to pay on one side, today. */
export interface Owed {
  readonly open: readonly Money[];
  readonly late: readonly { readonly amount: Money; readonly oldestDays: number }[];
}

export interface Debtor {
  readonly contact: Named;
  readonly amount: Money;
  /** How many customers owe in this currency. */
  readonly customers: number;
}

export interface TwoPeriods {
  readonly now: readonly Money[];
  readonly before: readonly Money[];
}

export interface LedgerTotals {
  /** Everything posted up to today. */
  readonly posted: readonly { readonly debits: Money; readonly credits: Money }[];
  /** Absent while no account is marked as bank or cash. */
  readonly cash?: readonly Money[];
  /** Accounts that payments went through without that mark. */
  readonly unmarkedPaymentAccounts: readonly Named[];
  readonly customers: Owed;
  readonly suppliers: Owed;
  /** The two customers who owe most, for each currency. No more than two can be over 40%. */
  readonly largestDebtors: readonly Debtor[];
  readonly revenue: TwoPeriods;
  /** Absent while the company has no stock accounts. */
  readonly costOfGoodsSold?: TwoPeriods;
  readonly goodsNotBilled?: readonly Money[];
  /** In the last 30 days. Absent without a price variance account: then no variance can be posted. */
  readonly priceVariance?: readonly Money[];
}

/** How many products need ordering or chasing (specs/reorder-rules.spec.md §6). */
export interface StockLow {
  readonly low: number;
  /** Waiting for an order that is late. */
  readonly late: number;
  /** The first three by code, low ones first. */
  readonly first: readonly { readonly code: string; readonly name: string; readonly state: "low" | "late" }[];
}

/** What the brief keeps of the stock levels, wherever they were worked out. */
export function stockLowOf(levels: readonly { readonly code: string; readonly name: string; readonly state: string; readonly lateSince?: string }[]): StockLow {
  const byCode = [...levels].sort((a, b) => compareText(a.code, b.code));
  const low = byCode.filter((level) => level.state === "low");
  const late = byCode.filter((level) => level.lateSince !== undefined);
  const named = (state: "low" | "late", rows: typeof byCode) => rows.map(({ code, name }) => ({ code, name, state }));
  return { low: low.length, late: late.length, first: [...named("low", low), ...named("late", late)].slice(0, 3) };
}

/** A part is absent when the reader may not see it. */
export interface BriefTotals {
  readonly days: BriefDays;
  readonly currency: CurrencyCode;
  readonly scale: number;
  readonly ledger?: LedgerTotals;
  readonly stockValue?: readonly Money[];
  readonly openDeals?: readonly Money[];
  readonly openPurchaseOrders?: number;
  readonly stockLow?: StockLow;
}

/** The accounts the company's settings name. */
export interface PulseConfig {
  readonly currency: CurrencyCode;
  readonly scale: number;
  readonly cashAccountIds: readonly string[];
  /** Receivables, input tax and stock: assets that are never where a payment goes. */
  readonly documentAccountIds: readonly string[];
  readonly cogsAccountId?: string;
  readonly stockInterimAccountId?: string;
  readonly purchasePriceVarianceAccountId?: string;
}

const negate = (amounts: readonly Money[]): readonly Money[] => amounts.map((m) => createMoney(-m.minorUnits, m.currency, m.scale));

function postedTotals(source: PulseSource, today: string): LedgerTotals["posted"] {
  const totals = new Map<string, { debits: Money; credits: Money }>();
  for (const line of source.journalEntries.filter((entry) => entry.entryDate <= today).flatMap((entry) => entry.lines)) {
    const key = currencyKey(line.debit);
    const { debits, credits } = totals.get(key) ?? { debits: createMoney(0n, line.debit.currency, line.debit.scale), credits: createMoney(0n, line.debit.currency, line.debit.scale) };
    totals.set(key, {
      debits: createMoney(debits.minorUnits + line.debit.minorUnits, debits.currency, debits.scale),
      credits: createMoney(credits.minorUnits + line.credit.minorUnits, credits.currency, credits.scale),
    });
  }
  return [...totals].sort(([a], [b]) => compareText(a, b)).map(([, total]) => total);
}

function unmarkedPaymentAccounts(source: PulseSource, config: PulseConfig, today: string): readonly Named[] {
  const payments = new Set(
    source.invoices
      .flatMap((invoice) => invoice.settlements ?? [])
      .filter((s) => s.date <= today && (s.reversedOn === undefined || s.reversedOn > today))
      .map((s) => s.entryId),
  );
  const used = new Set(source.journalEntries.filter((entry) => payments.has(entry.id)).flatMap((entry) => entry.lines.map((line) => line.accountId)));
  const known = [...config.cashAccountIds, ...config.documentAccountIds];
  return source.accounts
    .filter((account) => account.type === "asset" && used.has(account.id) && !known.includes(account.id))
    .sort((a, b) => compareText(a.code, b.code))
    .map((account) => ({ id: account.id, name: `${account.code} ${account.name}` }));
}

interface OpenItem {
  readonly partyId: string;
  readonly amount: Money;
  readonly daysLate: number;
}

function openItems(source: PulseSource, direction: DocumentDirection, today: string): readonly OpenItem[] {
  return source.invoices
    .filter((invoice) => invoice.direction === direction)
    .map((invoice) => ({ partyId: invoice.partyId, amount: openAmountAsOf(invoice, today), daysLate: toDay(today) - toDay(invoice.dueDate ?? invoice.issueDate) }))
    .filter((item) => item.amount.minorUnits > 0n);
}

function owed(items: readonly OpenItem[]): Owed {
  const late = items.filter((item) => item.daysLate > 0);
  return {
    open: sumByCurrency(items.map((item) => item.amount)),
    late: sumByCurrency(late.map((item) => item.amount)).map((amount) => ({
      amount,
      oldestDays: Math.max(...late.filter((item) => currencyKey(item.amount) === currencyKey(amount)).map((item) => item.daysLate)),
    })),
  };
}

function largestDebtors(source: PulseSource, items: readonly OpenItem[]): readonly Debtor[] {
  return sumByCurrency(items.map((item) => item.amount)).flatMap((total) => {
    const inCurrency = items.filter((item) => currencyKey(item.amount) === currencyKey(total));
    const parties = [...new Set(inCurrency.map((item) => item.partyId))];
    return parties
      .flatMap((id) => sumByCurrency(inCurrency.filter((item) => item.partyId === id).map((item) => item.amount)).map((amount) => ({ id, amount })))
      .sort((a, b) => (a.amount.minorUnits === b.amount.minorUnits ? compareText(a.id, b.id) : a.amount.minorUnits > b.amount.minorUnits ? -1 : 1))
      .slice(0, 2)
      .map(({ id, amount }) => ({ contact: { id, name: source.parties.find((party) => party.id === id)?.name ?? id }, amount, customers: parties.length }));
  });
}

function lowStock(ctx: SecurityContext, source: PulseSource, today: string): StockLow {
  const { reorder, inventory } = source;
  if (reorder === undefined) {
    return stockLowOf([]);
  }
  const purchases = source.purchaseOrders.flatMap((order) =>
    order.lines.map((line) => ({
      productId: line.productId,
      orderedQty: line.orderedQty,
      receivedQty: line.receivedQty,
      orderStatus: order.status,
      orderDate: order.orderDate,
      ...(order.expectedDate === undefined ? {} : { expectedDate: order.expectedDate }),
    })),
  );
  const levels = evaluateReorderRules(inventory, reorder.rules, { sales: reorder.sales, purchases, locationId: reorder.locationId, today }, ctx.tenantId, ctx.companyId);
  return stockLowOf(
    levels.map((level) => {
      const product = inventory.products.find((candidate) => candidate.id === level.productId);
      return { ...level, code: product?.sku ?? level.productId, name: product?.name ?? level.productId };
    }),
  );
}

function weightedDeals(source: PulseSource): readonly Money[] {
  const groups = new Map<string, Opportunity[]>();
  for (const opp of source.opportunities) {
    const key = currencyKey(opp.expectedRevenue);
    groups.set(key, [...(groups.get(key) ?? []), opp]);
  }
  return sumByCurrency([...groups.values()].map((opps) => computeWeightedPipeline(opps, source.pipelineStages).totalWeighted));
}

export function computeTotals(ctx: SecurityContext, source: PulseSource, config: PulseConfig, today: string): BriefTotals {
  assertSourceScope(ctx, source);
  const days = briefDays(today);
  const entries = source.journalEntries;
  const revenueIds = new Set(source.accounts.filter((a) => a.type === "revenue").map((a) => a.id));
  const receivables = openItems(source, "customer_invoice", today);
  const within = (accountIds: ReadonlySet<string>, { from, to }: Days) => ledgerNet(entries, accountIds, from, to);
  const { cogsAccountId, stockInterimAccountId, purchasePriceVarianceAccountId } = config;

  return {
    days,
    currency: config.currency,
    scale: config.scale,
    ledger: {
      posted: postedTotals(source, today),
      ...(config.cashAccountIds.length === 0 ? {} : { cash: ledgerNet(entries, new Set(config.cashAccountIds), undefined, today) }),
      unmarkedPaymentAccounts: unmarkedPaymentAccounts(source, config, today),
      customers: owed(receivables),
      suppliers: owed(openItems(source, "vendor_bill", today)),
      largestDebtors: largestDebtors(source, receivables),
      revenue: { now: negate(within(revenueIds, days.period)), before: negate(within(revenueIds, days.previous)) },
      ...(cogsAccountId === undefined ? {} : { costOfGoodsSold: { now: within(new Set([cogsAccountId]), days.period), before: within(new Set([cogsAccountId]), days.previous) } }),
      ...(stockInterimAccountId === undefined ? {} : { goodsNotBilled: negate(ledgerNet(entries, new Set([stockInterimAccountId]), undefined, today)) }),
      ...(purchasePriceVarianceAccountId === undefined ? {} : { priceVariance: within(new Set([purchasePriceVarianceAccountId]), days.period) }),
    },
    stockValue: sumByCurrency(source.inventory.valuationLayers.map(layerValue)),
    openDeals: weightedDeals(source),
    openPurchaseOrders: source.purchaseOrders.filter((po) => po.status === "confirmed" || po.status === "partially_received" || po.status === "received").length,
    stockLow: lowStock(ctx, source, today),
  };
}
