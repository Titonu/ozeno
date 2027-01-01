# Ozeno Inventory (`P1` Zero-State Wedge) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2026-12-31) • **Package:** `modules/inventory` (`@ozeno/inventory`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** [specs/kernel.spec.md](./kernel.spec.md) (`@ozeno/kernel`), [specs/accounting.spec.md](./accounting.spec.md) (`@ozeno/accounting`)

---

## 1. Purpose & Boundaries

**Ozeno Inventory** (`@ozeno/inventory`) is the third `P1` Zero-State Wedge Zenblock. It implements a **double-entry stock ledger** (`sourceLocationId → destLocationId`) with zero floating-point quantities (`DecimalString` / `NUMERIC(20, 6)`), exact **FIFO perpetual inventory valuation** posting balanced `@ozeno/kernel` `JournalEntry` rows, mobile barcode & lot/serial tracking, fail-closed stock reservations, and AI `Co-Pilot` / `Shadow` cycle-count adjustment staging.

### In Scope (`P1` Slice 1, `AGPLv3`)
1. **Product Catalog, Costing Hook & Mobile Barcode Registry (`Product`)** — unique `sku` and unique optional `barcode` per `(tenantId, companyId)`, tracking modes (`"none" | "lot" | "serial"`), `costingMethod: "fifo" | "avco" | "standard"` (plus optional `standardCost?: Money`; Slice 1 executes `"fifo"` and fails closed on `"avco"`/`"standard"` until Slice 2), unit of measure (`uom`), and deterministic barcode lookup (`lookupProductByBarcode`).
2. **Hierarchical Double-Entry Locations & Stock Moves (`StockLocation`, `StockMove`)** — location types (`"internal" | "vendor" | "customer" | "inventory_loss" | "production" | "transit"`) with optional `warehouseId` and cycle-free `parentLocationId` hierarchy (`Warehouse → Zone → Aisle → Bin`, `Input / QC / Packing / Output`) resolved via `resolveLocationHierarchy`. Every move transfers exact positive `DecimalString` quantity from `sourceLocationId` to `destLocationId` (`source !== dest`), conserving global stock sum (`SUM(all locations) === 0`) with zero destructive overwrites.
3. **Lot / Serial Enforcement & Negative-Stock Guard** — `"lot"` requires non-empty `lotNumber`; `"serial"` requires non-empty `lotNumber` AND `quantity === "1"`. Moving stock out of an `"internal"` location fails closed with `InsufficientStockError` if `quantity > available` (`onHand - reserved`).
4. **Stock Reservations (`reserveStock`, `releaseReservation`, `computeStockAvailability`)** — tracks active reservations per `(productId, locationId)` so concurrent sales orders cannot oversell on-hand stock.
5. **FIFO Perpetual Valuation & GL Integration (`postStockMoveWithValuation`)** —
   - **Inbound** (`external → internal`, e.g., `vendor → warehouse`): appends a FIFO `ValuationLayer` at `unitCost` and posts a balanced `@ozeno/kernel` `JournalEntry` (`Debit Inventory Asset / Credit Stock Interim`).
   - **Outbound** (`internal → external`, e.g., `warehouse → customer` or `inventory_loss`): consumes FIFO layers strictly in chronological order, computes exact `COGS` using high-precision `decimal.js` (`ROUND_HALF_UP`), and posts a balanced `@ozeno/kernel` `JournalEntry` (`Debit COGS / Credit Inventory Asset`).
   - **Internal / Transit Transfer** (`internal | transit → internal | transit`): updates location quantities with zero GL/P&L impact (`entry: undefined`).
   - Enforces fail-closed `@ozeno/accounting` `FiscalPeriod` locks on valued moves.
6. **AI `Co-Pilot` / `Shadow` Cycle-Count Staging & `MCP` Zenblock** — wraps `@ozeno/kernel`'s `runInSavepointSandbox` (`stageInventoryAdjustmentProposal`) and exports `INVENTORY_ZENBLOCK` (`inventory.{query,simulate,propose,audit}`). **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stageInventoryAdjustmentProposal` was removed; `INVENTORY_ZENBLOCK` stays.

### Out of Scope (`P1` Slice 1)
- Automated multi-step putaway / wave-picking routes & carrier shipping APIs (FedEx / DHL / JNE — later slice / `IAP`).
- Manufacturing BOMs & Work Orders (`P3` `Ozeno MRP & Quality`).
- AVCO / Standard-cost valuation alternatives (Slice 2 extension on `ValuationLayer`).
- Imports from `enterprise/` (`OEL`).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Error Classes
- `ProductError` — blank fields, duplicate `sku` or `barcode` within `(tenantId, companyId)`, or missing product
- `LocationError` — blank fields, duplicate location `code`/`id`, or missing location within `(tenantId, companyId)`
- `StockMoveError` — invalid quantity/date/tracking, `sourceLocationId === destLocationId`, missing `lotNumber`, serial qty `!== 1`, missing `unitCost` on inbound valued move, or tenant/company mismatch
- `InsufficientStockError` — attempting to move or reserve more than available stock in an `"internal"` location (or insufficient FIFO valuation layers)

