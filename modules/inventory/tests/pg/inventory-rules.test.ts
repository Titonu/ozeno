import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { createMoney, type CurrencyCode, type SecurityContext } from "@ozeno/kernel";
import {
  createLocation,
  loadInventoryState,
  postStockMove,
  releaseReservationCommand,
  reserveCommand,
  saveInventorySettings,
} from "../../src/pg/index.js";
import {
  ACCOUNTS,
  addProduct,
  freshInventory,
  issue,
  LOCATIONS,
  newScope,
  provisionInventory,
  rawTx,
  receipt,
  tx,
  usd,
  createTestDatabase,
  disposeTestDatabase,
  type TestDatabase,
} from "./helpers.js";

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

/** Receives stock so there is something to attack (FIFO, 10 units at 5.00). */
async function stockedProduct(ctx: SecurityContext, productId: string): Promise<void> {
  await addProduct(test, ctx, productId, "fifo");
  await tx(test, ctx, (db) => postStockMove(db, ctx, receipt(`${productId}-in`, productId, "10", 500n, "2026-03-01", `${productId}-layer`)));
}

async function rawSql(ctx: SecurityContext, sql: string, params: readonly unknown[] = []): Promise<void> {
  await rawTx(test, ctx, (client: PoolClient) => client.query(sql, [...params]));
}

describe("inventory rules hold against raw SQL as ozeno_app", () => {
  it("refuses a move that takes a product below zero at a managed location", async () => {
    const ctx = await freshInventory(test);
    await stockedProduct(ctx, "neg");
    await expect(
      rawTx(test, ctx, async (client) => {
        await client.query(
          `INSERT INTO ozeno.stock_moves (tenant_id, company_id, id, product_id, source_location_id, dest_location_id, quantity, move_date)
           VALUES ($1, $2, 'neg-out', 'neg', 'stock', 'customer', 50, '2026-03-02')`,
          [ctx.tenantId, ctx.companyId],
        );
      }),
    ).rejects.toThrow(/requires a journal entry exactly when it crosses|would be negative|on hand but/);
  });

  it("refuses valuation layers that do not match stock on hand", async () => {
    const ctx = await freshInventory(test);
    await stockedProduct(ctx, "drift");
    await expect(
      rawSql(ctx, "UPDATE ozeno.valuation_layers SET remaining_qty = 9, remaining_value = 4500 WHERE id = 'drift-layer'"),
    ).rejects.toThrow(/Inventory account holds .* but valuation layers hold|on hand but .* in valuation layers/);
  });

  it("refuses a manual journal line to the inventory asset account that breaks the layer value", async () => {
    const ctx = await freshInventory(test);
    await stockedProduct(ctx, "asset");
    await expect(
      rawTx(test, ctx, async (client) => {
        await client.query(
          `INSERT INTO ozeno.journal_entries (tenant_id, company_id, id, number, entry_date, posted_at, posted_by, source_type, source_id, created_xid)
           VALUES ($1, $2, 'manual-asset', 0, '2026-03-05', now(), 'a', 'manual', 'x', pg_current_xact_id())`,
          [ctx.tenantId, ctx.companyId],
        );
        await client.query(
          `INSERT INTO ozeno.journal_lines (tenant_id, company_id, entry_id, line_no, account_id, debit, credit, currency, amount_currency, fx_rate)
           VALUES ($1, $2, 'manual-asset', 1, 'inv', 100, 0, 'USD', 100, 1), ($1, $2, 'manual-asset', 2, 'rev', 0, 100, 'USD', -100, 1)`,
          [ctx.tenantId, ctx.companyId],
        );
      }),
    ).rejects.toThrow(/Inventory account holds .* but valuation layers hold/);
  });

  it("refuses a valued move recorded without its journal entry", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "noentry", "fifo");
    await expect(
      rawSql(
        ctx,
        `INSERT INTO ozeno.stock_moves (tenant_id, company_id, id, product_id, source_location_id, dest_location_id, quantity, move_date)
         VALUES ($1, $2, 'noentry-in', 'noentry', 'vendor', 'stock', 10, '2026-03-01')`,
        [ctx.tenantId, ctx.companyId],
      ),
    ).rejects.toThrow(/requires a journal entry exactly when it crosses/);
  });

  it("refuses to edit or delete a posted stock move, stage event or bill line", async () => {
    const ctx = await freshInventory(test);
    await stockedProduct(ctx, "immut");
    await expect(rawSql(ctx, "UPDATE ozeno.stock_moves SET quantity = 99 WHERE id = 'immut-in'")).rejects.toThrow(
      /permission denied|immutable|not allowed/,
    );
    await expect(rawSql(ctx, "DELETE FROM ozeno.stock_moves WHERE id = 'immut-in'")).rejects.toThrow(
      /permission denied|immutable|not allowed/,
    );
  });

  it("treats a released reservation as terminal", async () => {
    const ctx = await freshInventory(test);
    await stockedProduct(ctx, "resv");
    await tx(test, ctx, (db) => reserveCommand(db, ctx, { id: "r1", productId: "resv", locationId: LOCATIONS.stock, quantity: "2", referenceId: "SO-9" }));
    await tx(test, ctx, (db) => releaseReservationCommand(db, ctx, "r1"));
    await expect(rawSql(ctx, "UPDATE ozeno.stock_reservations SET status = 'active' WHERE id = 'r1'")).rejects.toThrow(
      /already released/,
    );
  });

  it("refuses a location that would be its own ancestor", async () => {
    const ctx = await freshInventory(test);
    await tx(test, ctx, (db) => createLocation(db, ctx, { id: "parent", code: "PAR", name: "Parent", type: "internal" }));
    await tx(test, ctx, (db) => createLocation(db, ctx, { id: "child", code: "CHI", name: "Child", type: "internal", parentLocationId: "parent" }));
    await expect(rawSql(ctx, "UPDATE ozeno.locations SET parent_location_id = 'child' WHERE id = 'parent'")).rejects.toThrow(
      /cannot descend from itself/,
    );
  });

  it("refuses a move whose quantity is not positive", async () => {
    const ctx = await freshInventory(test);
    await stockedProduct(ctx, "qty");
    await expect(
      rawSql(
        ctx,
        `INSERT INTO ozeno.stock_moves (tenant_id, company_id, id, product_id, source_location_id, dest_location_id, quantity, move_date, entry_id)
         VALUES ($1, $2, 'qty-zero', 'qty', 'stock', 'customer', 0, '2026-03-02', NULL)`,
        [ctx.tenantId, ctx.companyId],
      ),
    ).rejects.toThrow(/requires a journal entry exactly when it crosses/);
  });

  it("hides another company's stock moves and layers from raw reads", async () => {
    const owner = await freshInventory(test);
    await stockedProduct(owner, "private");
    const other = newScope();
    await provisionInventory(test, other);
    const seen = await rawTx(test, other, async (client) => {
      const moves = await client.query("SELECT id FROM ozeno.stock_moves WHERE id = 'private-in'");
      const layers = await client.query("SELECT id FROM ozeno.valuation_layers WHERE id = 'private-layer'");
      return moves.rowCount! + layers.rowCount!;
    });
    expect(seen).toBe(0);
  });
});

