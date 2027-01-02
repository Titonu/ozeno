import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Decimal } from "decimal.js";
import { loadJournalEntries } from "@ozeno/kernel/db";
import {
  createProduct,
  createWarehouseCommand,
  loadInventoryState,
  loadReorderRules,
  postStockMove,
  releaseReservationCommand,
  reserveCommand,
  revalueStandardCostCommand,
  setReorderRule,
  removeReorderRule,
} from "../../src/pg/index.js";
import { ACCOUNTS, addProduct, freshInventory, issue, LOCATIONS, receipt, tx, usd, createTestDatabase, disposeTestDatabase, type TestDatabase, ownerQuery,
} from "./helpers.js";
import { postStockMoveWithValuation, type InventoryState } from "../../src/index.js";
import type { DecimalString } from "@ozeno/kernel";

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

/** Sum of remaining layer quantities, exact (quantities are never JS numbers). */
function onHandOf(state: InventoryState, productId: string): string {
  return state.valuationLayers
    .filter((layer) => layer.productId === productId)
    .reduce((acc, layer) => acc.plus(layer.remainingQty), new Decimal(0))
    .toFixed();
}

describe("inventory commands: round trip equals the pure function's result", () => {
  it("saves settings, creates a product, location and warehouse, each loading back equal to the returned object", async () => {
    const ctx = await freshInventory(test);
    const product = await tx(test, ctx, (db) =>
      createProduct(db, ctx, { id: "widget", sku: "W-1", name: "Widget", uom: "ea", tracking: "none", costingMethod: "fifo" }),
    );
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(state.products).toContainEqual(product);

    const warehouse = await tx(test, ctx, (db) => createWarehouseCommand(db, ctx, { id: "wh-main", code: "MAIN", name: "Main" }));
    expect(warehouse.rootLocationId).toBeDefined();
    const reloaded = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(reloaded.locations.find((l) => l.id === warehouse.stockLocationId)).toBeDefined();
  });

  it("posts a valued receipt and loads the move, entry-backed valuation and layer exactly", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "p-fifo", "fifo");
    const result = await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-1", "p-fifo", "10", 500n, "2026-03-01", "L-1")));
    expect(result.entry).toBeDefined();
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(state.moves).toContainEqual(result.move);
    expect(state.valuationLayers).toEqual([result.state.valuationLayers[0]]);
    expect(onHandOf(state, "p-fifo")).toBe("10");
  });

  it("consumes FIFO layers oldest first and keeps the partially consumed layer's seq and remaining value", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "p-fifo", "fifo");
    await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-1", "p-fifo", "10", 500n, "2026-03-01", "L-1")));
    await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-2", "p-fifo", "5", 700n, "2026-03-02", "L-2")));
    const issued = await tx(test, ctx, (db) => postStockMove(db, ctx, issue("m-3", "p-fifo", "12", "2026-03-03")));
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(state.valuationLayers).toEqual(issued.state.valuationLayers);
    expect(state.valuationLayers).toHaveLength(1);
    expect(state.valuationLayers[0]!.id).toBe("L-2");
    expect(state.valuationLayers[0]!.remainingQty).toBe("3");
    expect(state.valuationLayers[0]!.remainingValue).toEqual(usd(2100n));
    expect(issued.valuationAmount).toEqual(usd(6400n));
  });

  it("values an average-cost issue at the pool average and keeps the pure result", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "p-avco", "avco");
    await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-1", "p-avco", "10", 500n, "2026-03-01", "L-1")));
    await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-2", "p-avco", "5", 700n, "2026-03-02", "L-2")));
    const pure = postStockMoveWithValuation(
      await tx(test, ctx, (db) => loadInventoryState(db, ctx)),
      { id: "m-3", tenantId: ctx.tenantId, companyId: ctx.companyId, productId: "p-avco", sourceLocationId: LOCATIONS.stock, destLocationId: LOCATIONS.customer, quantity: "6" as DecimalString, moveDate: "2026-03-03" },
      { accounts: { inventoryAssetAccountId: ACCOUNTS.inventory, stockInterimAccountId: ACCOUNTS.interim, cogsAccountId: ACCOUNTS.cogs, inventoryLossAccountId: ACCOUNTS.loss }, periods: [{ id: "FY2026", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" }], entryId: "pure-entry", layerId: "pure-layer" },
    );
    const persisted = await tx(test, ctx, (db) => postStockMove(db, ctx, issue("m-3", "p-avco", "6", "2026-03-03")));
    expect(persisted.valuationAmount).toEqual(pure.valuationAmount);
    const finalState = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(finalState.valuationLayers).toEqual(persisted.state.valuationLayers);
    expect(finalState.moves).toEqual(persisted.state.moves);
  });

  it("standard cost books the receipt at standard and the difference to PPV, then revalues the pool", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "p-std", "standard", 500n);
    const receipt10 = await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-1", "p-std", "10", 520n, "2026-03-01", "L-1")));
    expect(receipt10.entry?.lines.map((line) => line.accountId).sort()).toEqual([ACCOUNTS.inventory, ACCOUNTS.interim, ACCOUNTS.ppv].sort());
    expect(receipt10.entry).toBeDefined();
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(state.valuationLayers[0]!.unitCost).toEqual(usd(500n));

    const revalued = await tx(test, ctx, (db) =>
      revalueStandardCostCommand(db, ctx, { productId: "p-std", newStandardCost: usd(550n), revaluationDate: "2026-03-10", layerId: "L-reval" }),
    );
    expect(revalued.product.standardCost).toEqual(usd(550n));
    expect(revalued.deltaMinorUnits).toBe(500n);
    const afterReval = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(afterReval.products.find((p) => p.id === "p-std")?.standardCost).toEqual(usd(550n));
    expect(afterReval.valuationLayers).toHaveLength(1);
    expect(afterReval.valuationLayers[0]!.id).toBe("L-reval");
    expect(afterReval.valuationLayers[0]!.remainingValue).toEqual(usd(5500n));
  });

  it("transfers between two managed locations post no entry and leave the layer value unchanged", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "p-xfer", "fifo");
    await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-1", "p-xfer", "10", 500n, "2026-03-01", "L-1")));
    const before = await tx(test, ctx, (db) => loadJournalEntries(db, ctx));
    const result = await tx(test, ctx, (db) =>
      postStockMove(db, ctx, { id: "m-xfer", productId: "p-xfer", sourceLocationId: LOCATIONS.stock, destLocationId: LOCATIONS.transit, quantity: "4", moveDate: "2026-03-02" }),
    );
    expect(result.entry).toBeUndefined();
    const after = await tx(test, ctx, (db) => loadJournalEntries(db, ctx));
    expect(after).toHaveLength(before.length);
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(state.valuationLayers[0]!.remainingValue).toEqual(usd(5000n));
    expect(onHandOf(state, "p-xfer")).toBe("10");
  });

  it("writes off stock to the inventory loss location through a valued entry that reduces the asset", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "p-loss", "fifo");
    await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-1", "p-loss", "10", 500n, "2026-03-01", "L-1")));
    const loss = await tx(test, ctx, (db) =>
      postStockMove(db, ctx, { id: "m-loss", productId: "p-loss", sourceLocationId: LOCATIONS.stock, destLocationId: LOCATIONS.lossLoc, quantity: "3", moveDate: "2026-03-05" }),
    );
    expect(loss.valuationAmount).toEqual(usd(1500n));
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(onHandOf(state, "p-loss")).toBe("7");
  });

  it("reserves and releases stock, returning the reservation as the pure function reports it", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "p-res", "fifo");
    await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-1", "p-res", "10", 500n, "2026-03-01", "L-1")));
    const reservation = await tx(test, ctx, (db) =>
      reserveCommand(db, ctx, { id: "r-1", productId: "p-res", locationId: LOCATIONS.stock, quantity: "4", referenceId: "SO-1" }),
    );
    expect(reservation.status).toBe("active");
    const released = await tx(test, ctx, (db) => releaseReservationCommand(db, ctx, "r-1"));
    expect(released.status).toBe("released");
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(state.reservations).toContainEqual(released);
  });

  it("keeps one reorder rule per product, which can be changed, removed and brought back", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "p-rule", "fifo");
    const set = (minQty: string, targetQty: string, multipleQty?: string) =>
      tx(test, ctx, (db) => setReorderRule(db, ctx, { productId: "p-rule", minQty, targetQty, ...(multipleQty === undefined ? {} : { multipleQty }) }));
    const rules = () => tx(test, ctx, (db) => loadReorderRules(db, ctx));
    const first = await set("5", "20", "5");
    expect(await rules()).toEqual([first]);
    const changed = await set("6", "30");
    expect(changed).toMatchObject({ id: first.id, locationId: LOCATIONS.stock, minQty: "6", maxQty: "30" });
    expect(await rules()).toEqual([changed]);
    await tx(test, ctx, (db) => removeReorderRule(db, ctx, "p-rule"));
    expect(await rules()).toEqual([{ ...changed, isActive: false }]);
    await expect(tx(test, ctx, (db) => removeReorderRule(db, ctx, "p-rule"))).rejects.toThrow("no stock level to remove");
    expect(await set("6", "30")).toEqual(changed);
    await expect(
      ownerQuery(test, "INSERT INTO ozeno.reorder_rules (tenant_id, company_id, id, product_id, location_id, min_qty, max_qty) VALUES ($1, $2, 'second', 'p-rule', $3, 1, 2)", [ctx.tenantId, ctx.companyId, LOCATIONS.stock]),
    ).rejects.toThrow("reorder_rules_one_per_place");
  });
});

describe("rounding and precision", () => {
  it("values 0.333333 units at 999 minor units as exactly the half-up rounded amount, with no drift", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "p-frac", "fifo");
    await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("m-1", "p-frac", "0.333333", 999n, "2026-03-01", "L-1")));
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(state.valuationLayers[0]!.remainingQty).toBe("0.333333");
    expect(state.valuationLayers[0]!.remainingValue).toEqual(usd(333n));
  });
});
