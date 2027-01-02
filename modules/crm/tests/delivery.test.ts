import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createMoney, toDecimalString, type CurrencyCode } from "@ozeno/kernel";
import { postStockMoveWithValuation, type InventoryState } from "@ozeno/inventory";
import { cancelSalesOrder, deliverOrderLine, InvalidSalesOrderStateError, OverDeliveryError, SalesOrderError, type SalesOrder } from "../src/index.js";

/** specs/setup.spec.md §4, selling stock: the rules without a database. */

const scope = { tenantId: "t", companyId: "c" };
const USD = "USD" as CurrencyCode;
const accounts = { inventoryAssetAccountId: "asset", stockInterimAccountId: "interim", cogsAccountId: "cogs", inventoryLossAccountId: "loss" };
const periods = [{ id: "fy", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" as const }];

function stocked(quantity: string): InventoryState {
  const place = (id: string, type: "vendor" | "internal" | "customer") => ({ ...scope, id, code: id, name: id, type, isActive: true });
  const empty: InventoryState = {
    products: [{ ...scope, id: "bolt", sku: "BOLT", name: "Bolt", uom: "unit", tracking: "none", costingMethod: "fifo", isActive: true }],
    locations: [place("vendor", "vendor"), place("room", "internal"), place("customer", "customer")],
    moves: [],
    reservations: [],
    valuationLayers: [],
  };
  return postStockMoveWithValuation(
    empty,
    { ...scope, id: "in", productId: "bolt", sourceLocationId: "vendor", destLocationId: "room", quantity: toDecimalString(quantity), moveDate: "2026-07-01" },
    { accounts, periods, entryId: "e-in", layerId: "layer", unitCost: createMoney(500n, USD, 2) },
  ).state;
}

function sale(quantity: string, rest: Partial<SalesOrder> = {}): SalesOrder {
  const line = { quantity, unitPrice: createMoney(900n, USD, 2), discountBps: 0, taxRateBps: 0, revenueAccountId: "sales" };
  return { ...scope, id: "so", number: "4", partyId: "p", currency: USD, scale: 2, orderDate: "2026-07-10", status: "confirmed", lines: [{ ...line, description: "Bolt", productId: "bolt" }, { ...line, description: "Fitting" }], ...rest };
}

const input = (quantity: string, rest: object = {}) => ({
  lineNo: 1,
  quantity: toDecimalString(quantity),
  deliveryDate: "2026-07-11",
  moveId: "out",
  sourceLocationId: "room",
  customerLocationId: "customer",
  valuation: { accounts, periods, entryId: "e-out" },
  ...rest,
});

describe("delivering a sales line", () => {
  it("moves the goods, books their cost and leaves the rest of the order alone", () => {
    const before = sale("3");
    const { order, stock } = deliverOrderLine(before, stocked("5"), input("2"));
    expect(order).toEqual({ ...before, lines: [{ ...before.lines[0], deliveredQty: "2" }, before.lines[1]] });
    expect(stock.move).toMatchObject({ quantity: "2", reference: "SO 4", destLocationId: "customer" });
    expect(stock.entry!.lines.map((line) => [line.accountId, line.debit.minorUnits, line.credit.minorUnits])).toEqual([["cogs", 1000n, 0n], ["asset", 0n, 1000n]]);
    expect(deliverOrderLine({ ...order, status: "invoiced", invoiceId: "i" }, stock.state, input("1", { moveId: "out-2" })).order.lines[0]!.deliveredQty).toBe("3");
  });

  it("refuses what cannot be delivered, in words", () => {
    const attempt = (order: SalesOrder, rest: object = {}, quantity = "1") => () => deliverOrderLine(order, stocked("5"), input(quantity, rest));
    expect(attempt(sale("3", { status: "draft" }))).toThrow(new InvalidSalesOrderStateError("Confirm this order before you deliver it"));
    expect(attempt(sale("3", { status: "cancelled" }))).toThrow(InvalidSalesOrderStateError);
    expect(attempt(sale("3"), { lineNo: 2 })).toThrow(/Line 2 names no product/);
    expect(attempt(sale("3"), { lineNo: 3 })).toThrow(/no line 3/);
    expect(attempt(sale("3"), { deliveryDate: "2026-07-09" })).toThrow(SalesOrderError);
    expect(attempt(sale("3"), { sourceLocationId: "vendor" })).toThrow(SalesOrderError);
    expect(attempt(sale("3"), { customerLocationId: "room" })).toThrow(SalesOrderError);
    expect(attempt(sale("3"), {}, "3.000001")).toThrow(new OverDeliveryError("Only 3 left to deliver on this line"));
    expect(attempt(sale("9"), {}, "6")).toThrow("Only 5 Bolt available at room, so 6 cannot go out");
  });

  it("never delivers more than the order or the stock, however it is split", () => {
    // Every amount is worth a whole cent at 5.00 each, so only the quantities decide.
    const micro = fc.integer({ min: 1, max: 2_000 }).map((n) => n * 2_000);
    const text = (value: number) => `${Math.trunc(value / 1e6)}.${String(value % 1e6).padStart(6, "0")}`;
    fc.assert(
      fc.property(micro, micro, fc.array(micro, { minLength: 1, maxLength: 8 }), (ordered, held, tries) => {
        let order = sale(text(ordered));
        let inventory = stocked(text(held));
        let sent = 0;
        tries.forEach((amount, index) => {
          const attempt = () => deliverOrderLine(order, inventory, input(text(amount), { moveId: `m-${index}` }));
          if (sent + amount > ordered || sent + amount > held) {
            expect(attempt).toThrow(/^Only|already delivered/);
            return;
          }
          const result = attempt();
          ({ order } = result);
          inventory = result.stock.state;
          sent += amount;
        });
        expect(Number(order.lines[0]!.deliveredQty ?? "0")).toBeCloseTo(sent / 1e6, 6);
      }),
    );
  });
});

it("an order with deliveries cannot be cancelled", () => {
  const { order } = deliverOrderLine(sale("3"), stocked("5"), input("1"));
  expect(() => cancelSalesOrder(order)).toThrow(/Goods were delivered/);
  expect(cancelSalesOrder(sale("3")).status).toBe("cancelled");
});
