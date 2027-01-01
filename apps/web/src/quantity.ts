const DECIMAL_QTY_REGEX = /^\d+(?:\.\d{1,6})?$/;

/** `a - b` for two quantity strings, exact to six decimals. Zero or less gives null: nothing remains. */
export function remainingQty(a: string, b: string): string | null {
  const micros = toMicros(a) - toMicros(b);
  if (micros <= 0n) {
    return null;
  }
  const fraction = (micros % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  const whole = (micros / 1_000_000n).toString();
  return fraction.length === 0 ? whole : `${whole}.${fraction}`;
}

function toMicros(qty: string): bigint {
  if (!DECIMAL_QTY_REGEX.test(qty)) {
    throw new Error(`Invalid quantity string: "${qty}"`);
  }
  const [whole = "0", fraction = ""] = qty.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}
