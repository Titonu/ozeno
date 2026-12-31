import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  compileZenblockMcpTools,
  createMoney,
  toDecimalString,
  type CurrencyCode,
} from "@ozeno/kernel";
import {
  computeTrialBalance,
  postInvoice,
  type FiscalPeriod,
  type PostingAccounts,
} from "@ozeno/accounting";
import {
  computeOnHandQuantity,
  registerLocation,
  registerProduct,
  type InventoryState,
  type InventoryValuationAccounts,
} from "@ozeno/inventory";
import {
  cancelPurchaseOrder,
  computePurchaseOrderTotals,
  confirmPurchaseOrder,
  createMatchedVendorBill,
  evaluateThreeWayMatch,
  InvalidPurchaseOrderStateError,
  OverReceiptError,
  PURCHASE_ZENBLOCK,
  PurchaseOrderError,
  receivePurchaseOrderLine,
  sendRfq,
  stagePurchaseOrderProposal,
  ThreeWayMatchError,
  type PurchaseOrder,
  type PurchaseOrderLine,
} from "../src/index.js";

const TENANT = "tenant-pur";
const COMPANY = "company-hq";
const USD = "USD" as CurrencyCode;

const OPEN_PERIODS: readonly FiscalPeriod[] = [
  { id: "fy2026", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
];

const POSTING_ACCOUNTS: PostingAccounts = {
  arAccountId: "1100-ar",
  apAccountId: "2100-ap",
  taxPayableAccountId: "2200-tax-out",
  taxReceivableAccountId: "1200-tax-in",
};

const VALUATION_ACCOUNTS: InventoryValuationAccounts = {
  inventoryAssetAccountId: "1400-inventory",
  stockInterimAccountId: "2150-stock-interim",
  cogsAccountId: "5100-cogs",
  inventoryLossAccountId: "5200-inv-loss",
};

function makeInventoryState(): InventoryState {
  const products = registerProduct([], {
    id: "prod-bolt",
    tenantId: TENANT,
    companyId: COMPANY,
    sku: "BLT-100",
    name: "Titanium Bolt",
    uom: "unit",
    tracking: "none",
    costingMethod: "fifo",
    isActive: true,
  });
  const locations = registerLocation(
    registerLocation([], {
      id: "loc-vendor",
      tenantId: TENANT,
      companyId: COMPANY,
      code: "VEND",
      name: "Vendors",
      type: "vendor",
      isActive: true,
    }),
    {
      id: "loc-wh-main",
      tenantId: TENANT,
      companyId: COMPANY,
      code: "WH-MAIN",
      name: "Main Warehouse",
      type: "internal",
      warehouseId: "wh-1",
      isActive: true,
    },
  );
  return {
    products,
    locations,
    moves: [],
    reservations: [],
    valuationLayers: [],
  };
}

function makePo(
  lines: readonly PurchaseOrderLine[],
  overrides: Partial<PurchaseOrder> = {},
): PurchaseOrder {
  return {
    id: "po-001",
    tenantId: TENANT,
    companyId: COMPANY,
    vendorPartyId: "party-vendor-1",
    currency: USD,
    scale: 2,
    orderDate: "2026-04-01",
    expectedDate: "2026-04-15",
    lines,
    status: "rfq",
    ...overrides,
  };
}

describe("I-PUR-01: RFQ -> PO Lifecycle & Exact Pricing", () => {
  it("preserves subtotal + taxTotal === grandTotal across 1,000 randomized POs and enforces lifecycle transitions", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100 }),
        fc.bigInt({ min: 1n, max: 500_000n }),
        fc.integer({ min: 0, max: 2_500 }),
        (qty, priceMinor, taxRateBps) => {
          const lines: PurchaseOrderLine[] = [
            {
              lineId: "line-1",
              productId: "prod-bolt",
              description: "Titanium Bolt",
              orderedQty: toDecimalString(String(qty)),
              receivedQty: toDecimalString("0"),
              billedQty: toDecimalString("0"),
              unitPrice: createMoney(priceMinor, USD, 2),
              taxRateBps,
              expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
            },
          ];

          const totals = computePurchaseOrderTotals(lines, USD, 2);
          expect(totals.subtotal.minorUnits + totals.taxTotal.minorUnits).toBe(
            totals.grandTotal.minorUnits,
          );
        },
      ),
      { numRuns: 1000 },
    );

    const rfq = makePo([
      {
        lineId: "line-1",
        productId: "prod-bolt",
        description: "Titanium Bolt",
        orderedQty: toDecimalString("10"),
        receivedQty: toDecimalString("0"),
        billedQty: toDecimalString("0"),
        unitPrice: createMoney(1000n, USD, 2),
        taxRateBps: 0,
        expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
      },
    ]);

    const sent = sendRfq(rfq);
    expect(sent.status).toBe("sent");

    const confirmed = confirmPurchaseOrder(sent, "2026-04-02");
    expect(confirmed.status).toBe("confirmed");

    // Cannot cancel confirmed PO
    expect(() => cancelPurchaseOrder(confirmed)).toThrow(InvalidPurchaseOrderStateError);

    const cancelled = cancelPurchaseOrder(rfq);
    expect(cancelled.status).toBe("cancelled");
    expect(() => confirmPurchaseOrder(cancelled, "2026-04-02")).toThrow(
      InvalidPurchaseOrderStateError,
    );
  });
});

