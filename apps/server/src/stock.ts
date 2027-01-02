import { z } from "zod";
import { defineCommand } from "@ozeno/kernel/db";
import { deliverLineCommand } from "@ozeno/crm/pg";
import { postStockMove, stockMoves } from "@ozeno/inventory/pg";
import { defaultLocation, entryOf } from "./commands.js";
import { dateOf, idOf, newId, quantity, text } from "./inputs.js";
import { refuseRepeat } from "./postings.js";

/**
 * Stock going out (specs/setup.spec.md §4). Warehouse staff run these, and may read neither sales nor
 * costs, so the answers hold no price and show the entry only to those who can read accounting.
 */

/** Delivers a sales order line, in full or in part, and posts the cost of what was sold. */
export const deliverSalesLine = defineCommand({
  name: "crm.order.deliver_line",
  permissions: ["inventory:write"],
  input: z
    .object({
      id: newId,
      orderId: idOf("the confirmed sales order", "inventory.delivery.list"),
      lineNo: z.number().int().min(1).max(200).describe("The line's place in the order, counted from 1, from inventory.delivery.list."),
      quantity,
      deliveryDate: dateOf("The day the goods left"),
      sourceLocationId: idOf("the place the goods leave from", "inventory.stock.list", "Left out, they leave from the warehouse's stock room.").optional(),
    })
    .strict(),
  async run(db, ctx, input) {
    const { order, move, entryId } = await deliverLineCommand(db, ctx, {
      orderId: input.orderId,
      lineNo: input.lineNo,
      quantity: input.quantity,
      deliveryDate: input.deliveryDate,
      moveId: await refuseRepeat(db, ctx, stockMoves, input.id),
      sourceLocationId: input.sourceLocationId ?? (await defaultLocation(db, ctx, "internal")),
      customerLocationId: await defaultLocation(db, ctx, "customer"),
    });
    const line = order.lines[input.lineNo - 1]!;
    return {
      line: { orderId: order.id, orderNumber: order.number, lineNo: input.lineNo, ordered: line.quantity, delivered: line.deliveredQty },
      move,
      ...(await entryOf(db, ctx, entryId)),
    };
  },
});

/** Takes stock that was lost, broken or used up off the books, at its cost. */
export const writeOffStock = defineCommand({
  name: "inventory.stock.write_off",
  permissions: ["inventory:write"],
  input: z
    .object({
      id: newId,
      productId: idOf("the product", "inventory.product.list"),
      quantity,
      writeOffDate: dateOf("The day the stock was lost"),
      reason: text(200).describe("What happened to it, such as broken in transport."),
      sourceLocationId: idOf("the place the goods leave from", "inventory.stock.list", "Left out, they leave from the warehouse's stock room.").optional(),
    })
    .strict(),
  async run(db, ctx, input) {
    const { move, entry } = await postStockMove(db, ctx, {
      id: await refuseRepeat(db, ctx, stockMoves, input.id),
      productId: input.productId,
      sourceLocationId: input.sourceLocationId ?? (await defaultLocation(db, ctx, "internal")),
      destLocationId: await defaultLocation(db, ctx, "inventory_loss"),
      quantity: input.quantity,
      moveDate: input.writeOffDate,
      reference: input.reason,
      memo: `Stock written off: ${input.reason}`,
    });
    return { move, ...(await entryOf(db, ctx, entry?.id)) };
  },
});