### 2.2 Types
- `TrackingMode`: `"none" | "lot" | "serial"`
- `CostingMethod`: `"fifo" | "avco" | "standard"`
- `Product`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly sku: string; readonly name: string; readonly uom: string; readonly tracking: TrackingMode; readonly costingMethod: CostingMethod; readonly standardCost?: Money; readonly barcode?: string; readonly isActive: boolean }`
- `LocationType`: `"internal" | "vendor" | "customer" | "inventory_loss" | "production" | "transit"`
- `StockLocation`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly code: string; readonly name: string; readonly type: LocationType; readonly warehouseId?: string; readonly parentLocationId?: string; readonly isActive: boolean }`
- `StockMove`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly productId: string; readonly sourceLocationId: string; readonly destLocationId: string; readonly quantity: DecimalString; readonly moveDate: string; readonly lotNumber?: string; readonly reference?: string }`
- `StockReservation`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly productId: string; readonly locationId: string; readonly quantity: DecimalString; readonly referenceId: string; readonly status: "active" | "released" | "consumed" }`
- `ValuationLayer`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly productId: string; readonly moveId: string; readonly remainingQty: DecimalString; readonly unitCost: Money; readonly receivedDate: string }`
- `InventoryValuationAccounts`: `{ readonly inventoryAssetAccountId: string; readonly stockInterimAccountId: string; readonly cogsAccountId: string; readonly inventoryLossAccountId: string }`
- `InventoryAdjustmentProposalState`: `{ readonly productId: string; readonly locationId: string; readonly currentOnHand: DecimalString; readonly countedQty: DecimalString; readonly reason: string }`

### 2.3 Functions & Invariants
- **`registerProduct(products, product)` & `lookupProductByBarcode(products, tenantId, companyId, barcode)` — I-INV-01:** enforces unique `sku` and unique optional `barcode` per exact `(tenantId, companyId)`; `lookupProductByBarcode` resolves exact barcode match within `(tenantId, companyId)` or returns `undefined`.
- **`registerLocation(locations, location)` & `resolveLocationHierarchy(locations, tenantId, companyId, locationId)` — I-INV-02:** enforces unique `id` and `code` per exact `(tenantId, companyId)`, validates optional `warehouseId` non-empty and cycle-free `parentLocationId` (max depth `64`, same `(tenantId, companyId)`). `resolveLocationHierarchy` returns `[self, parent, ...]`.
- **`computeOnHandQuantity(moves, tenantId, companyId, productId, locationId)` & `computeStockAvailability(moves, reservations, tenantId, companyId, productId, locationId)` — I-INV-02:** folds all matching moves (`+qty` where `dest === locationId`, `-qty` where `source === locationId`) using exact `decimal.js` arithmetic. Conservation law: across all locations in `(tenantId, companyId)`, `SUM(onHand(loc)) === 0` always holds. `available = onHand - activeReserved`.
- **`reserveStock(moves, reservations, reservation)` & `releaseReservation(reservations, tenantId, companyId, reservationId)` — I-INV-03:** fails closed with `InsufficientStockError` if `reservation.quantity > available`; prevents double-releasing or cross-tenant mutations.
- **`postStockMoveWithValuation(state, move, options)` — I-INV-04 & I-INV-05:**
  - Enforces product & location existence in exact `(tenantId, companyId)`, `source !== dest`, positive `DecimalString` quantity, lot/serial rules (`serial => quantity === "1"`), and fail-closed `InsufficientStockError` when moving out of `"internal"` location.
  - **Inbound (`external → internal`):** requires positive `unitCost` + open `FiscalPeriod` on `move.moveDate`, appends FIFO `ValuationLayer`, and emits balanced `@ozeno/kernel` `JournalEntry` (`Debit Inventory Asset / Credit Stock Interim`).
  - **Outbound (`internal → external`):** requires open `FiscalPeriod` on `move.moveDate`, consumes FIFO `ValuationLayer`s chronologically (strictly conserving total quantity & valuation), and emits balanced `@ozeno/kernel` `JournalEntry` (`Debit COGS or Inventory Loss / Credit Inventory Asset`).
  - **Internal (`internal → internal`):** moves stock with zero GL entry (`entry: undefined`).
- **`stageInventoryAdjustmentProposal(state, mode, actorId)` & `INVENTORY_ZENBLOCK` — I-INV-06:** wraps `@ozeno/kernel`'s `runInSavepointSandbox` (`shadow`/`copilot` → `zenith_indigo`, `autopilot` → `ozeno_jade`) and compiles `inventory.{query,simulate,propose,audit}` MCP tools. **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stageInventoryAdjustmentProposal` was removed; `INVENTORY_ZENBLOCK` stays.

---

## 3. Acceptance Criteria

1. `pnpm run typecheck` passes with `strict: true`, zero `any` across all workspace packages.
2. All `Vitest` + `fast-check` invariant tests (`I-INV-01` through `I-INV-06`) pass with `>= 1,000` randomized iterations per property, alongside zero regressions in `@ozeno/kernel` (`20/20` + `7/7` PG), `@ozeno/accounting` (`26/26`), and `@ozeno/crm` (`9/9`).
3. Dual-license boundary guard confirms zero imports from `enterprise/` into `modules/inventory/`.