describe("I-PUR-02: Goods Receipt Bridge into @ozeno/inventory & Over-Receipt Guard", () => {
  it("receives partial & final quantities into FIFO inventory, posts balanced GL entries, and blocks over-receipt", () => {
    const inv0 = makeInventoryState();
    const po0 = confirmPurchaseOrder(
      makePo([
        {
          lineId: "line-1",
          productId: "prod-bolt",
          description: "Titanium Bolt",
          orderedQty: toDecimalString("10"),
          receivedQty: toDecimalString("0"),
          billedQty: toDecimalString("0"),
          unitPrice: createMoney(1500n, USD, 2),
          taxRateBps: 0,
          expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
        },
      ]),
      "2026-04-02",
    );

    const r1 = receivePurchaseOrderLine(po0, inv0, {
      lineId: "line-1",
      quantity: toDecimalString("4"),
      receiveDate: "2026-04-05",
      moveId: "mv-1",
      vendorLocationId: "loc-vendor",
      destLocationId: "loc-wh-main",
      accounts: VALUATION_ACCOUNTS,
      periods: OPEN_PERIODS,
      entryId: "je-rec-1",
      layerId: "layer-rec-1",
    });
    expect(r1.order.status).toBe("partially_received");
    expect(r1.order.lines[0]?.receivedQty).toBe("4");
    expect(
      computeOnHandQuantity(r1.inventoryState.moves, TENANT, COMPANY, "prod-bolt", "loc-wh-main"),
    ).toBe("4");

    // Over-receipt (7 more > 6 remaining) must fail
    expect(() =>
      receivePurchaseOrderLine(r1.order, r1.inventoryState, {
        lineId: "line-1",
        quantity: toDecimalString("7"),
        receiveDate: "2026-04-06",
        moveId: "mv-over",
        vendorLocationId: "loc-vendor",
        destLocationId: "loc-wh-main",
        accounts: VALUATION_ACCOUNTS,
        periods: OPEN_PERIODS,
        entryId: "je-rec-over",
        layerId: "layer-rec-over",
      }),
    ).toThrow(OverReceiptError);

    const r2 = receivePurchaseOrderLine(r1.order, r1.inventoryState, {
      lineId: "line-1",
      quantity: toDecimalString("6"),
      receiveDate: "2026-04-07",
      moveId: "mv-2",
      vendorLocationId: "loc-vendor",
      destLocationId: "loc-wh-main",
      accounts: VALUATION_ACCOUNTS,
      periods: OPEN_PERIODS,
      entryId: "je-rec-2",
      layerId: "layer-rec-2",
    });
    expect(r2.order.status).toBe("received");
    expect(r2.order.lines[0]?.receivedQty).toBe("10");
  });
});

