import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrencyCode, DecimalString, SecurityContext } from "@ozeno/kernel";
import { type OzenoDb } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { postInvoiceCommand, voidInvoiceCommand } from "@ozeno/accounting/pg";
import { cancelSalesOrderCommand, confirmSalesOrderCommand, createSalesOrder, deliverLineCommand, invoiceSalesOrder, listSalesOrders, sendSalesOrderCommand } from "@ozeno/crm/pg";
import { evaluateReorderRules } from "@ozeno/inventory";
import { createLocation, createProduct, loadInventoryState, loadReorderRules, postStockMove, reserveCommand, saveInventorySettings, setReorderRule, updateProduct } from "@ozeno/inventory/pg";
import { cancelPurchaseOrderCommand, confirmPurchaseOrderCommand, createPurchaseOrder, listPurchaseOrders, receiveLineCommand } from "@ozeno/purchase/pg";
import { computeTotals } from "../../src/index.js";
import { readBriefTotals, readStockLevels } from "../../src/pg/index.js";
import { dayOf, freshCompany, loadSource, reader, TODAY, usd } from "./fixtures.js";

/** specs/reorder-rules.spec.md I-REORD-01, 05: what PostgreSQL adds up equals the calculation over the records. */

let test: TestDatabase;
beforeAll(async () => {
  test = await createTestDatabase();
});
afterAll(async () => {
  await disposeTestDatabase(test);
});

const PRODUCTS = ["bolt", "nut", "gear"] as const;
const qty = (value: number) => String(value) as DecimalString;

interface Sale {
  readonly product: (typeof PRODUCTS)[number];
  readonly quantity: number;
  readonly delivered: number;
  readonly end: "draft" | "sent" | "confirmed" | "invoiced" | "voided" | "cancelled";
}
interface Purchase {
  readonly product: (typeof PRODUCTS)[number];
  readonly quantity: number;
  readonly received: number;
  readonly end: "rfq" | "confirmed" | "cancelled";
  readonly ordered: number;
  readonly expected?: number;
}

const saleArb: fc.Arbitrary<Sale> = fc.record({
  product: fc.constantFrom(...PRODUCTS),
  quantity: fc.integer({ min: 1, max: 20 }),
  delivered: fc.integer({ min: 0, max: 20 }),
  end: fc.constantFrom("draft" as const, "sent" as const, "confirmed" as const, "invoiced" as const, "voided" as const, "cancelled" as const),
});
const purchaseArb: fc.Arbitrary<Purchase> = fc.record(
  {
    product: fc.constantFrom(...PRODUCTS),
    quantity: fc.integer({ min: 1, max: 20 }),
    received: fc.integer({ min: 0, max: 20 }),
    end: fc.constantFrom("rfq" as const, "confirmed" as const, "cancelled" as const),
    ordered: fc.integer({ min: -60, max: 0 }),
    expected: fc.integer({ min: -5, max: 5 }),
  },
  { requiredKeys: ["product", "quantity", "received", "end", "ordered"] },
);
const recordsArb = fc.record({
  sales: fc.array(saleArb, { maxLength: 5 }),
  purchases: fc.array(purchaseArb, { maxLength: 5 }),
  writeOff: fc.integer({ min: 0, max: 5 }),
  reserved: fc.integer({ min: 0, max: 5 }),
  rules: fc.array(fc.record({ min: fc.integer({ min: 0, max: 60 }), extra: fc.integer({ min: 0, max: 20 }), multiple: fc.option(fc.constantFrom("6", "2.5", "0.000003"), { nil: undefined }) }), { minLength: 3, maxLength: 3 }),
});

async function stocked(): Promise<SecurityContext> {
  const ctx = await freshCompany(test);
  await tx(test, ctx, async (db) => {
    await saveInventorySettings(db, ctx, { inventoryAssetAccountId: "inv", stockInterimAccountId: "interim", cogsAccountId: "cogs", inventoryLossAccountId: "loss" });
    for (const [id, code, type] of [["vendor", "VEN", "vendor"], ["stock", "STK", "internal"], ["customer", "CUS", "customer"], ["gone", "LOSS", "inventory_loss"]] as const) {
      await createLocation(db, ctx, { id, code, name: id, type });
    }
    for (const product of PRODUCTS) {
      await createProduct(db, ctx, { id: product, sku: product.toUpperCase(), name: product, uom: "unit", tracking: "none", costingMethod: "fifo" });
      await postStockMove(db, ctx, { id: `in-${product}`, productId: product, sourceLocationId: "vendor", destLocationId: "stock", quantity: "30", moveDate: dayOf(-70), unitCost: usd(100n), layerId: `layer-${product}` });
    }
  });
  return ctx;
}

