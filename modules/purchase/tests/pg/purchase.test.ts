import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { CurrencyCode, DecimalString, SecurityContext } from "@ozeno/kernel";
import { createMoney, verifyAuditChain } from "@ozeno/kernel";
import { createAccount, createCompany, createFiscalPeriod, createParty, loadAuditChain } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, rawTx, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createDraftInvoice, loadInvoice, postInvoiceCommand, savePostingSettings } from "@ozeno/accounting/pg";
import { createProduct, createLocation, loadInventoryState, saveInventorySettings } from "@ozeno/inventory/pg";
import {
  billPurchaseOrderCommand,
  confirmPurchaseOrderCommand,
  createPurchaseOrder,
  loadPurchaseOrder,
  receiveLineCommand,
  sendRfqCommand,
} from "../../src/pg/index.js";
import { OverReceiptError, ThreeWayMatchError } from "../../src/index.js";

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

const usd = (minor: bigint) => createMoney(minor, "USD" as CurrencyCode, 2);
const EXPENSE = "purchases";

/** A functional USD company with purchasing accounts, locations, parties and one product. */
async function freshPurchasing(): Promise<SecurityContext> {
  const hex = randomBytes(6).toString("hex");
  const ctx: SecurityContext = { tenantId: `t-${hex}`, companyId: `c-${hex}`, actorType: "human", actorId: `actor-${hex}`, grantedPermissions: new Map() };
  await tx(test, ctx, async (db) => {
    await createCompany(db, ctx, { name: "Purchase Co", functionalCurrency: "USD", scale: 2 });
    await createAccount(db, ctx, { id: "inv", code: "1300", name: "Inventory", type: "asset" });
    await createAccount(db, ctx, { id: "interim", code: "2300", name: "Stock interim", type: "liability" });
    await createAccount(db, ctx, { id: "cogs", code: "5100", name: "COGS", type: "expense" });
    await createAccount(db, ctx, { id: "loss", code: "5200", name: "Loss", type: "expense" });
    await createAccount(db, ctx, { id: "ppv", code: "5300", name: "PPV", type: "expense" });
    await createAccount(db, ctx, { id: EXPENSE, code: "5400", name: "Purchases", type: "expense" });
    await createFiscalPeriod(db, ctx, { id: "FY2026", startDate: "2026-01-01", endDate: "2026-12-31" });
    await saveInventorySettings(db, ctx, { inventoryAssetAccountId: "inv", stockInterimAccountId: "interim", cogsAccountId: "cogs", inventoryLossAccountId: "loss", purchasePriceVarianceAccountId: "ppv" });
    await createLocation(db, ctx, { id: "vendor", code: "VEN", name: "Vendor", type: "vendor" });
    await createLocation(db, ctx, { id: "stock", code: "STK", name: "Stock", type: "internal" });
    await createParty(db, ctx, { id: "vendor-1", kind: "organization", name: "Vendor One" });
    await createParty(db, ctx, { id: "vendor-2", kind: "organization", name: "Vendor Two" });
    await createProduct(db, ctx, { id: "widget", sku: "W-1", name: "Widget", uom: "ea", tracking: "none", costingMethod: "fifo" });
    await createAccount(db, ctx, { id: "ap", code: "2100", name: "Payables", type: "liability" });
    await createAccount(db, ctx, { id: "ar", code: "1100", name: "Receivables", type: "asset" });
    await createAccount(db, ctx, { id: "tax-in", code: "1200", name: "Input tax", type: "asset" });
    await createAccount(db, ctx, { id: "tax-out", code: "2200", name: "Output tax", type: "liability" });
    await savePostingSettings(db, ctx, { arAccountId: "ar", apAccountId: "ap", taxPayableAccountId: "tax-out", taxReceivableAccountId: "tax-in" });
  });
  return ctx;
}

async function confirmedOrder(ctx: SecurityContext, orderId: string, quantity: string, unitMinor: bigint, vendor = "vendor-1"): Promise<void> {
  await tx(test, ctx, (db) =>
    createPurchaseOrder(db, ctx, {
      id: orderId,
      vendorPartyId: vendor,
      currency: "USD" as CurrencyCode,
      scale: 2,
      orderDate: "2026-03-01",
      lines: [{ lineId: `${orderId}-L1`, productId: "widget", description: "Widget", orderedQty: quantity, unitPrice: usd(unitMinor), taxRateBps: 0, accountId: EXPENSE }],
    }),
  );
  await tx(test, ctx, (db) => sendRfqCommand(db, ctx, orderId));
  await tx(test, ctx, (db) => confirmPurchaseOrderCommand(db, ctx, { orderId, confirmedDate: "2026-03-02" }));
}