describe("I-PUR-03: Deterministic 3-Way Match Engine (PO <-> Receipt <-> Bill)", () => {
  it("enforces exact basis-point price variance tolerance and received quantity caps across 1,000 randomized checks", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1000n, max: 100_000n }),
        fc.integer({ min: 0, max: 500 }),
        fc.integer({ min: -800, max: 800 }),
        (poPrice, maxVarBps, actualDeltaBps) => {
          const po = makePo(
            [
              {
                lineId: "line-1",
                productId: "prod-bolt",
                description: "Bolt",
                orderedQty: toDecimalString("10"),
                receivedQty: toDecimalString("6"),
                billedQty: toDecimalString("0"),
                unitPrice: createMoney(poPrice, USD, 2),
                taxRateBps: 0,
                expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
              },
            ],
            { status: "partially_received" },
          );

          const billedPrice = poPrice + (poPrice * BigInt(actualDeltaBps)) / 10_000n;
          const diff = billedPrice >= poPrice ? billedPrice - poPrice : poPrice - billedPrice;
          const withinTol = diff * 10_000n <= poPrice * BigInt(maxVarBps);

          const res = evaluateThreeWayMatch(
            po,
            [
              {
                lineId: "line-1",
                billedQty: toDecimalString("6"),
                billedUnitPrice: createMoney(billedPrice, USD, 2),
              },
            ],
            { maxPriceVarianceBps: maxVarBps },
          );
          expect(res.passed).toBe(withinTol);
          expect(res.status).toBe(withinTol ? "matched" : "price_variance_exceeded");
        },
      ),
      { numRuns: 1000 },
    );

    const partialPo = makePo(
      [
        {
          lineId: "line-1",
          productId: "prod-bolt",
          description: "Bolt",
          orderedQty: toDecimalString("10"),
          receivedQty: toDecimalString("4"),
          billedQty: toDecimalString("0"),
          unitPrice: createMoney(1000n, USD, 2),
          taxRateBps: 0,
          expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
        },
      ],
      { status: "partially_received" },
    );

    // Billing 5 when only 4 received fails 3-way qty check
    const qtyFail = evaluateThreeWayMatch(
      partialPo,
      [
        {
          lineId: "line-1",
          billedQty: toDecimalString("5"),
          billedUnitPrice: createMoney(1000n, USD, 2),
        },
      ],
      { maxPriceVarianceBps: 0 },
    );
    expect(qtyFail.passed).toBe(false);
    expect(qtyFail.status).toBe("qty_mismatch");
  });
});

