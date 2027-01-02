/**
 * @ozeno/pulse/brief — The daily brief: figures and what needs a look (specs/pulse-slice2.spec.md §3, §4, AGPLv3)
 *
 * One pure function over totals, so each rule is written once, wherever the totals were added up.
 */

import { createMoney, type Money } from "@ozeno/kernel";
import { compareText, currencyKey, Decimal, roundHalfUp, sumByCurrency } from "./source.js";
import type { BriefDays, BriefTotals, LedgerTotals, Named, Owed, StockLow } from "./totals.js";

const LIMITS = {
  /** One customer's share of what all customers owe. */
  debtorShareBps: 4000n,
  /** Below this, one customer always has a large share. */
  debtorCustomers: 3,
  marginFallBps: 500,
  priceVarianceBps: 200n,
} as const;

/** "stopped": the books are wrong. "attention": a person should look. */
export type Finding = { readonly state: "stopped" | "attention" } & (
  | { readonly check: "ledger_unbalanced"; readonly debits: Money; readonly credits: Money }
  | { readonly check: "customers_late" | "suppliers_late"; readonly amount: Money; readonly oldestDays: number }
  | { readonly check: "one_customer_owes_most"; readonly contact: Named; readonly amount: Money; readonly shareBps: number }
  | { readonly check: "margin_fell"; readonly currency: string; readonly beforeBps: number; readonly nowBps: number }
  | { readonly check: "purchase_prices_drifted"; readonly variance: Money; readonly costOfGoodsSold: Money }
  | { readonly check: "payment_account_unmarked"; readonly account: Named }
  | ({ readonly check: "stock_low" } & StockLow)
);

export interface NotChecked {
  readonly check: Finding["check"];
  readonly reason: string;
}

export interface Unknown {
  /** Why there is no figure. */
  readonly unknown: string;
}
export type Amounts = readonly Money[];

export interface Margin {
  readonly currency: string;
  /** Null without revenue. */
  readonly bps: number | null;
}

/** A figure is absent when the reader may not see it. */
export interface BriefFigures {
  readonly cash?: Amounts | Unknown;
  readonly customersOwe?: { readonly total: Amounts; readonly late: Amounts };
  readonly suppliersAreOwed?: { readonly total: Amounts; readonly late: Amounts };
  readonly cashAfterSettling?: Amounts | Unknown;
  readonly revenue?: { readonly now: Amounts; readonly before: Amounts };
  readonly costOfGoodsSold?: { readonly now: Amounts; readonly before: Amounts } | Unknown;
  readonly grossMargin?: { readonly now: readonly Margin[]; readonly before: readonly Margin[] } | Unknown;
  readonly goodsNotBilled?: Amounts | Unknown;
  readonly stockValue?: Amounts;
  readonly openDeals?: Amounts;
  readonly openPurchaseOrders?: number;
}

export interface DailyBrief extends BriefDays {
  readonly findings: readonly Finding[];
  readonly notChecked: readonly NotChecked[];
  readonly figures: BriefFigures;
}

const NO_CASH_ACCOUNT: Unknown = { unknown: "Mark your bank and cash accounts in Settings" };
const NO_STOCK_ACCOUNTS: Unknown = { unknown: "This company has no stock accounts yet" };

const negated = (amount: Money): Money => createMoney(-amount.minorUnits, amount.currency, amount.scale);
const ratioBps = (part: bigint, whole: bigint): number => Number(roundHalfUp(new Decimal(part.toString()).mul(10_000).div(whole.toString())));

/** Nothing owed is zero in the company's currency, not an empty answer. */
const withZero = ({ currency, scale }: BriefTotals, amounts: Amounts): Amounts => (amounts.length === 0 ? [createMoney(0n, currency, scale)] : amounts);

function margins(revenue: Amounts, cost: Amounts): readonly Margin[] {
  const units = new Map([...revenue, ...cost].map((amount) => [currencyKey(amount), amount]));
  const inUnit = (amounts: Amounts, key: string): bigint => amounts.find((amount) => currencyKey(amount) === key)?.minorUnits ?? 0n;
  return [...units]
    .sort(([a], [b]) => compareText(a, b))
    .map(([key, { currency }]) => {
      const sold = inUnit(revenue, key);
      return { currency, bps: sold > 0n ? ratioBps(sold - inUnit(cost, key), sold) : null };
    });
}