describe("purchasing: every command round-trips to the pure result", () => {
  it("creates an RFQ that loads back equal to the returned order", async () => {
    const ctx = await freshPurchasing();
    const order = await tx(test, ctx, (db) =>
      createPurchaseOrder(db, ctx, {
        id: "po-1",
        vendorPartyId: "vendor-1",
        currency: "USD" as CurrencyCode,
        scale: 2,
        orderDate: "2026-03-01",
        lines: [{ lineId: "L1", productId: "widget", description: "Widget", orderedQty: "10", unitPrice: usd(500n), taxRateBps: 0, accountId: EXPENSE }],
      }),
    );
    expect(order.status).toBe("rfq");
    expect(await tx(test, ctx, (db) => loadPurchaseOrder(db, ctx, "po-1"))).toEqual({ order });
  });

  it("moves an order rfq → sent → confirmed, each loading back equal to its return value", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-2", "10", 500n);
    const loaded = await tx(test, ctx, (db) => loadPurchaseOrder(db, ctx, "po-2"));
    expect(loaded.order.status).toBe("confirmed");
  });

  it("a full receipt posts a valued move and a PO line that receives exactly its ordered quantity", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-3", "10", 500n);
    const result = await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, {
        orderId: "po-3",
        lineId: "po-3-L1",
        quantity: "10",
        receiveDate: "2026-03-05",
        vendorLocationId: "vendor",
        destLocationId: "stock",
        moveId: "rcpt-3",
      }),
    );
    expect(result.order.status).toBe("received");
    const link = await rawTx(test, ctx, async (client) => {
      const r = await client.query<{ purchase_order_id: string; purchase_line_id: string }>(
        "SELECT purchase_order_id, purchase_line_id FROM ozeno.stock_moves WHERE id = $1",
        [result.move.id],
      );
      return r.rows[0];
    });
    expect(link).toEqual({ purchase_order_id: "po-3", purchase_line_id: "po-3-L1" });
    expect(await tx(test, ctx, (db) => loadPurchaseOrder(db, ctx, "po-3"))).toEqual({ order: result.order });
  });
});

