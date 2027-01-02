import { productId } from "./base.js";
import { daysBefore } from "./dates.js";
import { demoId } from "./ids.js";
import { STOCK_LEVELS, WRITE_OFF } from "./plan.js";
import type { Step } from "./runner.js";

/**
 * The Stock chapter (specs/demo-company.spec.md §4): the levels that say when a product runs low, and
 * a write-off. All of it is the warehouse's work, so Agus does it.
 */
export function stockSteps(today: string): readonly Step[] {
  const on = (day: number): string => daysBefore(today, day);
  return [
    ...STOCK_LEVELS.map(
      ({ sku, min, target, multiple }): Step => ({
        date: on(110),
        as: "agus",
        action: "inventory.reorder_rule.set",
        input: { productId: productId(sku), minQty: min, targetQty: target, ...(multiple === undefined ? {} : { multipleQty: multiple }) },
      }),
    ),
    // The writing desk got a level by mistake: it is made to order. The level is taken off again.
    { date: on(110), as: "agus", action: "inventory.reorder_rule.set", input: { productId: productId("DSK-WRK"), minQty: "2", targetQty: "6" } },
    { date: on(80), as: "agus", action: "inventory.reorder_rule.remove", input: { productId: productId("DSK-WRK") } },
    { date: on(105), as: "agus", action: "inventory.product.update", input: { productId: productId("CHR-JPR"), barcode: "8990001000017" } },
    {
      date: on(WRITE_OFF.day),
      as: "agus",
      action: "inventory.stock.write_off",
      input: { id: demoId("write-off/1"), productId: productId(WRITE_OFF.sku), quantity: WRITE_OFF.quantity, writeOffDate: on(WRITE_OFF.day), reason: WRITE_OFF.reason },
    },
  ];
}
