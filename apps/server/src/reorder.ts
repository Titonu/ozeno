import { z } from "zod";
import { defineCommand, FieldConflictError } from "@ozeno/kernel/db";
import { loadProduct, removeReorderRule, setReorderRule } from "@ozeno/inventory/pg";
import { idOf, level, levelWords, quantity } from "./inputs.js";

/** Stock levels that say when a product runs low (specs/reorder-rules.spec.md §3). Neither holds a cost. */

const productId = idOf("the product", "inventory.product.list");
/** Both hold at most six decimals, so they compare exactly as millionths. */
const millionths = (text: string): bigint => {
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole! + fraction.padEnd(6, "0"));
};

export const setStockLevel = defineCommand({
  name: "inventory.reorder_rule.set",
  permissions: ["inventory:write"],
  input: z
    .object({
      productId,
      minQty: level.describe(levelWords("Below this the product is low")),
      targetQty: level.describe(levelWords("What to fill up to, not below minQty")),
      multipleQty: quantity.describe("The quantity to order is rounded up to this, such as a box of 12. Left out, it is not rounded.").optional(),
    })
    .strict()
    // Zod runs this also when a field is not a number, which has its own message.
    .refine(({ minQty, targetQty }) => !level.safeParse(minQty).success || !level.safeParse(targetQty).success || millionths(targetQty) >= millionths(minQty), {
      path: ["targetQty"],
      message: "The target cannot be below the minimum",
    })
    .describe("It replaces the product's whole rule, so give the multiple again to keep it."),
  async run(db, ctx, input) {
    const product = await loadProduct(db, ctx, input.productId);
    if (!product.isActive) {
      throw new FieldConflictError("productId", `${product.sku} ${product.name} is not active`);
    }
    return { rule: await setReorderRule(db, ctx, input) };
  },
});

export const removeStockLevel = defineCommand({
  name: "inventory.reorder_rule.remove",
  permissions: ["inventory:write"],
  input: z.object({ productId }).strict(),
  run: async (db, ctx, input) => ({ rule: await removeReorderRule(db, ctx, input.productId) }),
});