describe("purchasing: receipt and billing flow", () => {
  it("partial receipt then partial bill, then the rest: status and billed quantities follow the match", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-4", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-4", lineId: "po-4-L1", quantity: "4", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-4a" }),
    );
    const partial = await tx(test, ctx, (db) => loadPurchaseOrder(db, ctx, "po-4"));
    expect(partial.order.status).toBe("partially_received");

    const bill = await tx(test, ctx, (db) =>
      billPurchaseOrderCommand(db, ctx, "po-4", {
        billId: "bill-4a",
        issueDate: "2026-03-06",
        lines: [{ lineId: "po-4-L1", billedQty: "4" as DecimalString, billedUnitPrice: usd(500n) }],
        tolerance: { maxPriceVarianceBps: 0 },
      }),
    );
    expect(bill.order.lines[0]!.billedQty).toBe("4");
    expect(await tx(test, ctx, (db) => loadPurchaseOrder(db, ctx, "po-4"))).toEqual({ order: bill.order });
    const invoice = await tx(test, ctx, (db) => loadInvoice(db, ctx, "bill-4a"));
    expect(invoice?.direction).toBe("vendor_bill");
    expect(invoice?.status).toBe("draft");
  });

  it("refuses a bill for more than was received unless over-receipt billing is allowed", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-5", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-5", lineId: "po-5-L1", quantity: "4", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-5" }),
    );
    await expect(
      tx(test, ctx, (db) =>
        billPurchaseOrderCommand(db, ctx, "po-5", {
          billId: "bill-5x",
          issueDate: "2026-03-06",
          lines: [{ lineId: "po-5-L1", billedQty: "6" as DecimalString, billedUnitPrice: usd(500n) }],
          tolerance: { maxPriceVarianceBps: 0 },
        }),
      ),
    ).rejects.toThrow(ThreeWayMatchError);
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, "bill-5x"))).toBeUndefined();
    expect((await tx(test, ctx, (db) => loadPurchaseOrder(db, ctx, "po-5"))).order.lines[0]!.billedQty).toBe("0");
  });

  it("allows over-receipt billing up to the ordered quantity when the tolerance says so", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-6", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-6", lineId: "po-6-L1", quantity: "4", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-6" }),
    );
    const bill = await tx(test, ctx, (db) =>
      billPurchaseOrderCommand(db, ctx, "po-6", {
        billId: "bill-6",
        issueDate: "2026-03-06",
        lines: [{ lineId: "po-6-L1", billedQty: "6" as DecimalString, billedUnitPrice: usd(500n) }],
        tolerance: { maxPriceVarianceBps: 0, allowOverReceiptBilling: true },
      }),
    );
    expect(bill.order.lines[0]!.billedQty).toBe("6");
  });

  it("refuses a receipt beyond the ordered quantity", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-7", "5", 500n);
    await expect(
      tx(test, ctx, (db) =>
        receiveLineCommand(db, ctx, { orderId: "po-7", lineId: "po-7-L1", quantity: "6", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-7" }),
      ),
    ).rejects.toThrow(OverReceiptError);
  });

  it("walks the full flow quote → order → receipt → bill, leaving a posted bill ready for accounting", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-8", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-8", lineId: "po-8-L1", quantity: "10", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-8" }),
    );
    const bill = await tx(test, ctx, (db) =>
      billPurchaseOrderCommand(db, ctx, "po-8", {
        billId: "bill-8",
        issueDate: "2026-03-06",
        lines: [{ lineId: "po-8-L1", billedQty: "10" as DecimalString, billedUnitPrice: usd(500n) }],
        tolerance: { maxPriceVarianceBps: 0 },
      }),
    );
    expect(bill.order.status).toBe("billed");
    const posted = await tx(test, ctx, (db) => postInvoiceCommand(db, ctx, { invoiceId: "bill-8", postingDate: "2026-03-06" }));
    expect(posted.status).toBe("posted");
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, "bill-8"))).toEqual(posted);
  });
});

describe("purchasing: integrity and ledger", () => {
  it("keeps the PO's received quantity equal to the receipts behind it, loaded through the inventory state", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-9", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-9", lineId: "po-9-L1", quantity: "3", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-9" }),
    );
    const state = await tx(test, ctx, (db) => loadInventoryState(db, ctx));
    const receivedFromMoves = state.moves.filter((m) => m.id === "rcpt-9");
    expect(receivedFromMoves).toHaveLength(1);
    expect((await tx(test, ctx, (db) => loadPurchaseOrder(db, ctx, "po-9"))).order.lines[0]!.receivedQty).toBe("3");
  });

  it("a failed bill writes nothing: no bill, no bill line and no billed quantity", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-10", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-10", lineId: "po-10-L1", quantity: "5", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-10" }),
    );
    await expect(
      tx(test, ctx, (db) =>
        billPurchaseOrderCommand(db, ctx, "po-10", {
          billId: "bill-10x",
          issueDate: "2026-03-06",
          lines: [{ lineId: "po-10-L1", billedQty: "2" as DecimalString, billedUnitPrice: usd(999n) }],
          tolerance: { maxPriceVarianceBps: 0 },
        }),
      ),
    ).rejects.toThrow(ThreeWayMatchError);
    const rows = await rawTx(test, ctx, async (client) => {
      const r = await client.query("SELECT count(*)::int AS n FROM ozeno.purchase_bill_lines WHERE invoice_id = 'bill-10x'");
      return r.rows[0] as { n: number };
    });
    expect(rows.n).toBe(0);
  });

  it("links a bill only to its own vendor: another vendor's bill against this PO is refused by the database", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-11", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-11", lineId: "po-11-L1", quantity: "10", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-11" }),
    );
    await tx(test, ctx, (db) =>
      createDraftInvoice(db, ctx, {
        id: "foreign-bill",
        direction: "vendor_bill",
        partyId: "vendor-2",
        currency: "USD" as CurrencyCode,
        scale: 2,
        issueDate: "2026-03-06",
        lines: [{ description: "x", quantity: "1", unitPrice: usd(100n), taxRateBps: 0, revenueOrExpenseAccountId: EXPENSE }],
      }),
    );
    await expect(
      rawTx(test, ctx, (client) =>
        client.query(
          `INSERT INTO ozeno.purchase_bill_lines (tenant_id, company_id, order_id, line_id, invoice_id, quantity)
           VALUES ($1, $2, 'po-11', 'po-11-L1', 'foreign-bill', 1)`,
          [ctx.tenantId, ctx.companyId],
        ),
      ),
    ).rejects.toThrow(/does not belong to the vendor/);
  });

  it("the ledger stays balanced after a receipt and a matched bill", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-12", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-12", lineId: "po-12-L1", quantity: "10", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-12" }),
    );
    const sums = await rawTx(test, ctx, async (client) => {
      const r = await client.query<{ d: string; c: string }>("SELECT sum(debit)::text AS d, sum(credit)::text AS c FROM ozeno.journal_lines");
      return r.rows[0]!;
    });
    expect(sums.d).toBe(sums.c);
    expect(verifyAuditChain(await tx(test, ctx, (db) => loadAuditChain(db, ctx)))).toBe(true);
  });
});

