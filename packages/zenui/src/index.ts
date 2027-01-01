/**
 * @ozeno/zenui — MIT-licensed design tokens and formatting helpers
 *
 * Contract source of truth: specs/zenui-v2.spec.md
 * Boundary rule: ZERO imports from packages/kernel, modules, apps, or enterprise.
 */

export type GridDensity = "compact" | "default" | "comfortable";

export type ThemeMode = "dark" | "light";

const SIGNED_INT_REGEX = /^-?\d+$/;
const ISO_CURRENCY_REGEX = /^[A-Z]{3}$/;

function insertThousandsCommas(digits: string): string {
  const parts: string[] = [];
  let end = digits.length;
  while (end > 3) {
    parts.push(digits.slice(end - 3, end));
    end -= 3;
  }
  parts.push(digits.slice(0, end));
  parts.reverse();
  return parts.join(",");
}

/** The number alone, such as `-1,500.25`, for a column whose heading names the currency. */
export function formatAmount(minorUnitsStr: string, scale = 2): string {
  if (!SIGNED_INT_REGEX.test(minorUnitsStr)) {
    throw new Error(`Expected a signed integer string, got "${minorUnitsStr}"`);
  }
  if (!Number.isInteger(scale) || scale < 0 || scale > 6) {
    throw new Error(`scale must be an integer between 0 and 6, got ${scale}`);
  }
  // BigInt drops leading zeros and the sign of "-0" without losing digits.
  const minor = BigInt(minorUnitsStr);
  const digits = (minor < 0n ? -minor : minor).toString().padStart(scale + 1, "0");
  const split = digits.length - scale;
  const fraction = scale === 0 ? "" : `.${digits.slice(split)}`;
  return `${minor < 0n ? "-" : ""}${insertThousandsCommas(digits.slice(0, split))}${fraction}`;
}

/** An amount with its currency code, such as `USD 1,250.00` or `-USD 1,500.25`. */
export function formatMinorUnits(minorUnitsStr: string, currency: string, scale = 2): string {
  const code = currency.trim().toUpperCase();
  if (!ISO_CURRENCY_REGEX.test(code)) {
    throw new Error(`currency must be a 3-letter ISO-4217 code, got "${currency}"`);
  }
  const amount = formatAmount(minorUnitsStr, scale);
  return amount.startsWith("-") ? `-${code} ${amount.slice(1)}` : `${code} ${amount}`;
}

export function formatBps(bps: number): string {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new Error(`bps must be an integer between 0 and 10000, got ${bps}`);
  }
  const value = BigInt(bps);
  const whole = value / 100n;
  const frac = (value % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}%`;
}

export function getGridDensityHeightPx(density: GridDensity): number {
  switch (density) {
    case "compact":
      return 32;
    case "default":
      return 40;
    case "comfortable":
      return 48;
  }
}
