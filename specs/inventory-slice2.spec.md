# Ozeno Inventory Slice 2 (`AVCO`, `Standard Cost + PPV`, Lean Warehouses & Reorder Rules) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-01) • **Package:** `modules/inventory` (`@ozeno/inventory`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Extends:** [specs/inventory.spec.md](./inventory.spec.md) • **Depends On:** [specs/kernel.spec.md](./kernel.spec.md), [specs/accounting.spec.md](./accounting.spec.md)
>
> **Amended by [reorder-rules](./reorder-rules.spec.md)** (2027-01-02): the reorder calculation takes open order lines and subtracts what is sold but not delivered, its expected quantity may be negative, and there is one rule for each product and location (`I-INV2-04`).

---

## 1. Purpose & Boundaries

**`Ozeno Inventory` Slice 2** activates the core inventory accounting & replenishment hooks planted in Slice 1 (`Product.costingMethod: "fifo" | "avco" | "standard"`, `Product.standardCost`, and `StockLocation.warehouseId / parentLocationId`) while keeping WMS fulfillment workflows cleanly decoupled for `P3`. Remains **100% backward compatible** with existing Slice 1 callers, `@ozeno/purchase`, and `@ozeno/server`.

### In Scope (`P1` Slice 2, `AGPLv3`)
1. **AVCO (Weighted Average Cost) Perpetual Valuation (`costingMethod === "avco"`)** —
   - Maintains a single moving-average valuation pool per `(tenantId, companyId, productId)` inside `InventoryState.valuationLayers`, storing exact `remainingQty: DecimalString`, exact `remainingValue: Money` (`BigInt` minor units), and recomputed `unitCost: Money`.
   - **Inbound (`external → internal | transit`):** Requires positive `unitCost` + open `FiscalPeriod`; pools `newQty = prevQty + qty` and `newVal = prevVal + receiptVal`; posts balanced `@ozeno/kernel` `JournalEntry` (`Debit Inventory Asset / Credit Stock Interim`).
   - **Outbound (`internal | transit → external`):** Consumes `consumedVal = roundHalfUp(prevVal * qty / prevQty)` (draining exact full `prevVal` when `leftover === 0` so emptying stock ALWAYS leaves `Inventory Asset === 0n` with zero penny drift); posts balanced `@ozeno/kernel` `JournalEntry` (`Debit COGS or Inventory Loss / Credit Inventory Asset`).
2. **Standard Cost Perpetual Valuation & Purchase Price Variance (`costingMethod === "standard"`)** —
   - Requires `product.standardCost` (`minorUnits > 0n`) and `options.accounts.purchasePriceVarianceAccountId` (optional on `InventoryValuationAccounts` so Slice 1 callers remain untouched).
   - **Inbound (`external → internal | transit`):** Values inventory at `standardVal = roundHalfUp(qty * standardCost.minorUnits)` and credits `Stock Interim` at `actualVal = roundHalfUp(qty * unitCost.minorUnits)`. When `ppv = actualVal - standardVal !== 0n`, adds a 3rd balancing line to `purchasePriceVarianceAccountId` (`Debit PPV` if unfavorable / `actualVal > standardVal`; `Credit PPV` if favorable / `actualVal < standardVal`). Guarantees `SUM(Debits) === SUM(Credits)` while keeping `Stock Interim` aligned to actual PO/Bill cost.
   - **Outbound (`internal | transit → external`):** Issues strictly at `standardCost` (draining exact remaining pool value when `leftover === 0`); posts balanced `Debit COGS or Inventory Loss / Credit Inventory Asset`.
   - **Standard Cost Revaluation (`revalueStandardCost`):** Updates `product.standardCost` inside an open `FiscalPeriod` and posts a balanced revaluation `JournalEntry` (`Inventory Asset ↔ PPV`) for exact current on-hand quantity (`delta = roundHalfUp(onHand * newStd) - currentPoolValue`). No GL entry is emitted when `onHand === 0` or `delta === 0n`.
3. **Lean Warehouse Provisioning (`createWarehouse`)** —
   - Atomically provisions a **1-step** `Warehouse` (`WH` root location + `WH/Stock` internal child location), both bound to `warehouseId` and `parentLocationId`.
   - Users can still manually create custom sub-locations (`Zone → Aisle → Bin`) underneath `WH/Stock` using Slice 1's existing `registerLocation` and `parentLocationId` tree.
4. **Deterministic Min/Max Reorder Rules & AI Replenishment Staging** —
   - **`ReorderRule`:** `0 <= minQty <= maxQty`, optional `multipleQty > 0`, optional `preferredVendorPartyId`, bound to `(tenantId, companyId, productId, locationId)`.
   - **`evaluateReorderRules(state, rules, incomingByKey, tenantId, companyId)`:** computes `projectedAvailable = available + incomingQty` via exact high-precision `decimal.js`. When `projectedAvailable < minQty`, computes `rawOrderQty = maxQty - projectedAvailable`, rounded **up** to the nearest `multipleQty` using exact integer/decimal `ceil` (zero floats).
   - **`stageReplenishmentProposal(suggestion, mode, actorId)`:** wraps `@ozeno/kernel`'s `runInSavepointSandbox` (`shadow`/`copilot` → `zenith_indigo`, `autopilot` → `ozeno_jade`) for human review before creating a Purchase Order. **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stageReplenishmentProposal` was removed.

