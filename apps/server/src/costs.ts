import type { InventoryState } from "@ozeno/inventory";
import type { PurchaseOrder } from "@ozeno/purchase";

/** Costs are for callers with `accounting:read` only (specs/identity.spec.md §3). */
export function withoutPurchaseCost(order: PurchaseOrder) {
  return { ...order, lines: order.lines.map(({ unitPrice: _unitPrice, ...line }) => line) };
}

export function withoutInventoryCosts(state: InventoryState) {
  const { valuationLayers: _layers, products, ...rest } = state;
  return { ...rest, products: products.map(({ standardCost: _cost, ...product }) => product) };
}
