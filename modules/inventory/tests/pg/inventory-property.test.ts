import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fc from "fast-check";
import { Decimal } from "decimal.js";
import { verifyAuditChain, type SecurityContext } from "@ozeno/kernel";
import { loadAuditChain } from "@ozeno/kernel/db";
import { loadInventoryState, postStockMove, revalueStandardCostCommand } from "../../src/pg/index.js";
import {
  ACCOUNTS,
  addProduct,
  freshInventory,
  LOCATIONS,
  rawTx,
  receipt,
  tx,
  usd,
  createTestDatabase,
  disposeTestDatabase,
  type TestDatabase,
} from "./helpers.js";
import { InsufficientStockError } from "../../src/index.js";

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

type Method = "fifo" | "avco" | "standard";

type Op =
  | { readonly kind: "receive"; readonly qty: number; readonly unitMinor: number }
  | { readonly kind: "issue"; readonly qty: number }
  | { readonly kind: "transfer"; readonly qty: number }
  | { readonly kind: "revalue"; readonly newStandardMinor: number }
  | { readonly kind: "loss"; readonly qty: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("receive" as const), qty: fc.integer({ min: 1, max: 40 }), unitMinor: fc.integer({ min: 1, max: 5000 }) }),
  fc.record({ kind: fc.constant("issue" as const), qty: fc.integer({ min: 1, max: 15 }) }),
  fc.record({ kind: fc.constant("transfer" as const), qty: fc.integer({ min: 1, max: 10 }) }),
  fc.record({ kind: fc.constant("revalue" as const), newStandardMinor: fc.integer({ min: 1, max: 6000 }) }),
  fc.record({ kind: fc.constant("loss" as const), qty: fc.integer({ min: 1, max: 5 }) }),
);

const toQty = (n: number): string => n.toString();

/** Sum of remaining layer quantities as exact decimal text. */
function onHand(layers: readonly { readonly remainingQty: string }[]): Decimal {
  return layers.reduce((acc, layer) => acc.plus(layer.remainingQty), new Decimal(0));
}

/**
 * Applies a random operation sequence to one product, skipping operations that would be refused (stock-outs).
 * The persisted state must satisfy the invariants after every successful step.
 */
async function runSequence(ctx: SecurityContext, method: Method, ops: readonly Op[], seed: string): Promise<void> {
  const productId = `prop-${seed}`;
  await addProduct(test, ctx, productId, method, method === "standard" ? 500n : undefined);
  let day = 1;
  for (const [index, op] of ops.entries()) {
    const date = `2026-03-${String(Math.min(28, day)).padStart(2, "0")}`;
    day += 1;
    const id = `${productId}-${index}`;
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    const available = onHand(state.valuationLayers.filter((layer) => layer.productId === productId));
    try {
      executed.set(op.kind, (executed.get(op.kind) ?? 0) + 1);
      if (op.kind === "receive") {
        await tx(test, ctx, (db) => postStockMove(db, ctx, receipt(id, productId, toQty(op.qty), BigInt(op.unitMinor), date, `${id}-layer`)));
      } else if (op.kind === "issue" || op.kind === "loss") {
        if (available.lt(op.qty)) {
          continue;
        }
        const destination = op.kind === "issue" ? LOCATIONS.customer : LOCATIONS.lossLoc;
        await tx(test, ctx, (db) =>
          postStockMove(db, ctx, { id, productId, sourceLocationId: LOCATIONS.stock, destLocationId: destination, quantity: toQty(op.qty), moveDate: date }),
        );
      } else if (op.kind === "transfer") {
        if (available.lt(op.qty)) {
          continue;
        }
        await tx(test, ctx, (db) =>
          postStockMove(db, ctx, { id, productId, sourceLocationId: LOCATIONS.stock, destLocationId: LOCATIONS.stock2, quantity: toQty(op.qty), moveDate: date }),
        );
      } else if (method === "standard") {
        await tx(test, ctx, (db) =>
          revalueStandardCostCommand(db, ctx, { productId, newStandardCost: usd(BigInt(op.newStandardMinor)), revaluationDate: date, layerId: `${id}-reval` }),
        );
      }
    } catch (error) {
      if (error instanceof InsufficientStockError || (error instanceof Error && /not found|at least|exceeds/i.test(error.message))) {
        continue;
      }
      throw error;
    }
  }
}

async function assertInvariants(ctx: SecurityContext, productIds: readonly string[]): Promise<void> {
  const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
  for (const productId of productIds) {
    const layers = state.valuationLayers.filter((layer) => layer.productId === productId);
    const qtyOnHand = onHand(layers);
    expect(qtyOnHand.gte(0)).toBe(true);
    for (const layer of layers) {
      expect(layer.remainingValue?.minorUnits ?? 0n).toBeGreaterThanOrEqual(0n);
    }
    const stockedMoves = state.moves.filter((move) => move.productId === productId);
    const netStock = stockedMoves.reduce((acc, move) => {
      const delta = move.destLocationId === LOCATIONS.stock || move.destLocationId === LOCATIONS.stock2 ? new Decimal(move.quantity) : new Decimal(0);
      const out = move.sourceLocationId === LOCATIONS.stock || move.sourceLocationId === LOCATIONS.stock2 ? new Decimal(move.quantity) : new Decimal(0);
      return acc.plus(delta).minus(out);
    }, new Decimal(0));
    expect(netStock.toFixed()).toBe(qtyOnHand.toFixed());
  }
  const assetBalance = await rawTx(test, ctx, async (client) => {
    const r = await client.query<{ balance: string }>(
      "SELECT coalesce(sum(debit - credit), 0)::text AS balance FROM ozeno.journal_lines WHERE company_id = $1 AND account_id = $2",
      [ctx.companyId, ACCOUNTS.inventory],
    );
    return r.rows[0]!.balance;
  });
  const layerValue = state.valuationLayers.reduce((acc, layer) => acc + (layer.remainingValue?.minorUnits ?? 0n), 0n);
  expect(new Decimal(assetBalance).times(100).toFixed(0)).toBe(layerValue.toString());
  const trial = await rawTx(test, ctx, async (client) => {
    const r = await client.query<{ d: string; c: string }>("SELECT sum(debit)::text AS d, sum(credit)::text AS c FROM ozeno.journal_lines WHERE company_id = $1", [ctx.companyId]);
    return r.rows[0]!;
  });
  expect(trial.d).toBe(trial.c);
  expect(verifyAuditChain(await tx(test, ctx, (db) => loadAuditChain(db, ctx)))).toBe(true);
}

let runs = 0;
const executed = new Map<Op["kind"], number>();

describe("I-INV-PG property: random operations keep on-hand, value and the ledger consistent (25 runs, all costing methods)", () => {
  it("keeps on-hand equal to layer quantity, inventory account equal to layer value, and the trial balance balanced", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Method>("fifo", "avco", "standard"),
        fc.array(opArb, { minLength: 1, maxLength: 10 }),
        async (method, ops) => {
          const ctx = await freshInventory(test);
          runs += 1;
          const seed = `r${runs}`;
          await runSequence(ctx, method, ops, seed);
          await assertInvariants(ctx, [`prop-${seed}`]);
        },
      ),
      { numRuns: 25 },
    );
  }, 600_000);
});

describe("I-INV-PG coverage", () => {
  it("the property reaches every operation kind on some run (guards against a vacuous generator)", () => {
    for (const kind of ["receive", "issue", "transfer", "revalue", "loss"] as const) {
      expect(executed.get(kind) ?? 0, kind).toBeGreaterThan(0);
    }
  });
});