async function sell(db: OzenoDb, ctx: SecurityContext, id: string, sale: Sale): Promise<void> {
  await createSalesOrder(db, ctx, {
    id,
    partyId: "p1",
    currency: "USD" as CurrencyCode,
    scale: 2,
    orderDate: dayOf(-60),
    lines: [
      { productId: sale.product, description: "Goods", quantity: qty(sale.quantity), unitPrice: usd(500n), discountBps: 0, taxRateBps: 0, revenueAccountId: "sales" },
      // A service: it names no product, so it is never left to deliver.
      { description: "Fitting", quantity: qty(1), unitPrice: usd(500n), discountBps: 0, taxRateBps: 0, revenueAccountId: "sales" },
    ],
  });
  if (sale.end === "draft") return;
  if (sale.end === "sent") return void (await sendSalesOrderCommand(db, ctx, id));
  if (sale.end === "cancelled") return void (await cancelSalesOrderCommand(db, ctx, id));
  await confirmSalesOrderCommand(db, ctx, { orderId: id, confirmedDate: dayOf(-59) });
  const delivered = Math.min(sale.delivered, sale.quantity, 5);
  if (delivered > 0) {
    await deliverLineCommand(db, ctx, { orderId: id, lineNo: 1, quantity: qty(delivered), deliveryDate: dayOf(-50), moveId: `${id}-out`, sourceLocationId: "stock", customerLocationId: "customer" });
  }
  if (sale.end === "invoiced" || sale.end === "voided") {
    await invoiceSalesOrder(db, ctx, { orderId: id, invoiceId: `${id}-inv`, issueDate: dayOf(-40) });
    if (sale.end === "voided") {
      await postInvoiceCommand(db, ctx, { invoiceId: `${id}-inv`, postingDate: dayOf(-40) });
      await voidInvoiceCommand(db, ctx, { invoiceId: `${id}-inv`, reversalDate: dayOf(-39) });
    }
  }
}

async function buy(db: OzenoDb, ctx: SecurityContext, id: string, purchase: Purchase): Promise<void> {
  await createPurchaseOrder(db, ctx, {
    id,
    vendorPartyId: "p1",
    currency: "USD" as CurrencyCode,
    scale: 2,
    orderDate: dayOf(purchase.ordered),
    ...(purchase.expected === undefined ? {} : { expectedDate: dayOf(Math.max(purchase.expected, purchase.ordered)) }),
    lines: [{ lineId: `${id}-L1`, productId: purchase.product, description: "Goods", orderedQty: qty(purchase.quantity), unitPrice: usd(100n), taxRateBps: 0, accountId: "interim" }],
  });
  if (purchase.end === "rfq") return;
  if (purchase.end === "cancelled") return void (await cancelPurchaseOrderCommand(db, ctx, id));
  await confirmPurchaseOrderCommand(db, ctx, { orderId: id, confirmedDate: dayOf(purchase.ordered) });
  const received = Math.min(purchase.received, purchase.quantity);
  if (received > 0) {
    await receiveLineCommand(db, ctx, { orderId: id, lineId: `${id}-L1`, quantity: qty(received), receiveDate: dayOf(Math.max(purchase.ordered, -10)), vendorLocationId: "vendor", destLocationId: "stock", moveId: `${id}-in` });
  }
}

/** The same figures from the lists in memory. */
async function inMemory(db: OzenoDb, ctx: SecurityContext) {
  const state = await loadInventoryState(db, ctx);
  const voided = new Set((await db.execute<{ id: string }>(`SELECT id FROM ozeno.invoices WHERE status = 'voided'`)).rows.map((row) => row.id));
  const sales = (await listSalesOrders(db, ctx)).flatMap((order) =>
    order.lines.flatMap((line) =>
      line.productId === undefined
        ? []
        : [{ productId: line.productId, quantity: line.quantity as DecimalString, deliveredQty: (line.deliveredQty ?? "0") as DecimalString, orderStatus: order.status, invoiceVoided: order.invoiceId !== undefined && voided.has(order.invoiceId) }],
    ),
  );
  const purchases = (await listPurchaseOrders(db, ctx)).flatMap((order) =>
    order.lines.map((line) => ({
      productId: line.productId,
      orderedQty: line.orderedQty,
      receivedQty: line.receivedQty,
      orderStatus: order.status,
      orderDate: order.orderDate,
      ...(order.expectedDate === undefined ? {} : { expectedDate: order.expectedDate }),
    })),
  );
  return evaluateReorderRules(state, await loadReorderRules(db, ctx), { sales, purchases, locationId: "stock", today: TODAY }, ctx.tenantId, ctx.companyId);
}