function ledgerFigures(totals: BriefTotals, ledger: LedgerTotals): BriefFigures {
  const show = (amounts: Amounts) => withZero(totals, amounts);
  const side = (owed: Owed) => ({ total: show(owed.open), late: show(owed.late.map(({ amount }) => amount)) });
  const { cash, revenue, costOfGoodsSold: cost, goodsNotBilled } = ledger;
  return {
    cash: cash === undefined ? NO_CASH_ACCOUNT : show(cash),
    customersOwe: side(ledger.customers),
    suppliersAreOwed: side(ledger.suppliers),
    cashAfterSettling: cash === undefined ? NO_CASH_ACCOUNT : show(sumByCurrency([...cash, ...ledger.customers.open, ...ledger.suppliers.open.map(negated)])),
    revenue: { now: show(revenue.now), before: show(revenue.before) },
    costOfGoodsSold: cost === undefined ? NO_STOCK_ACCOUNTS : { now: show(cost.now), before: show(cost.before) },
    grossMargin: cost === undefined ? NO_STOCK_ACCOUNTS : { now: margins(revenue.now, cost.now), before: margins(revenue.before, cost.before) },
    goodsNotBilled: goodsNotBilled === undefined ? NO_STOCK_ACCOUNTS : show(goodsNotBilled),
  };
}

function check(ledger: LedgerTotals): Pick<DailyBrief, "findings" | "notChecked"> {
  const findings: Finding[] = [];
  const notChecked: NotChecked[] = [];

  for (const { debits, credits } of ledger.posted) {
    if (debits.minorUnits !== credits.minorUnits) {
      findings.push({ check: "ledger_unbalanced", state: "stopped", debits, credits });
    }
  }
  for (const late of ledger.customers.late) {
    findings.push({ check: "customers_late", state: "attention", ...late });
  }
  for (const late of ledger.suppliers.late) {
    findings.push({ check: "suppliers_late", state: "attention", ...late });
  }
  for (const { contact, amount, customers } of ledger.largestDebtors) {
    const total = ledger.customers.open.find((open) => currencyKey(open) === currencyKey(amount))?.minorUnits ?? 0n;
    if (customers >= LIMITS.debtorCustomers && amount.minorUnits * 10_000n > total * LIMITS.debtorShareBps) {
      findings.push({ check: "one_customer_owes_most", state: "attention", contact, amount, shareBps: ratioBps(amount.minorUnits, total) });
    }
  }

  const cost = ledger.costOfGoodsSold;
  if (cost !== undefined) {
    const before = margins(ledger.revenue.before, cost.before);
    let compared = false;
    for (const { currency, bps: nowBps } of margins(ledger.revenue.now, cost.now)) {
      const beforeBps = before.find((margin) => margin.currency === currency)?.bps ?? null;
      if (nowBps === null || beforeBps === null) {
        continue;
      }
      compared = true;
      if (beforeBps - nowBps >= LIMITS.marginFallBps) {
        findings.push({ check: "margin_fell", state: "attention", currency, beforeBps, nowBps });
      }
    }
    if (!compared) {
      notChecked.push({ check: "margin_fell", reason: "No sales in both periods to compare" });
    }
  } else {
    notChecked.push({ check: "margin_fell", reason: NO_STOCK_ACCOUNTS.unknown });
  }

  for (const variance of ledger.priceVariance ?? []) {
    const sold = cost?.now.find((amount) => currencyKey(amount) === currencyKey(variance)) ?? createMoney(0n, variance.currency, variance.scale);
    const size = variance.minorUnits < 0n ? -variance.minorUnits : variance.minorUnits;
    if (size * 10_000n > (sold.minorUnits > 0n ? sold.minorUnits : 0n) * LIMITS.priceVarianceBps) {
      findings.push({ check: "purchase_prices_drifted", state: "attention", variance, costOfGoodsSold: sold });
    }
  }
  if (ledger.cash === undefined) {
    notChecked.push({ check: "payment_account_unmarked", reason: NO_CASH_ACCOUNT.unknown });
  } else {
    for (const account of ledger.unmarkedPaymentAccounts) {
      findings.push({ check: "payment_account_unmarked", state: "attention", account });
    }
  }
  return { findings, notChecked };
}

/** Findings come in a fixed order, with the one that means the books are wrong first. */
export function buildBrief(totals: BriefTotals): DailyBrief {
  const { days, ledger, stockValue, openDeals, openPurchaseOrders, stockLow } = totals;
  const { findings, notChecked } = ledger === undefined ? { findings: [], notChecked: [] } : check(ledger);
  const low: readonly Finding[] = stockLow === undefined || stockLow.low + stockLow.late === 0 ? [] : [{ check: "stock_low", state: "attention", ...stockLow }];
  return {
    ...days,
    findings: [...findings, ...low],
    notChecked,
    figures: {
      ...(ledger === undefined ? {} : ledgerFigures(totals, ledger)),
      ...(stockValue === undefined ? {} : { stockValue: withZero(totals, stockValue) }),
      ...(openDeals === undefined ? {} : { openDeals: withZero(totals, openDeals) }),
      ...(openPurchaseOrders === undefined ? {} : { openPurchaseOrders }),
    },
  };
}
