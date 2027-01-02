import { useState } from "react";
import { lineAmounts } from "@ozeno/accounting/line-amounts";
import { formatAmount } from "@ozeno/zenui";
import { newId } from "../api";
import { percentToBps } from "../percent";
import { Typed, typedAmount, typedQuantity } from "../typed";
import type { Line } from "../ui/LinesInput";

/** What a line comes to, by the same function the server posts with. Null until it can be read. */
function amountsOf(line: Line, scale: number) {
  const quantity = typedQuantity(line["quantity"] ?? "");
  const price = typedAmount(line["unitPriceMinor"] ?? "", scale);
  const discountBps = percentToBps(line["discountBps"] || "0");
  const taxRateBps = percentToBps(line["taxRateBps"] ?? "");
  return quantity === null || price === null || discountBps === null || taxRateBps === null
    ? null
    : lineAmounts({ quantity, unitPriceMinor: BigInt(price), discountBps, taxRateBps });
}

/** The figures under priced lines, while they are typed. */
export function pricedFigures(lines: readonly Line[], scale: number) {
  const show = (minor: bigint) => formatAmount(minor.toString(), scale);
  const all = lines.flatMap((line) => amountsOf(line, scale) ?? []);
  const net = all.reduce((sum, line) => sum + line.net, 0n);
  const tax = all.reduce((sum, line) => sum + line.tax, 0n);
  return {
    ofLine: (line: Line) => {
      const amounts = amountsOf(line, scale);
      return amounts === null ? "" : show(amounts.net);
    },
    totals: [
      ["Before tax", show(net)],
      ["Tax", show(tax)],
      ["Total", show(net + tax)],
    ] as const,
  };
}

/** Lines that start with `count` empty ones. A new line repeats the tax rate of the last. */
export function useLines(empty: Line, count = 1) {
  const fresh = (): Line => ({ ...empty, key: newId() });
  const [lines, setLines] = useState<readonly Line[]>(() => Array.from({ length: count }, fresh));
  const taxRateBps = lines.at(-1)?.["taxRateBps"];
  return { lines, onChange: setLines, newLine: (): Line => ({ ...fresh(), ...(taxRateBps === undefined ? {} : { taxRateBps }) }) };
}

/** The part every priced line sends. */
export function readPricedLine(typed: Typed, line: Line, index: number) {
  const at = (field: string) => [`lines.${index}.${field}`, line[field] ?? ""] as const;
  return { quantity: typed.quantity(...at("quantity")), unitPriceMinor: typed.amount(...at("unitPriceMinor")), taxRateBps: typed.percent(...at("taxRateBps")) };
}