### Out of Scope (Deferred Together to `P3` WMS & Quality)
- Automated multi-step WMS fulfillment routes (`Receive → QC → Putaway`, `Pick → Pack → Ship`, `Input / Packing / Output` staging automation).
- Zone/Bin putaway rules, Wave picking, and Batch picking.
- QC Control Points, Quarantine locations & Inspection Pass/Fail workflows (`P3` `Ozeno MRP & Quality`).
- External carrier shipping APIs (FedEx / DHL / JNE — `IAP`).
- Imports from `enterprise/` (`OEL`).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Error Classes
- `WarehouseError` — invalid/duplicate warehouse `id`/`code` or missing warehouse
- `ReorderRuleError` — duplicate rule ID, negative `minQty`/`maxQty`, `maxQty < minQty`, non-positive `multipleQty`, or missing product/location
- Reuses Slice 1 `ProductError`, `LocationError`, `StockMoveError`, `InsufficientStockError`, and kernel `CurrencyMismatchError` / `PeriodClosedError`

### 2.2 New Types & Extensions
- `InventoryValuationAccounts` (backward-compatible optional extension):
  ```ts
  readonly purchasePriceVarianceAccountId?: string;
  ```
- `Warehouse`:
  ```ts
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly code: string;
  readonly name: string;
  readonly rootLocationId: string;
  readonly stockLocationId: string;
  readonly isActive: boolean;
  ```
- `ReorderRule`:
  ```ts
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly productId: string;
  readonly locationId: string;
  readonly minQty: DecimalString;
  readonly maxQty: DecimalString;
  readonly multipleQty?: DecimalString;
  readonly preferredVendorPartyId?: string;
  readonly isActive: boolean;
  ```
- `ReplenishmentSuggestion`: `{ readonly ruleId: string; readonly productId: string; readonly locationId: string; readonly availableQty: DecimalString; readonly incomingQty: DecimalString; readonly projectedQty: DecimalString; readonly suggestedQty: DecimalString; readonly preferredVendorPartyId?: string }`
- `ReplenishmentProposalState`: `{ readonly ruleId: string; readonly productId: string; readonly locationId: string; readonly suggestedQty: DecimalString; readonly approved: boolean; readonly preferredVendorPartyId?: string }`

### 2.3 Invariant Summary
- **`I-INV2-01` (AVCO Zero-Drift Conservation):** Across `>= 1,000` randomized inbound/outbound sequences, every `JournalEntry` balances (`SUM(Debits) === SUM(Credits)`), pool `remainingValue >= 0n`, and draining stock to `0` clears `Inventory Asset` to exact `0n`.
- **`I-INV2-02` (Standard Cost + PPV Balance & Revaluation):** Favorable and unfavorable inbound unit-cost variances always balance to `0n` across `Inventory Asset`, `Stock Interim`, and `PPV`, with `Stock Interim` strictly matching actual `unitCost * qty`. `revalueStandardCost` updates `product.standardCost` and posts exact `Inventory Asset ↔ PPV` delta.
- **`I-INV2-03` (Lean Warehouse Provisioning):** `createWarehouse` creates unique, cycle-free 2-node trees (`WH` root → `WH/Stock`) bound to `warehouseId` with zero GL side effects.
- **`I-INV2-04` (Reorder Rules & `SAVEPOINT` Replenishment):** `projectedAvailable < minQty` computes exact `ceil((maxQty - projectedAvailable) / multipleQty) * multipleQty` with zero floating-point math; `>= minQty` emits no suggestion; `stageReplenishmentProposal` preserves the Epistemic Color Contract (`zenith_indigo` vs. `ozeno_jade`). **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stageReplenishmentProposal` was removed; the reorder quantity rule stays.
- **`I-INV2-05` (Slice 1 Backward Compatibility):** All prior Slice 1 `FIFO` tests (`10/10`), `@ozeno/purchase` (`10/10`), and `@ozeno/server` (`14/14`) pass unmodified.

---

## 3. Acceptance Criteria

1. Human Gate #1: Founder reviews and approves freezing this spec before Stage 3 implementation begins.
2. `pnpm run typecheck` passes with `strict: true`, zero `any` across all 8 workspace packages.
3. All `Vitest` + `fast-check` invariant tests (`I-INV2-01` through `I-INV2-05`) pass with `>= 1,000` randomized runs per property and zero regressions across all existing unit and PG CI tests.
4. Dual-license boundary guard confirms zero imports from `enterprise/` into `modules/inventory/`.
