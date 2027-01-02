import { Decimal } from "decimal.js";

/**
 * What one document line comes to, in minor units. Orders, invoices, bills and the forms people type them
 * in all use this, so a total on screen is the total that is posted. It imports nothing a browser lacks.
 */

/** Enough digits that no product of a quantity and a price is ever rounded before the last step. */
const Exact = Decimal.clone({ precision: 60 });

const halfUp = (value: Decimal): bigint => BigInt(value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0));
const share = (minor: bigint, bps: number): bigint => halfUp(new Exact(minor.toString()).mul(bps).div(10_000));

export interface LineAmounts {
  readonly gross: bigint;
  readonly discount: bigint;
  readonly net: bigint;
  readonly tax: bigint;
}

/** The caller has checked the values: a positive decimal quantity, and rates from 0 to 10,000 basis points. */
export function lineAmounts(line: {
  readonly quantity: string;
  readonly unitPriceMinor: bigint;
  readonly discountBps?: number;
  readonly taxRateBps: number;
}): LineAmounts {
  const gross = halfUp(new Exact(line.quantity).mul(line.unitPriceMinor.toString()));
  const discount = share(gross, line.discountBps ?? 0);
  const net = gross - discount;
  return { gross, discount, net, tax: share(net, line.taxRateBps) };
}
