import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { Decimal } from "decimal.js";
import {
  createMoney,
  CurrencyMismatchError,
  toDecimalString,
  type CurrencyCode,
  type JournalEntry,
} from "@ozeno/kernel";
import {
  computeTrialBalance,
  PeriodClosedError,
  type FiscalPeriod,
} from "@ozeno/accounting";
import {
  createWarehouse,
  evaluateReorderRules,
  InsufficientStockError,
  LocationError,
  postStockMoveWithValuation,
  registerLocation,
  registerProduct,
  registerReorderRule,
  ReorderRuleError,
  resolveLocationHierarchy,
  revalueStandardCost,
  stageReplenishmentProposal,
  StockMoveError,
  WarehouseError,
  type InventoryState,
  type InventoryValuationAccounts,
  type ReorderRule,
  type StockLocation,
  type Warehouse,
} from "../src/index.js";

const TENANT = "tenant-inv2";
const COMPANY = "company-wh2";
const USD = "USD" as CurrencyCode;
const IDR = "IDR" as CurrencyCode;

const OPEN_PERIODS: readonly FiscalPeriod[] = [
  { id: "fy2026", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
];

const CLOSED_PERIODS: readonly FiscalPeriod[] = [
  { id: "fy2026-jan", startDate: "2026-01-01", endDate: "2026-01-31", status: "closed" },
  { id: "fy2026-rest", startDate: "2026-02-01", endDate: "2026-12-31", status: "open" },
];

const ACCOUNTS_WITH_PPV: InventoryValuationAccounts = {
  inventoryAssetAccountId: "1400-inventory",
  stockInterimAccountId: "2150-stock-interim",
  cogsAccountId: "5100-cogs",
  inventoryLossAccountId: "5200-inv-loss",
  purchasePriceVarianceAccountId: "5300-ppv",
};

const ACCOUNTS_NO_PPV: InventoryValuationAccounts = {
  inventoryAssetAccountId: "1400-inventory",
  stockInterimAccountId: "2150-stock-interim",
  cogsAccountId: "5100-cogs",
  inventoryLossAccountId: "5200-inv-loss",
};

function makeBaseLocations(): readonly StockLocation[] {
  let locations: readonly StockLocation[] = [];
  for (const loc of [
    { id: "loc-vendor", code: "VEND", name: "Vendors", type: "vendor" as const },
    { id: "loc-wh", code: "WH-1", name: "Main WH", type: "internal" as const, warehouseId: "wh-1" },
    { id: "loc-cust", code: "CUST", name: "Customers", type: "customer" as const },
    { id: "loc-loss", code: "LOSS", name: "Shrinkage", type: "inventory_loss" as const },
  ]) {
    locations = registerLocation(locations, {
      ...loc,
      tenantId: TENANT,
      companyId: COMPANY,
      isActive: true,
    });
  }
  return locations;
}

describe("I-INV2-01: AVCO Moving-Average Zero-Drift Valuation", () => {
  it("pools moving-average cost accurately and drains Inventory Asset to exact 0n", () => {
    let state: InventoryState = {
      products: registerProduct([], {
        id: "p-avco",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "AVCO-1",
        name: "AVCO Steel",
        uom: "unit",
        tracking: "none",
        costingMethod: "avco",
        isActive: true,
      }),
      locations: makeBaseLocations(),
      moves: [],
      reservations: [],
      valuationLayers: [],
    };
    const entries: JournalEntry[] = [];

    // Receipt 1: 10 @ $10.00 = $100.00
    const r1 = postStockMoveWithValuation(
      state,
      {
        id: "m1",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-avco",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh",
        quantity: toDecimalString("10"),
        moveDate: "2026-04-01",
      },
      {
        unitCost: createMoney(1000n, USD, 2),
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "je1",
        layerId: "l1",
      },
    );
    state = r1.state;
    entries.push(r1.entry!);

    // Receipt 2: 10 @ $20.00 = $200.00 -> Pool: 20 units, $300.00 (avg $15.00)
    const r2 = postStockMoveWithValuation(
      state,
      {
        id: "m2",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-avco",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh",
        quantity: toDecimalString("10"),
        moveDate: "2026-04-02",
      },
      {
        unitCost: createMoney(2000n, USD, 2),
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "je2",
        layerId: "l2",
      },
    );
    state = r2.state;
    entries.push(r2.entry!);
    expect(state.valuationLayers).toHaveLength(1);
    expect(state.valuationLayers[0]?.remainingQty).toBe("20");
    expect(state.valuationLayers[0]?.remainingValue?.minorUnits).toBe(30_000n);
    expect(state.valuationLayers[0]?.unitCost.minorUnits).toBe(1500n);

    // Issue 5 -> COGS = $75.00 (7500n)
    const o1 = postStockMoveWithValuation(
      state,
      {
        id: "m3",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-avco",
        sourceLocationId: "loc-wh",
        destLocationId: "loc-cust",
        quantity: toDecimalString("5"),
        moveDate: "2026-04-03",
      },
      {
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "je3",
      },
    );
    state = o1.state;
    entries.push(o1.entry!);
    expect(o1.valuationAmount?.minorUnits).toBe(7500n);

    // Issue remaining 15 -> drains exact $225.00 (22500n)
    const o2 = postStockMoveWithValuation(
      state,
      {
        id: "m4",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-avco",
        sourceLocationId: "loc-wh",
        destLocationId: "loc-cust",
        quantity: toDecimalString("15"),
        moveDate: "2026-04-04",
      },
      {
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "je4",
      },
    );
    state = o2.state;
    entries.push(o2.entry!);
    expect(o2.valuationAmount?.minorUnits).toBe(22_500n);
    expect(state.valuationLayers).toHaveLength(0);

    const tb = computeTrialBalance(entries);
    expect(tb.isBalanced).toBe(true);
    const invAsset = tb.accounts.find((a) => a.accountId === "1400-inventory");
    expect(invAsset?.netDebitMinusCredit).toBe(0n);

    // Currency mismatch rejected
    const rIdr = postStockMoveWithValuation(
      state,
      {
        id: "m-idr",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-avco",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh",
        quantity: toDecimalString("2"),
        moveDate: "2026-04-05",
      },
      {
        unitCost: createMoney(10_000n, IDR, 0),
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "je-idr",
        layerId: "l-idr",
      },
    );
    expect(() =>
      postStockMoveWithValuation(
        rIdr.state,
        {
          id: "m-usd-mix",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "p-avco",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh",
          quantity: toDecimalString("1"),
          moveDate: "2026-04-06",
        },
        {
          unitCost: createMoney(100n, USD, 2),
          accounts: ACCOUNTS_NO_PPV,
          periods: OPEN_PERIODS,
          entryId: "je-mix",
          layerId: "l-mix",
        },
      ),
    ).toThrow(CurrencyMismatchError);
  });

  it("satisfies zero-drift conservation across 1,000 randomized AVCO inbound/outbound sequences", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            qty: fc.integer({ min: 1, max: 50 }),
            price: fc.integer({ min: 100, max: 10_000 }),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        fc.array(fc.integer({ min: 1, max: 20 }), { minLength: 1, maxLength: 4 }),
        (receipts, issues) => {
          let state: InventoryState = {
            products: registerProduct([], {
              id: "p-fuzz",
              tenantId: TENANT,
              companyId: COMPANY,
              sku: "FUZZ-1",
              name: "Fuzz Item",
              uom: "unit",
              tracking: "none",
              costingMethod: "avco",
              isActive: true,
            }),
            locations: makeBaseLocations(),
            moves: [],
            reservations: [],
            valuationLayers: [],
          };
          const entries: JournalEntry[] = [];
          let onHand = 0;
          let seq = 0;

          for (const rec of receipts) {
            seq += 1;
            const res = postStockMoveWithValuation(
              state,
              {
                id: `mr-${seq}`,
                tenantId: TENANT,
                companyId: COMPANY,
                productId: "p-fuzz",
                sourceLocationId: "loc-vendor",
                destLocationId: "loc-wh",
                quantity: toDecimalString(String(rec.qty)),
                moveDate: "2026-04-01",
              },
              {
                unitCost: createMoney(BigInt(rec.price), USD, 2),
                accounts: ACCOUNTS_NO_PPV,
                periods: OPEN_PERIODS,
                entryId: `jer-${seq}`,
                layerId: `lr-${seq}`,
              },
            );
            state = res.state;
            entries.push(res.entry!);
            onHand += rec.qty;
          }

          for (const iss of issues) {
            const actual = Math.min(iss, onHand);
            if (actual <= 0) {
              continue;
            }
            seq += 1;
            const res = postStockMoveWithValuation(
              state,
              {
                id: `mi-${seq}`,
                tenantId: TENANT,
                companyId: COMPANY,
                productId: "p-fuzz",
                sourceLocationId: "loc-wh",
                destLocationId: "loc-cust",
                quantity: toDecimalString(String(actual)),
                moveDate: "2026-04-02",
              },
              {
                accounts: ACCOUNTS_NO_PPV,
                periods: OPEN_PERIODS,
                entryId: `jei-${seq}`,
              },
            );
            state = res.state;
            entries.push(res.entry!);
            onHand -= actual;
          }

          // Final drain of any remaining stock
          if (onHand > 0) {
            seq += 1;
            const drain = postStockMoveWithValuation(
              state,
              {
                id: `md-${seq}`,
                tenantId: TENANT,
                companyId: COMPANY,
                productId: "p-fuzz",
                sourceLocationId: "loc-wh",
                destLocationId: "loc-cust",
                quantity: toDecimalString(String(onHand)),
                moveDate: "2026-04-03",
              },
              {
                accounts: ACCOUNTS_NO_PPV,
                periods: OPEN_PERIODS,
                entryId: `jed-${seq}`,
              },
            );
            state = drain.state;
            entries.push(drain.entry!);
          }

          expect(state.valuationLayers).toHaveLength(0);
          const tb = computeTrialBalance(entries);
          expect(tb.isBalanced).toBe(true);
          const invAsset = tb.accounts.find((a) => a.accountId === "1400-inventory");
          expect(invAsset?.netDebitMinusCredit).toBe(0n);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-INV2-02: Standard Cost + PPV & Revaluation", () => {
  it("balances favorable/unfavorable PPV across 1,000 randomized receipts and aligns Stock Interim to actual cost", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 500, max: 5000 }),
        fc.integer({ min: 1, max: 40 }),
        fc.integer({ min: 100, max: 8000 }),
        (stdMinor, qty, actualMinor) => {
          const state: InventoryState = {
            products: registerProduct([], {
              id: "p-std",
              tenantId: TENANT,
              companyId: COMPANY,
              sku: "STD-1",
              name: "Standard Part",
              uom: "unit",
              tracking: "none",
              costingMethod: "standard",
              standardCost: createMoney(BigInt(stdMinor), USD, 2),
              isActive: true,
            }),
            locations: makeBaseLocations(),
            moves: [],
            reservations: [],
            valuationLayers: [],
          };

          const r = postStockMoveWithValuation(
            state,
            {
              id: "m-std-1",
              tenantId: TENANT,
              companyId: COMPANY,
              productId: "p-std",
              sourceLocationId: "loc-vendor",
              destLocationId: "loc-wh",
              quantity: toDecimalString(String(qty)),
              moveDate: "2026-04-01",
            },
            {
              unitCost: createMoney(BigInt(actualMinor), USD, 2),
              accounts: ACCOUNTS_WITH_PPV,
              periods: OPEN_PERIODS,
              entryId: "je-std-1",
              layerId: "l-std-1",
            },
          );

          const tb = computeTrialBalance([r.entry!]);
          expect(tb.isBalanced).toBe(true);
          const expectedLines = stdMinor === actualMinor ? 2 : 3;
          expect(r.entry!.lines).toHaveLength(expectedLines);

          const interim = tb.accounts.find((a) => a.accountId === "2150-stock-interim");
          const expectedActual = BigInt(qty) * BigInt(actualMinor);
          const expectedStd = BigInt(qty) * BigInt(stdMinor);
          expect(interim?.creditTotal).toBe(expectedActual);

          const invAsset = tb.accounts.find((a) => a.accountId === "1400-inventory");
          expect(invAsset?.debitTotal).toBe(expectedStd);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("handles PPV account requirement, write-up/write-down/zero-delta/zero-on-hand revaluations, and closed periods", () => {
    let state: InventoryState = {
      products: registerProduct([], {
        id: "p-std",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "STD-REV",
        name: "Standard Widget",
        uom: "unit",
        tracking: "none",
        costingMethod: "standard",
        standardCost: createMoney(1000n, USD, 2), // $10.00
        isActive: true,
      }),
      locations: makeBaseLocations(),
      moves: [],
      reservations: [],
      valuationLayers: [],
    };

    // Missing PPV account when variance != 0 must fail closed
    expect(() =>
      postStockMoveWithValuation(
        state,
        {
          id: "m-no-ppv",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "p-std",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh",
          quantity: toDecimalString("5"),
          moveDate: "2026-04-01",
        },
        {
          unitCost: createMoney(1200n, USD, 2),
          accounts: ACCOUNTS_NO_PPV,
          periods: OPEN_PERIODS,
          entryId: "je-no-ppv",
          layerId: "l-no-ppv",
        },
      ),
    ).toThrow(StockMoveError);

    // Zero on-hand revaluation updates standardCost with no GL entry
    const revZero = revalueStandardCost(state, TENANT, COMPANY, "p-std", {
      newStandardCost: createMoney(1100n, USD, 2),
      revaluationDate: "2026-04-01",
      accounts: ACCOUNTS_WITH_PPV,
      periods: OPEN_PERIODS,
      entryId: "je-rev-0",
      layerId: "l-rev-0",
    });
    expect(revZero.entry).toBeUndefined();
    expect(revZero.deltaMinorUnits).toBe(0n);
    state = revZero.state;

    // Receive 10 units at actual $12.00 vs standard $11.00
    const rec = postStockMoveWithValuation(
      state,
      {
        id: "m-rec",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-std",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh",
        quantity: toDecimalString("10"),
        moveDate: "2026-04-02",
      },
      {
        unitCost: createMoney(1200n, USD, 2),
        accounts: ACCOUNTS_WITH_PPV,
        periods: OPEN_PERIODS,
        entryId: "je-rec",
        layerId: "l-rec",
      },
    );
    state = rec.state;
    const entries: JournalEntry[] = [rec.entry!];

    // Closed period rejected
    expect(() =>
      revalueStandardCost(state, TENANT, COMPANY, "p-std", {
        newStandardCost: createMoney(1500n, USD, 2),
        revaluationDate: "2026-01-15",
        accounts: ACCOUNTS_WITH_PPV,
        periods: CLOSED_PERIODS,
        entryId: "je-rev-closed",
        layerId: "l-rev-closed",
      }),
    ).toThrow(PeriodClosedError);

    // Write-up $11.00 -> $15.00 (+$40.00 = +4000n)
    const revUp = revalueStandardCost(state, TENANT, COMPANY, "p-std", {
      newStandardCost: createMoney(1500n, USD, 2),
      revaluationDate: "2026-04-03",
      accounts: ACCOUNTS_WITH_PPV,
      periods: OPEN_PERIODS,
      entryId: "je-rev-up",
      layerId: "l-rev-up",
    });
    expect(revUp.deltaMinorUnits).toBe(4000n);
    state = revUp.state;
    entries.push(revUp.entry!);
    expect(revUp.entry!.entryDate).toBe("2026-04-03");

    // Write-down $15.00 -> $9.00 (-$60.00 = -6000n)
    const revDown = revalueStandardCost(state, TENANT, COMPANY, "p-std", {
      newStandardCost: createMoney(900n, USD, 2),
      revaluationDate: "2026-04-04",
      accounts: ACCOUNTS_WITH_PPV,
      periods: OPEN_PERIODS,
      entryId: "je-rev-down",
      layerId: "l-rev-down",
    });
    expect(revDown.deltaMinorUnits).toBe(-6000n);
    state = revDown.state;
    entries.push(revDown.entry!);
    expect(revDown.entry!.entryDate).toBe("2026-04-04");

    // Zero delta produces no GL entry
    const revSame = revalueStandardCost(state, TENANT, COMPANY, "p-std", {
      newStandardCost: createMoney(900n, USD, 2),
      revaluationDate: "2026-04-05",
      accounts: ACCOUNTS_WITH_PPV,
      periods: OPEN_PERIODS,
      entryId: "je-rev-same",
      layerId: "l-rev-same",
    });
    expect(revSame.entry).toBeUndefined();

    // Issue all 10 units -> clears Inventory Asset to 0
    const issue = postStockMoveWithValuation(
      revSame.state,
      {
        id: "m-out",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-std",
        sourceLocationId: "loc-wh",
        destLocationId: "loc-cust",
        quantity: toDecimalString("10"),
        moveDate: "2026-04-06",
      },
      {
        accounts: ACCOUNTS_WITH_PPV,
        periods: OPEN_PERIODS,
        entryId: "je-out",
      },
    );
    entries.push(issue.entry!);
    expect(issue.valuationAmount?.minorUnits).toBe(9000n);
    expect(issue.entry!.entryDate).toBe("2026-04-06");

    // Over-issue rejected
    expect(() =>
      postStockMoveWithValuation(
        issue.state,
        {
          id: "m-over",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "p-std",
          sourceLocationId: "loc-wh",
          destLocationId: "loc-cust",
          quantity: toDecimalString("1"),
          moveDate: "2026-04-07",
        },
        {
          accounts: ACCOUNTS_WITH_PPV,
          periods: OPEN_PERIODS,
          entryId: "je-over",
        },
      ),
    ).toThrow(InsufficientStockError);

    const tb = computeTrialBalance(entries);
    expect(tb.isBalanced).toBe(true);
    expect(tb.accounts.find((a) => a.accountId === "1400-inventory")?.netDebitMinusCredit).toBe(0n);
  });
});

describe("I-INV2-03: Lean 1-Step Warehouse Provisioning", () => {
  it("provisions WH root + WH/Stock hierarchy and supports manual child Zone/Bin attachment", () => {
    const res = createWarehouse([], [], {
      id: "wh-sby",
      tenantId: TENANT,
      companyId: COMPANY,
      code: "WH-SBY",
      name: "Surabaya Warehouse",
    });

    expect(res.warehouse.rootLocationId).toBe("loc-wh-sby-root");
    expect(res.warehouse.stockLocationId).toBe("loc-wh-sby-stock");
    expect(res.locations).toHaveLength(2);

    // Reject duplicate id & code
    expect(() =>
      createWarehouse(res.locations, res.warehouses, {
        id: "wh-sby",
        tenantId: TENANT,
        companyId: COMPANY,
        code: "WH-NEW",
        name: "Duplicate ID",
      }),
    ).toThrow(WarehouseError);

    expect(() =>
      createWarehouse(res.locations, res.warehouses, {
        id: "wh-other",
        tenantId: TENANT,
        companyId: COMPANY,
        code: "WH-SBY",
        name: "Duplicate Code",
      }),
    ).toThrow(WarehouseError);

    // Manual Zone/Bin child underneath WH/Stock works seamlessly via Slice 1 registerLocation
    const withBin = registerLocation(res.locations, {
      id: "loc-wh-sby-bin1",
      tenantId: TENANT,
      companyId: COMPANY,
      code: "WH-SBY/Stock/A1",
      name: "Aisle A Bin 1",
      type: "internal",
      warehouseId: res.warehouse.id,
      parentLocationId: res.warehouse.stockLocationId,
      isActive: true,
    });
    const hierarchy = resolveLocationHierarchy(withBin, TENANT, COMPANY, "loc-wh-sby-bin1");
    expect(hierarchy.map((l) => l.code)).toEqual([
      "WH-SBY/Stock/A1",
      "WH-SBY/Stock",
      "WH-SBY",
    ]);

    const _unused: readonly Warehouse[] = res.warehouses;
    expect(_unused).toHaveLength(1);
  });
});

describe("I-INV2-04: Min/Max Reorder Rules & SAVEPOINT Replenishment Staging", () => {
  it("computes exact multipleQty ceil replenishment across 1,000 randomized scenarios", () => {
    const baseState: InventoryState = {
      products: registerProduct([], {
        id: "p-rr",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "RR-1",
        name: "Bolt Box",
        uom: "box",
        tracking: "none",
        costingMethod: "fifo",
        isActive: true,
      }),
      locations: makeBaseLocations(),
      moves: [],
      reservations: [],
      valuationLayers: [],
    };

    fc.assert(
      fc.property(
        fc.integer({ min: 5, max: 50 }),
        fc.integer({ min: 0, max: 50 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 0, max: 60 }),
        (minQty, extraMax, multipleQty, incomingQty) => {
          const maxQty = minQty + extraMax;
          const rules = registerReorderRule(baseState, [], {
            id: "rr-fuzz",
            tenantId: TENANT,
            companyId: COMPANY,
            productId: "p-rr",
            locationId: "loc-wh",
            minQty: toDecimalString(String(minQty)),
            maxQty: toDecimalString(String(maxQty)),
            multipleQty: toDecimalString(String(multipleQty)),
            preferredVendorPartyId: "party-vendor-1",
            isActive: true,
          });

          const suggestions = evaluateReorderRules(baseState, rules, TENANT, COMPANY, {
            "p-rr::loc-wh": toDecimalString(String(incomingQty)),
          });

          if (incomingQty >= minQty) {
            expect(suggestions).toHaveLength(0);
          } else {
            expect(suggestions).toHaveLength(1);
            const expectedShortfall = new Decimal(maxQty - incomingQty);
            const expectedQty = expectedShortfall
              .div(multipleQty)
              .ceil()
              .mul(multipleQty);
            expect(suggestions[0]?.suggestedQty).toBe(expectedQty.toString());
            expect(suggestions[0]?.preferredVendorPartyId).toBe("party-vendor-1");
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("rejects invalid rules and stages SAVEPOINT replenishment proposals with epistemic colors", () => {
    const baseState: InventoryState = {
      products: registerProduct([], {
        id: "p-rr",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "RR-2",
        name: "Sensor Pack",
        uom: "pack",
        tracking: "none",
        costingMethod: "fifo",
        isActive: true,
      }),
      locations: makeBaseLocations(),
      moves: [],
      reservations: [],
      valuationLayers: [],
    };

    const badRule: ReorderRule = {
      id: "rr-bad",
      tenantId: TENANT,
      companyId: COMPANY,
      productId: "p-rr",
      locationId: "loc-wh",
      minQty: toDecimalString("20"),
      maxQty: toDecimalString("10"),
      isActive: true,
    };
    expect(() => registerReorderRule(baseState, [], badRule)).toThrow(ReorderRuleError);

    const rules = registerReorderRule(baseState, [], {
      id: "rr-ok",
      tenantId: TENANT,
      companyId: COMPANY,
      productId: "p-rr",
      locationId: "loc-wh",
      minQty: toDecimalString("10"),
      maxQty: toDecimalString("25"),
      multipleQty: toDecimalString("10"),
      isActive: true,
    });

    const [suggestion] = evaluateReorderRules(baseState, rules, TENANT, COMPANY);
    expect(suggestion?.suggestedQty).toBe("30");

    const copilot = stageReplenishmentProposal(suggestion!, "copilot", "agent-purchasing");
    expect(copilot.rolledBack).toBe(true);
    expect(copilot.state.approved).toBe(false);
    expect(copilot.proposal.after.approved).toBe(true);
    expect(copilot.proposal.epistemicState).toBe("zenith_indigo");

    const auto = stageReplenishmentProposal(suggestion!, "autopilot", "agent-purchasing");
    expect(auto.rolledBack).toBe(false);
    expect(auto.state.approved).toBe(true);
    expect(auto.proposal.epistemicState).toBe("ozeno_jade");
  });
});

describe("Adversarial Hardening Regressions", () => {
  it("fails closed when splitting a 1-minor-unit pool across a partial outbound issue while allowing full drain", () => {
    const state: InventoryState = {
      products: registerProduct([], {
        id: "p-penny",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "PENNY-1",
        name: "Micro Screw",
        uom: "unit",
        tracking: "none",
        costingMethod: "avco",
        isActive: true,
      }),
      locations: makeBaseLocations(),
      moves: [],
      reservations: [],
      valuationLayers: [],
    };

    const rec = postStockMoveWithValuation(
      state,
      {
        id: "m-p-in",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-penny",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh",
        quantity: toDecimalString("2"),
        moveDate: "2026-04-01",
      },
      {
        unitCost: createMoney(1n, USD, 2),
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "je-p-in",
        layerId: "l-p-in",
      },
    );
    // Construct a 1n totalValMinor pool across 2 units
    const oneCentPool: InventoryState = {
      ...rec.state,
      valuationLayers: [
        {
          ...rec.state.valuationLayers[0]!,
          remainingValue: createMoney(1n, USD, 2),
          unitCost: createMoney(1n, USD, 2),
        },
      ],
    };

    expect(() =>
      postStockMoveWithValuation(
        oneCentPool,
        {
          id: "m-p-part",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "p-penny",
          sourceLocationId: "loc-wh",
          destLocationId: "loc-cust",
          quantity: toDecimalString("1"),
          moveDate: "2026-04-02",
        },
        {
          accounts: ACCOUNTS_NO_PPV,
          periods: OPEN_PERIODS,
          entryId: "je-p-part",
        },
      ),
    ).toThrow(StockMoveError);

    const fullDrain = postStockMoveWithValuation(
      oneCentPool,
      {
        id: "m-p-full",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-penny",
        sourceLocationId: "loc-wh",
        destLocationId: "loc-cust",
        quantity: toDecimalString("2"),
        moveDate: "2026-04-02",
      },
      {
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "je-p-full",
      },
    );
    expect(fullDrain.valuationAmount?.minorUnits).toBe(1n);
    expect(fullDrain.state.valuationLayers).toHaveLength(0);
  });

  it("preserves original valuation layer id and receivedDate on zero-delta revalueStandardCost", () => {
    let state: InventoryState = {
      products: registerProduct([], {
        id: "p-std-z",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "STD-ZERO",
        name: "Zero Delta Part",
        uom: "unit",
        tracking: "none",
        costingMethod: "standard",
        standardCost: createMoney(1000n, USD, 2),
        isActive: true,
      }),
      locations: makeBaseLocations(),
      moves: [],
      reservations: [],
      valuationLayers: [],
    };
    const rec = postStockMoveWithValuation(
      state,
      {
        id: "m-z-in",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-std-z",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh",
        quantity: toDecimalString("5"),
        moveDate: "2026-04-01",
      },
      {
        unitCost: createMoney(1000n, USD, 2),
        accounts: ACCOUNTS_WITH_PPV,
        periods: OPEN_PERIODS,
        entryId: "je-z-in",
        layerId: "layer-orig-id",
      },
    );
    state = rec.state;

    // Even reusing layer-orig-id succeeds with zero delta because layer is preserved untouched
    const rev = revalueStandardCost(state, TENANT, COMPANY, "p-std-z", {
      newStandardCost: createMoney(1000n, USD, 2),
      revaluationDate: "2026-05-01",
      accounts: ACCOUNTS_WITH_PPV,
      periods: OPEN_PERIODS,
      entryId: "je-z-rev",
      layerId: "layer-orig-id",
    });
    expect(rev.entry).toBeUndefined();
    expect(rev.deltaMinorUnits).toBe(0n);
    expect(rev.state.valuationLayers[0]?.id).toBe("layer-orig-id");
    expect(rev.state.valuationLayers[0]?.receivedDate).toBe("2026-04-01");
  });

  it("handles fractional quantities cleanly in AVCO and Standard Cost + PPV with zero penny drift", () => {
    let avcoState: InventoryState = {
      products: registerProduct([], {
        id: "p-avco-frac",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "AVCO-FRAC",
        name: "Liquid Resin",
        uom: "liter",
        tracking: "none",
        costingMethod: "avco",
        isActive: true,
      }),
      locations: makeBaseLocations(),
      moves: [],
      reservations: [],
      valuationLayers: [],
    };
    const avcoEntries: JournalEntry[] = [];
    const r1 = postStockMoveWithValuation(
      avcoState,
      {
        id: "mf-1",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-avco-frac",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh",
        quantity: toDecimalString("0.333333"),
        moveDate: "2026-04-01",
      },
      {
        unitCost: createMoney(1000n, USD, 2),
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "jef-1",
        layerId: "lf-1",
      },
    );
    avcoState = r1.state;
    avcoEntries.push(r1.entry!);
    const r2 = postStockMoveWithValuation(
      avcoState,
      {
        id: "mf-2",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-avco-frac",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh",
        quantity: toDecimalString("0.666667"),
        moveDate: "2026-04-02",
      },
      {
        unitCost: createMoney(1500n, USD, 2),
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "jef-2",
        layerId: "lf-2",
      },
    );
    avcoState = r2.state;
    avcoEntries.push(r2.entry!);
    const o1 = postStockMoveWithValuation(
      avcoState,
      {
        id: "mf-3",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-avco-frac",
        sourceLocationId: "loc-wh",
        destLocationId: "loc-cust",
        quantity: toDecimalString("0.25"),
        moveDate: "2026-04-03",
      },
      {
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "jef-3",
      },
    );
    avcoState = o1.state;
    avcoEntries.push(o1.entry!);
    const o2 = postStockMoveWithValuation(
      avcoState,
      {
        id: "mf-4",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-avco-frac",
        sourceLocationId: "loc-wh",
        destLocationId: "loc-cust",
        quantity: toDecimalString("0.75"),
        moveDate: "2026-04-04",
      },
      {
        accounts: ACCOUNTS_NO_PPV,
        periods: OPEN_PERIODS,
        entryId: "jef-4",
      },
    );
    avcoEntries.push(o2.entry!);
    expect(o2.state.valuationLayers).toHaveLength(0);
    const avcoTb = computeTrialBalance(avcoEntries);
    expect(avcoTb.isBalanced).toBe(true);
    expect(avcoTb.accounts.find((a) => a.accountId === "1400-inventory")?.netDebitMinusCredit).toBe(0n);

    // Fractional Standard Cost + PPV
    let stdState: InventoryState = {
      products: registerProduct([], {
        id: "p-std-frac",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "STD-FRAC",
        name: "Copper Wire",
        uom: "kg",
        tracking: "none",
        costingMethod: "standard",
        standardCost: createMoney(1000n, USD, 2),
        isActive: true,
      }),
      locations: makeBaseLocations(),
      moves: [],
      reservations: [],
      valuationLayers: [],
    };
    const sr1 = postStockMoveWithValuation(
      stdState,
      {
        id: "ms-1",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-std-frac",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh",
        quantity: toDecimalString("1.5"),
        moveDate: "2026-04-01",
      },
      {
        unitCost: createMoney(1100n, USD, 2),
        accounts: ACCOUNTS_WITH_PPV,
        periods: OPEN_PERIODS,
        entryId: "jes-1",
        layerId: "ls-1",
      },
    );
    const so1 = postStockMoveWithValuation(
      sr1.state,
      {
        id: "ms-2",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-std-frac",
        sourceLocationId: "loc-wh",
        destLocationId: "loc-cust",
        quantity: toDecimalString("0.5"),
        moveDate: "2026-04-02",
      },
      {
        accounts: ACCOUNTS_WITH_PPV,
        periods: OPEN_PERIODS,
        entryId: "jes-2",
      },
    );
    const so2 = postStockMoveWithValuation(
      so1.state,
      {
        id: "ms-3",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "p-std-frac",
        sourceLocationId: "loc-wh",
        destLocationId: "loc-cust",
        quantity: toDecimalString("1"),
        moveDate: "2026-04-03",
      },
      {
        accounts: ACCOUNTS_WITH_PPV,
        periods: OPEN_PERIODS,
        entryId: "jes-3",
      },
    );
    const stdTb = computeTrialBalance([sr1.entry!, so1.entry!, so2.entry!]);
    expect(stdTb.isBalanced).toBe(true);
    expect(stdTb.accounts.find((a) => a.accountId === "1400-inventory")?.netDebitMinusCredit).toBe(0n);
  });

  it("enforces multi-tenant isolation, skips inactive entities in evaluateReorderRules, and rejects blank vendor on stageReplenishmentProposal", () => {
    const wh1 = createWarehouse([], [], {
      id: "wh-shared",
      tenantId: TENANT,
      companyId: COMPANY,
      code: "WH-MAIN",
      name: "Tenant A Main",
    });
    // Same code allowed in a different tenant
    const wh2 = createWarehouse(wh1.locations, wh1.warehouses, {
      id: "wh-shared",
      tenantId: "tenant-other",
      companyId: "company-other",
      code: "WH-MAIN",
      name: "Tenant B Main",
    });
    expect(wh2.warehouses).toHaveLength(2);

    // Pre-existing location code collision in same tenant fails closed
    expect(() =>
      createWarehouse(wh1.locations, [], {
        id: "wh-dup-loc",
        tenantId: TENANT,
        companyId: COMPANY,
        code: "WH-MAIN",
        name: "Colliding Code",
      }),
    ).toThrow(LocationError);

    // Inactive product / location skipped by evaluateReorderRules
    const activeState: InventoryState = {
      products: registerProduct([], {
        id: "p-active",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "ACT-1",
        name: "Active Item",
        uom: "unit",
        tracking: "none",
        costingMethod: "fifo",
        isActive: true,
      }),
      locations: makeBaseLocations(),
      moves: [],
      reservations: [],
      valuationLayers: [],
    };
    const rules = registerReorderRule(activeState, [], {
      id: "  rr-trim  ",
      tenantId: TENANT,
      companyId: COMPANY,
      productId: "p-active",
      locationId: "loc-wh",
      minQty: toDecimalString("5"),
      maxQty: toDecimalString("10"),
      isActive: true,
    });
    expect(rules[0]?.id).toBe("rr-trim");

    // Different tenant gets zero suggestions
    expect(evaluateReorderRules(activeState, rules, "tenant-other", "company-other")).toHaveLength(0);

    // Deactivated product produces zero suggestions
    const inactiveProdState: InventoryState = {
      ...activeState,
      products: [{ ...activeState.products[0]!, isActive: false }],
    };
    expect(evaluateReorderRules(inactiveProdState, rules, TENANT, COMPANY)).toHaveLength(0);

    // Deactivated location produces zero suggestions
    const inactiveLocState: InventoryState = {
      ...activeState,
      locations: activeState.locations.map((l) =>
        l.id === "loc-wh" ? { ...l, isActive: false } : l,
      ),
    };
    expect(evaluateReorderRules(inactiveLocState, rules, TENANT, COMPANY)).toHaveLength(0);

    // Whitespace-only preferredVendorPartyId rejected in stageReplenishmentProposal
    expect(() =>
      stageReplenishmentProposal(
        {
          ruleId: "rr-trim",
          productId: "p-active",
          locationId: "loc-wh",
          availableQty: toDecimalString("0"),
          incomingQty: toDecimalString("0"),
          projectedQty: toDecimalString("0"),
          suggestedQty: toDecimalString("10"),
          preferredVendorPartyId: "   ",
        },
        "copilot",
        "agent-purchasing",
      ),
    ).toThrow(ReorderRuleError);
  });
});