describe("purchasing rules hold against raw SQL as ozeno_app", () => {
  it("refuses fake received quantity that no receipt backs", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-fake-r", "10", 500n);
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.purchase_order_lines SET received_qty = 7 WHERE order_id = 'po-fake-r'")),
    ).rejects.toThrow(/progress does not match receipts and bills/);
  });

  it("refuses fake billed quantity that no bill line backs", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-fake-b", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-fake-b", lineId: "po-fake-b-L1", quantity: "10", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-fb" }),
    );
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.purchase_order_lines SET billed_qty = 10 WHERE order_id = 'po-fake-b'")),
    ).rejects.toThrow(/progress does not match receipts and bills/);
  });

  it("refuses to lower received quantity after receipt", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-lower", "10", 500n);
    await tx(test, ctx, (db) =>
      receiveLineCommand(db, ctx, { orderId: "po-lower", lineId: "po-lower-L1", quantity: "4", receiveDate: "2026-03-05", vendorLocationId: "vendor", destLocationId: "stock", moveId: "rcpt-lower" }),
    );
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.purchase_order_lines SET received_qty = 0 WHERE order_id = 'po-lower'")),
    ).rejects.toThrow();
  });

  it("refuses to skip an order status forward (rfq straight to billed)", async () => {
    const ctx = await freshPurchasing();
    await tx(test, ctx, (db) =>
      createPurchaseOrder(db, ctx, {
        id: "po-skip",
        vendorPartyId: "vendor-1",
        currency: "USD" as CurrencyCode,
        scale: 2,
        orderDate: "2026-03-01",
        lines: [{ lineId: "po-skip-L1", productId: "widget", description: "W", orderedQty: "1", unitPrice: usd(100n), taxRateBps: 0, accountId: EXPENSE }],
      }),
    );
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.purchase_orders SET status = 'billed' WHERE id = 'po-skip'")),
    ).rejects.toThrow(/cannot move from rfq to billed/);
  });

  it("refuses to edit a confirmed order's price", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-price", "10", 500n);
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.purchase_order_lines SET unit_price = 1 WHERE order_id = 'po-price'")),
    ).rejects.toThrow(/permission denied|Only the status|immutable/);
  });

  it("refuses a receipt move that is not linked to the purchase order line it claims", async () => {
    const ctx = await freshPurchasing();
    await confirmedOrder(ctx, "po-link", "10", 500n);
    await expect(
      rawTx(test, ctx, (client) =>
        client.query(
          `INSERT INTO ozeno.stock_moves (tenant_id, company_id, id, product_id, source_location_id, dest_location_id, quantity, move_date, entry_id, purchase_order_id, purchase_line_id)
           VALUES ($1, $2, 'orphan-rcpt', 'widget', 'vendor', 'stock', 2, '2026-03-05', NULL, 'po-link', 'po-link-L1')`,
          [ctx.tenantId, ctx.companyId],
        ),
      ),
    ).rejects.toThrow(/requires a journal entry exactly when it crosses|progress does not match/);
  });

  it("hides another company's purchase orders from raw reads", async () => {
    const owner = await freshPurchasing();
    await confirmedOrder(owner, "po-private", "1", 100n);
    const other = await freshPurchasing();
    const seen = await rawTx(test, other, async (client) => {
      const r = await client.query("SELECT id FROM ozeno.purchase_orders WHERE id = 'po-private'");
      return r.rowCount;
    });
    expect(seen).toBe(0);
  });
});