describe("I-PUR-04: 3-Way Matched Vendor Bill Bridge (@ozeno/accounting) & Stock Interim Clearing", () => {
  it("blocks mismatched bills, clears Stock Interim to 0 on matched bill posting, and prevents double-billing", () => {
    const inv0 = makeInventoryState();
    const poConfirmed = confirmPurchaseOrder(
      makePo([
        {
          lineId: "line-1",
          productId: "prod-bolt",
          description: "Titanium Bolt",
          orderedQty: toDecimalString("10"),
          receivedQty: toDecimalString("0"),
          billedQty: toDecimalString("0"),
          unitPrice: createMoney(2000n, USD, 2),
          taxRateBps: 0,
          expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
        },
      ]),
      "2026-04-02",
    );

    const receipt = receivePurchaseOrderLine(poConfirmed, inv0, {
      lineId: "line-1",
      quantity: toDecimalString("10"),
      receiveDate: "2026-04-05",
      moveId: "mv-full",
      vendorLocationId: "loc-vendor",
      destLocationId: "loc-wh-main",
      accounts: VALUATION_ACCOUNTS,
      periods: OPEN_PERIODS,
      entryId: "je-rec-full",
      layerId: "layer-full",
    });

    // Overpriced bill fails closed with ThreeWayMatchError
    expect(() =>
      createMatchedVendorBill(
        receipt.order,
        "bill-bad",
        "2026-04-06",
        [
          {
            lineId: "line-1",
            billedQty: toDecimalString("10"),
            billedUnitPrice: createMoney(2500n, USD, 2),
          },
        ],
        { maxPriceVarianceBps: 100 },
      ),
    ).toThrow(ThreeWayMatchError);

    // Exact 3-way matched bill emits draft vendor_bill that clears Stock Interim to 0
    const { order: billedOrder, draftBill, match } = createMatchedVendorBill(
      receipt.order,
      "bill-001",
      "2026-04-06",
      [
        {
          lineId: "line-1",
          billedQty: toDecimalString("10"),
          billedUnitPrice: createMoney(2000n, USD, 2),
        },
      ],
      { maxPriceVarianceBps: 0 },
    );
    expect(match.passed).toBe(true);
    expect(billedOrder.status).toBe("billed");
    expect(draftBill.direction).toBe("vendor_bill");
    expect(draftBill.partyId).toBe("party-vendor-1");

    const postedBill = postInvoice(
      draftBill,
      "2026-04-06",
      POSTING_ACCOUNTS,
      OPEN_PERIODS,
      "je-bill-001",
    );

    const tb = computeTrialBalance([receipt.entry, postedBill.entry]);
    expect(tb.isBalanced).toBe(true);
    // Stock Interim cleared to exactly 0!
    expect(
      tb.accounts.find((a) => a.accountId === VALUATION_ACCOUNTS.stockInterimAccountId)
        ?.netDebitMinusCredit,
    ).toBe(0n);
    // Inventory Asset = +20,000; AP = -20,000
    expect(
      tb.accounts.find((a) => a.accountId === VALUATION_ACCOUNTS.inventoryAssetAccountId)
        ?.netDebitMinusCredit,
    ).toBe(20_000n);
    expect(
      tb.accounts.find((a) => a.accountId === POSTING_ACCOUNTS.apAccountId)
        ?.netDebitMinusCredit,
    ).toBe(-20_000n);

    // Double-billing must fail
    expect(() =>
      createMatchedVendorBill(
        billedOrder,
        "bill-dup",
        "2026-04-07",
        [
          {
            lineId: "line-1",
            billedQty: toDecimalString("1"),
            billedUnitPrice: createMoney(2000n, USD, 2),
          },
        ],
        { maxPriceVarianceBps: 0 },
      ),
    ).toThrow(InvalidPurchaseOrderStateError);
  });

  it("I-PULSE-00: validates optional dueDate >= issueDate on matched vendor bills", () => {
    const poConfirmed = confirmPurchaseOrder(
      makePo([
        {
          lineId: "line-1",
          productId: "prod-bolt",
          description: "Titanium Bolt",
          orderedQty: toDecimalString("10"),
          receivedQty: toDecimalString("0"),
          billedQty: toDecimalString("0"),
          unitPrice: createMoney(2000n, USD, 2),
          taxRateBps: 0,
          expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
        },
      ]),
      "2026-04-02",
    );
    const receipt = receivePurchaseOrderLine(poConfirmed, makeInventoryState(), {
      lineId: "line-1",
      quantity: toDecimalString("10"),
      receiveDate: "2026-04-05",
      moveId: "mv-due",
      vendorLocationId: "loc-vendor",
      destLocationId: "loc-wh-main",
      accounts: VALUATION_ACCOUNTS,
      periods: OPEN_PERIODS,
      entryId: "je-rec-due",
      layerId: "layer-due",
    });
    const billLines = [
      {
        lineId: "line-1",
        billedQty: toDecimalString("10"),
        billedUnitPrice: createMoney(2000n, USD, 2),
      },
    ];

    // Absent dueDate stays undefined (due on issueDate)
    const { draftBill: noDue } = createMatchedVendorBill(
      receipt.order,
      "bill-nodue",
      "2026-04-06",
      billLines,
      { maxPriceVarianceBps: 0 },
    );
    expect(noDue.dueDate).toBeUndefined();

    // dueDate >= issueDate is attached to the draft bill
    const { draftBill: withDue } = createMatchedVendorBill(
      receipt.order,
      "bill-due",
      "2026-04-06",
      billLines,
      { maxPriceVarianceBps: 0 },
      "2026-04-20",
    );
    expect(withDue.dueDate).toBe("2026-04-20");

    // dueDate < issueDate, malformed, and impossible calendar dates are rejected
    expect(() =>
      createMatchedVendorBill(
        receipt.order,
        "bill-early",
        "2026-04-06",
        billLines,
        { maxPriceVarianceBps: 0 },
        "2026-04-05",
      ),
    ).toThrow(PurchaseOrderError);
    expect(() =>
      createMatchedVendorBill(
        receipt.order,
        "bill-bad",
        "2026-04-06",
        billLines,
        { maxPriceVarianceBps: 0 },
        "not-a-date",
      ),
    ).toThrow(PurchaseOrderError);
    expect(() =>
      createMatchedVendorBill(
        receipt.order,
        "bill-bad2",
        "2026-04-06",
        billLines,
        { maxPriceVarianceBps: 0 },
        "2026-02-30",
      ),
    ).toThrow(PurchaseOrderError);

    const isoDateArb = fc
      .date({
        min: new Date("2026-04-01T00:00:00.000Z"),
        max: new Date("2099-12-31T00:00:00.000Z"),
      })
      .map((d) => d.toISOString().slice(0, 10));

    fc.assert(
      fc.property(
        isoDateArb,
        fc.option(isoDateArb, { nil: undefined }),
        (issueDate, dueDate) => {
          if (dueDate !== undefined && dueDate < issueDate) {
            expect(() =>
              createMatchedVendorBill(
                receipt.order,
                "bill-prop",
                issueDate,
                billLines,
                { maxPriceVarianceBps: 0 },
                dueDate,
              ),
            ).toThrow(PurchaseOrderError);
          } else {
            const { draftBill } = createMatchedVendorBill(
              receipt.order,
              "bill-prop",
              issueDate,
              billLines,
              { maxPriceVarianceBps: 0 },
              dueDate,
            );
            expect(draftBill.dueDate).toBe(dueDate);
            expect(draftBill.issueDate).toBe(issueDate);
          }
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-PUR-05: AI Co-Pilot / Shadow PO Staging (SAVEPOINT Contract)", () => {
  it("rolls back shadow/copilot PO proposals to Zenith Indigo and commits autopilot to Ozeno Jade", () => {
    const rfq = makePo([
      {
        lineId: "line-1",
        productId: "prod-bolt",
        description: "Titanium Bolt",
        orderedQty: toDecimalString("10"),
        receivedQty: toDecimalString("0"),
        billedQty: toDecimalString("0"),
        unitPrice: createMoney(1000n, USD, 2),
        taxRateBps: 0,
        expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
      },
    ]);

    const copilot = stagePurchaseOrderProposal(
      rfq,
      "copilot",
      "agent-procurement",
      "Approve restock PO for Titanium Bolts",
    );
    expect(copilot.rolledBack).toBe(true);
    expect(copilot.proposal.status).toBe("pending");
    expect(copilot.proposal.epistemicState).toBe("zenith_indigo");

    const autopilot = stagePurchaseOrderProposal(
      rfq,
      "autopilot",
      "agent-procurement",
      "Auto-send under threshold",
    );
    expect(autopilot.rolledBack).toBe(false);
    expect(autopilot.proposal.status).toBe("committed");
    expect(autopilot.proposal.epistemicState).toBe("ozeno_jade");
  });
});

describe("I-PUR-06: Declarative MCP Zenblock Compilation", () => {
  it("compiles PURCHASE_ZENBLOCK into scoped MCP tools and rejects invalid payloads", () => {
    const tools = compileZenblockMcpTools(PURCHASE_ZENBLOCK);
    expect(tools.map((t) => t.name)).toEqual([
      "purchase.query",
      "purchase.simulate",
      "purchase.propose",
      "purchase.audit",
    ]);

    expect(
      PURCHASE_ZENBLOCK.schema.safeParse({
        poId: "po-1",
        vendorPartyId: "party-v1",
        currency: "USD",
        orderDate: "2026-04-01",
        grandTotalMinor: "0",
      }).success,
    ).toBe(false);

    expect(
      PURCHASE_ZENBLOCK.schema.safeParse({
        poId: "po-1",
        vendorPartyId: "party-v1",
        currency: "USD",
        orderDate: "2026-04-01",
        grandTotalMinor: "20000",
      }).success,
    ).toBe(true);
  });
});

describe("Adversarial Hardening Regressions", () => {
  it("rejects non-vendor source or non-internal destination on receivePurchaseOrderLine", () => {
    const baseInv = makeInventoryState();
    const invWithCust: InventoryState = {
      ...baseInv,
      locations: registerLocation(baseInv.locations, {
        id: "loc-cust",
        tenantId: TENANT,
        companyId: COMPANY,
        code: "CUST",
        name: "Customers",
        type: "customer",
        isActive: true,
      }),
    };
    const po = confirmPurchaseOrder(
      makePo([
        {
          lineId: "line-1",
          productId: "prod-bolt",
          description: "Titanium Bolt",
          orderedQty: toDecimalString("5"),
          receivedQty: toDecimalString("0"),
          billedQty: toDecimalString("0"),
          unitPrice: createMoney(1000n, USD, 2),
          taxRateBps: 0,
          expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
        },
      ]),
      "2026-04-02",
    );

    // Wrong direction: internal -> customer must be rejected
    expect(() =>
      receivePurchaseOrderLine(po, invWithCust, {
        lineId: "line-1",
        quantity: toDecimalString("2"),
        receiveDate: "2026-04-05",
        moveId: "mv-bad-dir",
        vendorLocationId: "loc-wh-main",
        destLocationId: "loc-cust",
        accounts: VALUATION_ACCOUNTS,
        periods: OPEN_PERIODS,
        entryId: "je-bad-dir",
        layerId: "layer-bad-dir",
      }),
    ).toThrow(PurchaseOrderError);
  });

  it("keeps PO partially_received when over-receipt pre-billed until all ordered units arrive", () => {
    const inv0 = makeInventoryState();
    const po0 = confirmPurchaseOrder(
      makePo([
        {
          lineId: "line-1",
          productId: "prod-bolt",
          description: "Titanium Bolt",
          orderedQty: toDecimalString("10"),
          receivedQty: toDecimalString("0"),
          billedQty: toDecimalString("0"),
          unitPrice: createMoney(1000n, USD, 2),
          taxRateBps: 0,
          expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
        },
      ]),
      "2026-04-02",
    );

    const r1 = receivePurchaseOrderLine(po0, inv0, {
      lineId: "line-1",
      quantity: toDecimalString("4"),
      receiveDate: "2026-04-05",
      moveId: "mv-p1",
      vendorLocationId: "loc-vendor",
      destLocationId: "loc-wh-main",
      accounts: VALUATION_ACCOUNTS,
      periods: OPEN_PERIODS,
      entryId: "je-p1",
      layerId: "l-p1",
    });
    expect(r1.order.status).toBe("partially_received");

    // Pre-bill all 10 units with allowOverReceiptBilling: true
    const preBill = createMatchedVendorBill(
      r1.order,
      "bill-pre",
      "2026-04-06",
      [
        {
          lineId: "line-1",
          billedQty: toDecimalString("10"),
          billedUnitPrice: createMoney(1000n, USD, 2),
        },
      ],
      { maxPriceVarianceBps: 0, allowOverReceiptBilling: true },
    );
    expect(preBill.order.status).toBe("partially_received");

    // Remaining 6 units can still be received, transitioning PO to "billed"
    const r2 = receivePurchaseOrderLine(preBill.order, r1.inventoryState, {
      lineId: "line-1",
      quantity: toDecimalString("6"),
      receiveDate: "2026-04-07",
      moveId: "mv-p2",
      vendorLocationId: "loc-vendor",
      destLocationId: "loc-wh-main",
      accounts: VALUATION_ACCOUNTS,
      periods: OPEN_PERIODS,
      entryId: "je-p2",
      layerId: "l-p2",
    });
    expect(r2.order.status).toBe("billed");
  });

  it("rejects non-zero initial receivedQty/billedQty on sendRfq and confirmPurchaseOrder", () => {
    const forgedRfq = makePo([
      {
        lineId: "line-1",
        productId: "prod-bolt",
        description: "Titanium Bolt",
        orderedQty: toDecimalString("10"),
        receivedQty: toDecimalString("2"),
        billedQty: toDecimalString("0"),
        unitPrice: createMoney(1000n, USD, 2),
        taxRateBps: 0,
        expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
      },
    ]);

    expect(() => sendRfq(forgedRfq)).toThrow(PurchaseOrderError);
    expect(() => confirmPurchaseOrder(forgedRfq, "2026-04-02")).toThrow(PurchaseOrderError);
  });

  it("rejects evaluating 3-way match against a cancelled PO", () => {
    const cancelled = cancelPurchaseOrder(
      makePo([
        {
          lineId: "line-1",
          productId: "prod-bolt",
          description: "Titanium Bolt",
          orderedQty: toDecimalString("10"),
          receivedQty: toDecimalString("0"),
          billedQty: toDecimalString("0"),
          unitPrice: createMoney(1000n, USD, 2),
          taxRateBps: 0,
          expenseOrInterimAccountId: VALUATION_ACCOUNTS.stockInterimAccountId,
        },
      ]),
    );

    expect(() =>
      evaluateThreeWayMatch(
        cancelled,
        [
          {
            lineId: "line-1",
            billedQty: toDecimalString("1"),
            billedUnitPrice: createMoney(1000n, USD, 2),
          },
        ],
        { maxPriceVarianceBps: 0, allowOverReceiptBilling: true },
      ),
    ).toThrow(InvalidPurchaseOrderStateError);
  });
});
