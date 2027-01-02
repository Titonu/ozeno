import { formatAmount, formatMinorUnits } from "@ozeno/zenui";
import type { MoneyDto } from "./api";

/**
 * How to show one column of amounts. When all share a currency, the heading names it once.
 * Otherwise every amount carries its own.
 */
export function moneyColumn(head: string, amounts: readonly (MoneyDto | undefined)[]): { readonly head: string; readonly show: (amount: MoneyDto) => string } {
  const currencies = new Set(amounts.flatMap((amount) => (amount === undefined ? [] : [amount.currency])));
  const [only] = currencies;
  return currencies.size === 1 && only !== undefined
    ? { head: `${head}, ${only}`, show: (amount) => formatAmount(amount.minorUnits, amount.scale) }
    : { head, show: (amount) => formatMinorUnits(amount.minorUnits, amount.currency, amount.scale) };
}

/** An amount under a heading that names the company's currency. One in another currency shows its own. */
export const amountUnder = (currency: string, amount: MoneyDto): string =>
  amount.currency === currency ? formatAmount(amount.minorUnits, amount.scale) : formatMinorUnits(amount.minorUnits, amount.currency, amount.scale);