describe("I-REORD-01: SQL equals the calculation over the records", () => {
  it("for random orders in every status, write-offs and reservations", async () => {
    const seen = new Set<string>();
    await fc.assert(
      fc.asyncProperty(recordsArb, async (records) => {
        const ctx = await stocked();
        await tx(test, ctx, async (db) => {
          for (const [index, sale] of records.sales.entries()) await sell(db, ctx, `so-${index}`, sale);
          for (const [index, purchase] of records.purchases.entries()) await buy(db, ctx, `po-${index}`, purchase);
          if (records.writeOff > 0) {
            await postStockMove(db, ctx, { id: "off", productId: "bolt", sourceLocationId: "stock", destLocationId: "gone", quantity: String(records.writeOff), moveDate: dayOf(-1) });
          }
          if (records.reserved > 0) {
            await reserveCommand(db, ctx, { productId: "nut", locationId: "stock", quantity: String(records.reserved), referenceId: "held" });
          }
          for (const [index, rule] of records.rules.entries()) {
            await setReorderRule(db, ctx, { productId: PRODUCTS[index]!, minQty: String(rule.min), targetQty: String(rule.min + rule.extra), ...(rule.multiple === undefined ? {} : { multipleQty: rule.multiple }) });
          }
        });
        await tx(test, ctx, async (db) => {
          const expected = await inMemory(db, ctx);
          const { rows } = await readStockLevels(db, reader(ctx), { today: TODAY });
          expect(rows.map(({ sku: _sku, name: _name, unit: _unit, ...row }) => row)).toEqual([...expected].sort((a, b) => a.productId.localeCompare(b.productId)));
          // I-REORD-10: the brief counts the rows the list shows as low and as late, from SQL and from memory.
          const low = rows.filter((row) => row.state === "low");
          const late = rows.filter((row) => row.lateSince !== undefined);
          const { source, config } = await loadSource(db, ctx);
          const brief = await readBriefTotals(db, reader(ctx), TODAY);
          expect(brief.stockLow).toEqual(computeTotals(ctx, source, config, TODAY).stockLow);
          expect(brief.stockLow).toEqual({ low: low.length, late: late.length, first: [...low, ...late].slice(0, 3).map((row) => ({ code: row.sku, name: row.name, state: row.state === "low" ? "low" : "late" })) });
          for (const row of rows) seen.add(row.lateSince === undefined ? row.state : "late");
        });
      }),
      {
        numRuns: 25,
        // Always covered: a late wait, a wait that is not late, and a low product.
        examples: [
          [
            {
              sales: [],
              purchases: [
                { product: "bolt", quantity: 20, received: 0, end: "confirmed", ordered: -40 },
                { product: "nut", quantity: 20, received: 0, end: "confirmed", ordered: -1, expected: 3 },
              ],
              writeOff: 0,
              reserved: 0,
              rules: [
                { min: 40, extra: 10, multiple: undefined },
                { min: 40, extra: 10, multiple: undefined },
                { min: 40, extra: 10, multiple: "6" },
              ],
            },
          ],
        ],
      },
    );
    expect([...seen].sort()).toEqual(["enough", "late", "low", "waiting"]);
  });
});

describe("I-REORD-05 and the filters", () => {
  it("shows only the caller's company, and leaves out removed rules and inactive products", async () => {
    const [ours, theirs] = [await stocked(), await stocked()];
    for (const ctx of [ours, theirs]) {
      await tx(test, ctx, async (db) => {
        for (const productId of PRODUCTS) await setReorderRule(db, ctx, { productId, minQty: "40", targetQty: "50" });
      });
    }
    await tx(test, theirs, (db) => buy(db, theirs, "po-x", { product: "bolt", quantity: 20, received: 0, end: "confirmed", ordered: -1 }));
    await tx(test, ours, (db) => updateProduct(db, ours, "gear", { isActive: false }));
    await tx(test, ours, async (db) => {
      const read = (filter: object) => readStockLevels(db, reader(ours), { today: TODAY, ...filter });
      expect((await read({})).rows.map((row) => [row.sku, row.state, row.onOrderQty])).toEqual([["BOLT", "low", "0"], ["NUT", "low", "0"]]);
      expect((await read({ search: "nu" })).rows.map((row) => row.sku)).toEqual(["NUT"]);
      expect((await read({ productId: "bolt" })).rows.map((row) => row.sku)).toEqual(["BOLT"]);
      expect((await read({ state: "enough" })).rows).toEqual([]);
      const first = await read({ page: { limit: 1 } });
      expect(first.rows.map((row) => row.sku)).toEqual(["BOLT"]);
      expect((await read({ page: { limit: 1, cursor: first.nextCursor } })).rows.map((row) => row.sku)).toEqual(["NUT"]);
    });
  });
});
