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
  PeriodClosedError,
  type FiscalPeriod,
} from "@ozeno/accounting";
import {
  computeOnHandQuantity,
  computeStockAvailability,
  InsufficientStockError,
  INVENTORY_ZENBLOCK,
  LocationError,
  lookupProductByBarcode,
  postStockMoveWithValuation,
  ProductError,
  registerLocation,
  registerProduct,
  releaseReservation,
  reserveStock,
  resolveLocationHierarchy,
  StockMoveError,
  type InventoryState,
  type InventoryValuationAccounts,
  type Product,
  type StockLocation,
} from "../src/index.js";

const TENANT = "tenant-inv";
const COMPANY = "company-wh";
const USD = "USD" as CurrencyCode;

const OPEN_PERIODS: readonly FiscalPeriod[] = [
  { id: "fy2026", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
];

const CLOSED_PERIODS: readonly FiscalPeriod[] = [
  { id: "fy2026-jan", startDate: "2026-01-01", endDate: "2026-01-31", status: "closed" },
  { id: "fy2026-rest", startDate: "2026-02-01", endDate: "2026-12-31", status: "open" },
];

const VALUATION_ACCOUNTS: InventoryValuationAccounts = {
  inventoryAssetAccountId: "1400-inventory",
  stockInterimAccountId: "2150-stock-interim",
  cogsAccountId: "5100-cogs",
  inventoryLossAccountId: "5200-inv-loss",
};

function makeBaseState(): InventoryState {
  const products = registerProduct(
    registerProduct([], {
      id: "prod-widget",
      tenantId: TENANT,
      companyId: COMPANY,
      sku: "WDG-001",
      name: "Precision Widget",
      uom: "unit",
      tracking: "none",
      costingMethod: "fifo",
      barcode: "8991234567890",
      isActive: true,
    }),
    {
      id: "prod-serial",
      tenantId: TENANT,
      companyId: COMPANY,
      sku: "SER-001",
      name: "Serialized Sensor",
      uom: "unit",
      tracking: "serial",
      costingMethod: "fifo",
      barcode: "8990000000001",
      isActive: true,
    },
  );

  let locations: readonly StockLocation[] = [];
  for (const loc of [
    { id: "loc-vendor", code: "VEND", name: "Vendors", type: "vendor" as const },
    { id: "loc-wh-a", code: "WH-A", name: "Warehouse A", type: "internal" as const, warehouseId: "wh-jkt" },
    { id: "loc-wh-a-bin1", code: "WH-A/BIN-1", name: "Bin 1", type: "internal" as const, warehouseId: "wh-jkt", parentLocationId: "loc-wh-a" },
    { id: "loc-wh-b", code: "WH-B", name: "Warehouse B", type: "internal" as const, warehouseId: "wh-sby" },
    { id: "loc-transit", code: "TRANSIT", name: "Inter-WH Transit", type: "transit" as const },
    { id: "loc-cust", code: "CUST", name: "Customers", type: "customer" as const },
    { id: "loc-loss", code: "LOSS", name: "Inventory Loss", type: "inventory_loss" as const },
  ]) {
    locations = registerLocation(locations, {
      ...loc,
      tenantId: TENANT,
      companyId: COMPANY,
      isActive: true,
    });
  }

  return {
    products,
    locations,
    moves: [],
    reservations: [],
    valuationLayers: [],
  };
}

describe("I-INV-01: Product Catalog & Mobile Barcode Lookup", () => {
  it("enforces unique sku/barcode per tenant+company and resolves mobile barcode scans", () => {
    const p1: Product = {
      id: "p-1",
      tenantId: TENANT,
      companyId: COMPANY,
      sku: "SKU-001",
      name: "Widget",
      uom: "unit",
      tracking: "none",
      costingMethod: "fifo",
      barcode: "8991234567890",
      isActive: true,
    };

    const list1 = registerProduct([], p1);
    expect(lookupProductByBarcode(list1, TENANT, COMPANY, "8991234567890")?.id).toBe("p-1");
    expect(lookupProductByBarcode(list1, "other-tenant", COMPANY, "8991234567890")).toBeUndefined();

    // Duplicate SKU rejected
    expect(() =>
      registerProduct(list1, { ...p1, id: "p-2", barcode: "8999999999999" }),
    ).toThrow(ProductError);

    // Duplicate barcode rejected
    expect(() =>
      registerProduct(list1, { ...p1, id: "p-3", sku: "SKU-002" }),
    ).toThrow(ProductError);

    // Same SKU/barcode in another company allowed
    const list2 = registerProduct(list1, { ...p1, id: "p-4", companyId: "company-branch" });
    expect(list2).toHaveLength(2);
  });
});

describe("I-INV-02: Double-Entry Stock Conservation Law", () => {
  it("conserves global stock sum === 0 across all locations over 1,000 randomized move sequences", () => {
    const base = makeBaseState();

    // Hierarchical resolution: Bin 1 -> Warehouse A
    const locChain = resolveLocationHierarchy(base.locations, TENANT, COMPANY, "loc-wh-a-bin1");
    expect(locChain.map((l) => l.id)).toEqual(["loc-wh-a-bin1", "loc-wh-a"]);

    // Duplicate location code rejected
    expect(() =>
      registerLocation(base.locations, {
        id: "loc-dup",
        tenantId: TENANT,
        companyId: COMPANY,
        code: "WH-A",
        name: "Duplicate",
        type: "internal",
        isActive: true,
      }),
    ).toThrow(LocationError);

    fc.assert(
      fc.property(
        fc.integer({ min: 10, max: 500 }),
        fc.integer({ min: 1, max: 10 }),
        (receivedQty, transferQty) => {
          const r1 = postStockMoveWithValuation(
            base,
            {
              id: "m-in",
              tenantId: TENANT,
              companyId: COMPANY,
              productId: "prod-widget",
              sourceLocationId: "loc-vendor",
              destLocationId: "loc-wh-a",
              quantity: toDecimalString(String(receivedQty)),
              moveDate: "2026-04-01",
            },
            {
              unitCost: createMoney(1000n, USD, 2),
              accounts: VALUATION_ACCOUNTS,
              periods: OPEN_PERIODS,
              entryId: "je-in",
              layerId: "layer-1",
            },
          );

          const r2 = postStockMoveWithValuation(r1.state, {
            id: "m-xfer",
            tenantId: TENANT,
            companyId: COMPANY,
            productId: "prod-widget",
            sourceLocationId: "loc-wh-a",
            destLocationId: "loc-wh-b",
            quantity: toDecimalString(String(transferQty)),
            moveDate: "2026-04-02",
          });
          expect(r2.entry).toBeUndefined();

          const sumAll = ["loc-vendor", "loc-wh-a", "loc-wh-b", "loc-cust", "loc-loss"].reduce(
            (acc, locId) =>
              acc +
              Number(
                computeOnHandQuantity(
                  r2.state.moves,
                  TENANT,
                  COMPANY,
                  "prod-widget",
                  locId,
                ),
              ),
            0,
          );
          expect(sumAll).toBe(0);
          expect(
            computeOnHandQuantity(r2.state.moves, TENANT, COMPANY, "prod-widget", "loc-wh-a"),
          ).toBe(String(receivedQty - transferQty));
          expect(
            computeOnHandQuantity(r2.state.moves, TENANT, COMPANY, "prod-widget", "loc-wh-b"),
          ).toBe(String(transferQty));
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-INV-03: Stock Reservations & Overselling Guard", () => {
  it("prevents reserving or shipping beyond available stock and restores availability on release", () => {
    const base = makeBaseState();
    const { state: s1 } = postStockMoveWithValuation(
      base,
      {
        id: "m-in-1",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh-a",
        quantity: toDecimalString("10"),
        moveDate: "2026-04-01",
      },
      {
        unitCost: createMoney(500n, USD, 2),
        accounts: VALUATION_ACCOUNTS,
        periods: OPEN_PERIODS,
        entryId: "je-in-1",
        layerId: "layer-1",
      },
    );

    const res1 = reserveStock(s1.moves, s1.reservations, {
      id: "res-1",
      tenantId: TENANT,
      companyId: COMPANY,
      productId: "prod-widget",
      locationId: "loc-wh-a",
      quantity: toDecimalString("6"),
      referenceId: "so-100",
    });

    const avail1 = computeStockAvailability(
      s1.moves,
      res1,
      TENANT,
      COMPANY,
      "prod-widget",
      "loc-wh-a",
    );
    expect(avail1.onHand).toBe("10");
    expect(avail1.reserved).toBe("6");
    expect(avail1.available).toBe("4");

    // Attempting to reserve 5 more (only 4 available) must fail
    expect(() =>
      reserveStock(s1.moves, res1, {
        id: "res-2",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        locationId: "loc-wh-a",
        quantity: toDecimalString("5"),
        referenceId: "so-101",
      }),
    ).toThrow(InsufficientStockError);

    // Shipping 5 while 6 are reserved must fail
    expect(() =>
      postStockMoveWithValuation(
        { ...s1, reservations: res1 },
        {
          id: "m-ship-fail",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "prod-widget",
          sourceLocationId: "loc-wh-a",
          destLocationId: "loc-cust",
          quantity: toDecimalString("5"),
          moveDate: "2026-04-02",
        },
        {
          accounts: VALUATION_ACCOUNTS,
          periods: OPEN_PERIODS,
          entryId: "je-ship-fail",
        },
      ),
    ).toThrow(InsufficientStockError);

    // Release reservation restores full 10 available
    const resReleased = releaseReservation(res1, TENANT, COMPANY, "res-1");
    const avail2 = computeStockAvailability(
      s1.moves,
      resReleased,
      TENANT,
      COMPANY,
      "prod-widget",
      "loc-wh-a",
    );
    expect(avail2.available).toBe("10");
  });
});

describe("I-INV-04: Exact FIFO Perpetual Valuation & Balanced GL Entries", () => {
  it("consumes FIFO layers chronologically and balances Inventory Asset & COGS across 1,000 randomized runs", () => {
    const base = makeBaseState();

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 1, max: 50 }),
        fc.bigInt({ min: 100n, max: 50_000n }),
        fc.bigInt({ min: 100n, max: 50_000n }),
        (q1, q2, cost1, cost2) => {
          const in1 = postStockMoveWithValuation(
            base,
            {
              id: "m-in-1",
              tenantId: TENANT,
              companyId: COMPANY,
              productId: "prod-widget",
              sourceLocationId: "loc-vendor",
              destLocationId: "loc-wh-a",
              quantity: toDecimalString(String(q1)),
              moveDate: "2026-04-01",
            },
            {
              unitCost: createMoney(cost1, USD, 2),
              accounts: VALUATION_ACCOUNTS,
              periods: OPEN_PERIODS,
              entryId: "je-in-1",
              layerId: "l-1",
            },
          );
          const in2 = postStockMoveWithValuation(
            in1.state,
            {
              id: "m-in-2",
              tenantId: TENANT,
              companyId: COMPANY,
              productId: "prod-widget",
              sourceLocationId: "loc-vendor",
              destLocationId: "loc-wh-a",
              quantity: toDecimalString(String(q2)),
              moveDate: "2026-04-02",
            },
            {
              unitCost: createMoney(cost2, USD, 2),
              accounts: VALUATION_ACCOUNTS,
              periods: OPEN_PERIODS,
              entryId: "je-in-2",
              layerId: "l-2",
            },
          );

          // Ship all q1 + 1 (if q2 >= 1) => exact FIFO COGS = q1 * cost1 + 1 * cost2
          const shipQty = q1 + 1;
          const out1 = postStockMoveWithValuation(
            in2.state,
            {
              id: "m-out-1",
              tenantId: TENANT,
              companyId: COMPANY,
              productId: "prod-widget",
              sourceLocationId: "loc-wh-a",
              destLocationId: "loc-cust",
              quantity: toDecimalString(String(shipQty)),
              moveDate: "2026-04-05",
            },
            {
              accounts: VALUATION_ACCOUNTS,
              periods: OPEN_PERIODS,
              entryId: "je-out-1",
            },
          );

          const expectedCogs = BigInt(q1) * cost1 + cost2;
          expect(out1.valuationAmount?.minorUnits).toBe(expectedCogs);
          expect(out1.entry).toBeDefined();
          expect(in1.entry!.entryDate).toBe("2026-04-01");
          expect(in2.entry!.entryDate).toBe("2026-04-02");
          expect(out1.entry!.entryDate).toBe("2026-04-05");

          const tb = computeTrialBalance([in1.entry!, in2.entry!, out1.entry!]);
          expect(tb.isBalanced).toBe(true);

          // Remaining inventory asset balance must equal (q2 - 1) * cost2
          const invBal = tb.accounts.find(
            (a) => a.accountId === VALUATION_ACCOUNTS.inventoryAssetAccountId,
          );
          expect(invBal?.netDebitMinusCredit).toBe(BigInt(q2 - 1) * cost2);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-INV-05: Serial/Lot Tracking & Closed Fiscal Period Lock", () => {
  it("enforces serial quantity === 1, mandatory lotNumber, and fail-closed fiscal periods", () => {
    const base = makeBaseState();

    // Serial item without lotNumber fails
    expect(() =>
      postStockMoveWithValuation(
        base,
        {
          id: "m-ser-nolot",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "prod-serial",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh-a",
          quantity: toDecimalString("1"),
          moveDate: "2026-02-10",
        },
        {
          unitCost: createMoney(2000n, USD, 2),
          accounts: VALUATION_ACCOUNTS,
          periods: CLOSED_PERIODS,
          entryId: "je-ser-1",
          layerId: "l-ser-1",
        },
      ),
    ).toThrow(StockMoveError);

    // Serial item with qty !== 1 fails
    expect(() =>
      postStockMoveWithValuation(
        base,
        {
          id: "m-ser-qty2",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "prod-serial",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh-a",
          quantity: toDecimalString("2"),
          moveDate: "2026-02-10",
          lotNumber: "SN-001",
        },
        {
          unitCost: createMoney(2000n, USD, 2),
          accounts: VALUATION_ACCOUNTS,
          periods: CLOSED_PERIODS,
          entryId: "je-ser-2",
          layerId: "l-ser-2",
        },
      ),
    ).toThrow(StockMoveError);

    // Valued move in closed period fails
    expect(() =>
      postStockMoveWithValuation(
        base,
        {
          id: "m-closed",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "prod-serial",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh-a",
          quantity: toDecimalString("1"),
          moveDate: "2026-01-15",
          lotNumber: "SN-001",
        },
        {
          unitCost: createMoney(2000n, USD, 2),
          accounts: VALUATION_ACCOUNTS,
          periods: CLOSED_PERIODS,
          entryId: "je-closed",
          layerId: "l-closed",
        },
      ),
    ).toThrow(PeriodClosedError);
  });
});

describe("I-INV-06: MCP Zenblock", () => {
  it("compiles inventory MCP tools", () => {
    const tools = compileZenblockMcpTools(INVENTORY_ZENBLOCK);
    expect(tools.map((t) => t.name)).toEqual([
      "inventory.query",
      "inventory.simulate",
      "inventory.propose",
      "inventory.audit",
    ]);
  });
});

describe("Adversarial Hardening Regressions", () => {
  it("prevents negative stock on empty transit locations", () => {
    const base = makeBaseState();
    expect(() =>
      postStockMoveWithValuation(base, {
        id: "m-phantom-transit",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        sourceLocationId: "loc-transit",
        destLocationId: "loc-wh-a",
        quantity: toDecimalString("5"),
        moveDate: "2026-04-01",
      }),
    ).toThrow(InsufficientStockError);
  });

  it("never leaves FIFO stock without value, so very cheap stock can always go out", () => {
    for (const unitCost of [1n, 3n]) {
      const move = { tenantId: TENANT, companyId: COMPANY, productId: "prod-widget", moveDate: "2026-04-10" };
      const valuation = { accounts: VALUATION_ACCOUNTS, periods: OPEN_PERIODS };
      let state = postStockMoveWithValuation(
        makeBaseState(),
        { ...move, id: "in", sourceLocationId: "loc-vendor", destLocationId: "loc-wh-a-bin1", quantity: toDecimalString("10") },
        { ...valuation, entryId: "e-in", layerId: "cheap", unitCost: createMoney(unitCost, USD, 2) },
      ).state;
      const ship = (quantity: string, id: string) =>
        postStockMoveWithValuation(
          state,
          { ...move, id, sourceLocationId: "loc-wh-a-bin1", destLocationId: "loc-cust", quantity: toDecimalString(quantity) },
          { ...valuation, entryId: `e-${id}` },
        );
      let shipped = 0;
      for (; shipped < 20; shipped++) {
        try {
          ({ state } = ship("0.5", `out-${shipped}`));
        } catch (err) {
          expect(err).toEqual(new StockMoveError("What is left is worth too little to split, so it can only go out all at once"));
          break;
        }
        expect(state.valuationLayers.every((layer) => layer.remainingValue!.minorUnits > 0n)).toBe(true);
      }
      expect(shipped).toBeGreaterThan(0);
      expect(shipped).toBeLessThan(20);
      const last = ship(String(10 - shipped / 2), "rest");
      expect(last.state.valuationLayers).toEqual([]);
    }
  });

  it("exhausts fractional FIFO layers with zero residual Inventory Asset drift", () => {
    const base = makeBaseState();
    const in1 = postStockMoveWithValuation(
      base,
      {
        id: "m-frac-in",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh-a",
        quantity: toDecimalString("1"),
        moveDate: "2026-04-01",
      },
      {
        unitCost: createMoney(3n, USD, 2),
        accounts: VALUATION_ACCOUNTS,
        periods: OPEN_PERIODS,
        entryId: "je-frac-in",
        layerId: "l-frac-1",
      },
    );

    const out1 = postStockMoveWithValuation(
      in1.state,
      {
        id: "m-frac-out1",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        sourceLocationId: "loc-wh-a",
        destLocationId: "loc-cust",
        quantity: toDecimalString("0.5"),
        moveDate: "2026-04-02",
      },
      {
        accounts: VALUATION_ACCOUNTS,
        periods: OPEN_PERIODS,
        entryId: "je-frac-out1",
      },
    );
    expect(out1.valuationAmount?.minorUnits).toBe(2n);

    const out2 = postStockMoveWithValuation(
      out1.state,
      {
        id: "m-frac-out2",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        sourceLocationId: "loc-wh-a",
        destLocationId: "loc-cust",
        quantity: toDecimalString("0.5"),
        moveDate: "2026-04-03",
      },
      {
        accounts: VALUATION_ACCOUNTS,
        periods: OPEN_PERIODS,
        entryId: "je-frac-out2",
      },
    );
    expect(out2.valuationAmount?.minorUnits).toBe(1n);

    const tb = computeTrialBalance([in1.entry!, out1.entry!, out2.entry!]);
    expect(tb.isBalanced).toBe(true);
    expect(
      tb.accounts.find((a) => a.accountId === VALUATION_ACCOUNTS.inventoryAssetAccountId)
        ?.netDebitMinusCredit,
    ).toBe(0n);
  });

  it("rejects inactive products/locations, duplicate layerId, and consumes FIFO layers chronologically", () => {
    const base = makeBaseState();
    const inactiveProdState: InventoryState = {
      ...base,
      products: registerProduct(base.products, {
        id: "prod-inactive",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "INA-001",
        name: "Inactive",
        uom: "unit",
        tracking: "none",
        costingMethod: "fifo",
        isActive: false,
      }),
      locations: registerLocation(base.locations, {
        id: "loc-inactive",
        tenantId: TENANT,
        companyId: COMPANY,
        code: "WH-OLD",
        name: "Closed Warehouse",
        type: "internal",
        isActive: false,
      }),
    };

    expect(() =>
      postStockMoveWithValuation(
        inactiveProdState,
        {
          id: "m-inact-p",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "prod-inactive",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh-a",
          quantity: toDecimalString("1"),
          moveDate: "2026-04-01",
        },
        {
          unitCost: createMoney(100n, USD, 2),
          accounts: VALUATION_ACCOUNTS,
          periods: OPEN_PERIODS,
          entryId: "je-inact-p",
          layerId: "l-inact-p",
        },
      ),
    ).toThrow(ProductError);

    expect(() =>
      postStockMoveWithValuation(inactiveProdState, {
        id: "m-inact-l",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-inactive",
        quantity: toDecimalString("1"),
        moveDate: "2026-04-01",
      }),
    ).toThrow(LocationError);

    // Out-of-order layers by receivedDate: later date inserted first, earlier date second
    const sLate = postStockMoveWithValuation(
      base,
      {
        id: "m-late",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh-a",
        quantity: toDecimalString("1"),
        moveDate: "2026-04-10",
      },
      {
        unitCost: createMoney(900n, USD, 2),
        accounts: VALUATION_ACCOUNTS,
        periods: OPEN_PERIODS,
        entryId: "je-late",
        layerId: "l-shared",
      },
    );

    // Duplicate layerId rejected
    expect(() =>
      postStockMoveWithValuation(
        sLate.state,
        {
          id: "m-dup-layer",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "prod-widget",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh-a",
          quantity: toDecimalString("1"),
          moveDate: "2026-04-05",
        },
        {
          unitCost: createMoney(400n, USD, 2),
          accounts: VALUATION_ACCOUNTS,
          periods: OPEN_PERIODS,
          entryId: "je-dup-layer",
          layerId: "l-shared",
        },
      ),
    ).toThrow(StockMoveError);

    const sEarly = postStockMoveWithValuation(
      sLate.state,
      {
        id: "m-early",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        sourceLocationId: "loc-vendor",
        destLocationId: "loc-wh-a",
        quantity: toDecimalString("1"),
        moveDate: "2026-04-02",
      },
      {
        unitCost: createMoney(400n, USD, 2),
        accounts: VALUATION_ACCOUNTS,
        periods: OPEN_PERIODS,
        entryId: "je-early",
        layerId: "l-early",
      },
    );

    // Must consume the earlier 2026-04-02 layer (400), NOT the 2026-04-10 layer (900)
    const out = postStockMoveWithValuation(
      sEarly.state,
      {
        id: "m-fifo-chrono",
        tenantId: TENANT,
        companyId: COMPANY,
        productId: "prod-widget",
        sourceLocationId: "loc-wh-a",
        destLocationId: "loc-cust",
        quantity: toDecimalString("1"),
        moveDate: "2026-04-15",
      },
      {
        accounts: VALUATION_ACCOUNTS,
        periods: OPEN_PERIODS,
        entryId: "je-fifo-chrono",
      },
    );
    expect(out.valuationAmount?.minorUnits).toBe(400n);
  });

  it("rejects blank optional lotNumber/reference and unimplemented costing methods", () => {
    const base = makeBaseState();
    expect(() =>
      postStockMoveWithValuation(
        base,
        {
          id: "m-blank-lot",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "prod-widget",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh-a",
          quantity: toDecimalString("1"),
          moveDate: "2026-04-01",
          lotNumber: "   ",
        },
        {
          unitCost: createMoney(100n, USD, 2),
          accounts: VALUATION_ACCOUNTS,
          periods: OPEN_PERIODS,
          entryId: "je-bl",
          layerId: "l-bl",
        },
      ),
    ).toThrow(StockMoveError);

    expect(() =>
      postStockMoveWithValuation(
        base,
        {
          id: "m-blank-ref",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "prod-widget",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh-a",
          quantity: toDecimalString("1"),
          moveDate: "2026-04-01",
          reference: "   ",
        },
        {
          unitCost: createMoney(100n, USD, 2),
          accounts: VALUATION_ACCOUNTS,
          periods: OPEN_PERIODS,
          entryId: "je-br",
          layerId: "l-br",
        },
      ),
    ).toThrow(StockMoveError);

    const stdNoCostState: InventoryState = {
      ...base,
      products: registerProduct(base.products, {
        id: "prod-std-nocost",
        tenantId: TENANT,
        companyId: COMPANY,
        sku: "STD-ERR-001",
        name: "Standard Item Missing Cost",
        uom: "unit",
        tracking: "none",
        costingMethod: "standard",
        isActive: true,
      }),
    };
    expect(() =>
      postStockMoveWithValuation(
        stdNoCostState,
        {
          id: "m-std-err",
          tenantId: TENANT,
          companyId: COMPANY,
          productId: "prod-std-nocost",
          sourceLocationId: "loc-vendor",
          destLocationId: "loc-wh-a",
          quantity: toDecimalString("1"),
          moveDate: "2026-04-01",
        },
        {
          unitCost: createMoney(100n, USD, 2),
          accounts: VALUATION_ACCOUNTS,
          periods: OPEN_PERIODS,
          entryId: "je-std-err",
          layerId: "l-std-err",
        },
      ),
    ).toThrow(StockMoveError);
  });
});