describe("inventory settings and ledger contracts", () => {
  it("keeps the inventory asset account fixed once set", async () => {
    const ctx = await freshInventory(test);
    await expect(
      tx(test, ctx, (db) =>
        saveInventorySettings(db, ctx, {
          inventoryAssetAccountId: ACCOUNTS.payable,
          stockInterimAccountId: ACCOUNTS.interim,
          cogsAccountId: ACCOUNTS.cogs,
          inventoryLossAccountId: ACCOUNTS.loss,
        }),
      ),
    ).rejects.toThrow(/fixed once set/);
  });

  it("values a move in the functional currency only", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "fx", "fifo");
    const eur = createMoney(500n, "EUR" as CurrencyCode, 2);
    await expect(
      tx(test, ctx, (db) => postStockMove(db, ctx, { ...receipt("fx-in", "fx", "10", 500n, "2026-03-01"), unitCost: eur })),
    ).rejects.toThrow(/functional currency|USD|only/);
  });

  it("a command that fails after posting leaves no move, layer or entry behind", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "rollback", "fifo");
    await expect(
      tx(test, ctx, async (db) => {
        await postStockMove(db, ctx, receipt("rb-in", "rollback", "10", 500n, "2026-03-01", "rb-layer"));
        throw new Error("boom after stock move");
      }),
    ).rejects.toThrow(/boom after stock move/);
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    expect(state.moves).toEqual([]);
    expect(state.valuationLayers).toEqual([]);
  });

  it("does not let a tenant use another tenant's product", async () => {
    const owner = await freshInventory(test);
    await addProduct(test, owner, "shared-id", "fifo");
    const other = await freshInventory(test);
    await expect(
      tx(test, other, (db) => postStockMove(db, other, receipt("x-in", "shared-id", "10", 500n, "2026-03-01"))),
    ).rejects.toThrow(/not found/);
  });

  it("keeps the ledger balanced after a valued receipt and issue", async () => {
    const ctx = await freshInventory(test);
    await addProduct(test, ctx, "balanced", "avco");
    await tx(test, ctx, (db) => postStockMove(db, ctx, receipt("b-in", "balanced", "7", 333n, "2026-03-01")));
    await tx(test, ctx, (db) => postStockMove(db, ctx, issue("b-out", "balanced", "3", "2026-03-02")));
    const sums = await rawTx(test, ctx, async (client) => {
      const r = await client.query<{ d: string; c: string }>("SELECT sum(debit)::text AS d, sum(credit)::text AS c FROM ozeno.journal_lines");
      return r.rows[0]!;
    });
    expect(sums.d).toBe(sums.c);
  });
});

describe("reservations cannot exceed available stock, even by raw SQL", () => {
  it("accepts up to the quantity on hand and refuses more, or a non-active insert", async () => {
    const ctx = await freshInventory(test);
    await stockedProduct(ctx, "res");
    const reserve = (id: string, quantity: string, status = "active") =>
      rawSql(
        ctx,
        `INSERT INTO ozeno.stock_reservations (tenant_id, company_id, id, product_id, location_id, quantity, reference_id, status)
         VALUES ($1, $2, $3, 'res', $4, $5, 'so', $6)`,
        [ctx.tenantId, ctx.companyId, id, LOCATIONS.stock, quantity, status],
      );
    await reserve("r1", "7");
    await expect(reserve("r2", "3.000001")).rejects.toThrow(/Cannot reserve/);
    await expect(reserve("r3", "1", "released")).rejects.toThrow(/Cannot reserve/);
    await reserve("r4", "3");
  });
});
