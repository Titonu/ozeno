# Ozeno Purchase (`P1` Zero-State Wedge — 3-Way Match) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2026-12-31) • **Package:** `modules/purchase` (`@ozeno/purchase`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** [specs/kernel.spec.md](./kernel.spec.md) (`@ozeno/kernel`), [specs/accounting.spec.md](./accounting.spec.md) (`@ozeno/accounting`), [specs/inventory.spec.md](./inventory.spec.md) (`@ozeno/inventory`)

---

## 1. Purpose & Boundaries

**Ozeno Purchase** (`@ozeno/purchase`) completes the `P1` Zero-State Wedge by connecting **Kernel `Party`** (vendors), **Ozeno Inventory** (goods receipts & FIFO perpetual valuation), and **Ozeno Accounting** (vendor bills & balanced ledger clearing) through a deterministic **3-Way Match** engine (**PO ↔ Goods Receipt ↔ Vendor Bill**).

### In Scope (`P1` Slice 1, `AGPLv3`)
1. **Unified RFQ → Purchase Order Lifecycle (`PurchaseOrder`)** — composes `@ozeno/kernel` `Party` via `vendorPartyId`, tracks `rfq → sent → confirmed → partially_received → received → billed` (plus `cancelled` from `rfq`/`sent`), and computes exact zero-float `subtotal`, `taxTotal`, and `grandTotal` using high-precision `decimal.js` (`ROUND_HALF_UP`) and integer `taxRateBps` (`0..10_000`).
2. **Goods Receipt Bridge (`receivePurchaseOrderLine`)** — receives partial or full ordered quantities into `@ozeno/inventory` via `postStockMoveWithValuation` (`vendor → warehouse` at PO `unitPrice`), atomically pushing FIFO `ValuationLayer`s, posting balanced `Debit Inventory Asset / Credit Stock Interim` entries, and failing closed on over-receipt (`OverReceiptError`).
3. **Deterministic 3-Way Match Engine (`evaluateThreeWayMatch`)** — compares **PO** (`orderedQty`, `unitPrice`), **Goods Receipt** (`receivedQty`), and **Vendor Bill** (`billedQty`, `billedUnitPrice`) with exact `BigInt` cross-multiplication for `maxPriceVarianceBps` (`0..10_000`) and fail-closed quantity validation (`alreadyBilledQty + billedQty <= receivedQty`).
4. **3-Way Matched Vendor Bill Bridge (`createMatchedVendorBill`)** — blocks unreceived or out-of-tolerance vendor bills with `ThreeWayMatchError`, emits a `@ozeno/accounting` draft `vendor_bill` (`partyId: order.vendorPartyId`, clearing `Stock Interim` when posted via `postInvoice`), updates `billedQty`, and prevents double-billing.
5. **AI `Co-Pilot` / `Shadow` PO Approval Staging (`stagePurchaseOrderProposal`)** — wraps `@ozeno/kernel`'s `runInSavepointSandbox` (**Zenith Indigo** pending proposal in `shadow`/`copilot`; **Ozeno Jade** committed in `autopilot`). **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stagePurchaseOrderProposal` was removed.
6. **Declarative `MCP` Zenblock (`PURCHASE_ZENBLOCK`)** — exposes `purchase.{query,simulate,propose,audit}` with strict Zod validation.

### Out of Scope (`P1` Slice 1)
- Blanket Purchase Agreements & multi-vendor RFQ bid comparisons (Slice 2).
- Automated Min/Max `Orderpoint` reorder PO generation (Inventory/Purchase Slice 2).
- Landed Costs (freight/customs allocation onto FIFO `ValuationLayer`s — Slice 2).
- Financial Maker-Checker multi-tier approval thresholds (`enterprise/` — `OEL`).
- Imports from `enterprise/` (`OEL`).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Error Classes
- `PurchaseOrderError` — invalid PO metadata, empty lines, duplicate `lineId`, invalid dates/quantities/prices/tax bps, or zero/non-positive grand total
- `InvalidPurchaseOrderStateError` — illegal PO lifecycle transition (e.g. confirming a cancelled/billed PO, cancelling a confirmed/received PO, receiving on a draft RFQ, or billing an unreceived/fully-billed PO)
- `OverReceiptError` — attempting to receive more than `orderedQty - receivedQty` on a PO line
- `ThreeWayMatchError` — attempting to create a vendor bill that fails 3-way quantity or price-variance tolerance checks

### 2.2 Types
- `PurchaseOrderStatus`: `"rfq" | "sent" | "confirmed" | "partially_received" | "received" | "billed" | "cancelled"`
- `PurchaseOrderLine`: `{ readonly lineId: string; readonly productId: string; readonly description: string; readonly orderedQty: DecimalString; readonly receivedQty: DecimalString; readonly billedQty: DecimalString; readonly unitPrice: Money; readonly taxRateBps: number; readonly expenseOrInterimAccountId: string }`
- `PurchaseOrder`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly vendorPartyId: string; readonly currency: CurrencyCode; readonly scale: number; readonly orderDate: string; readonly expectedDate?: string; readonly lines: readonly PurchaseOrderLine[]; readonly status: PurchaseOrderStatus }`
- `PurchaseOrderTotals`: `{ readonly subtotal: Money; readonly taxTotal: Money; readonly grandTotal: Money; readonly lineSubtotals: readonly Money[]; readonly lineTaxes: readonly Money[] }`
- `ReceiveLineInput`: `{ readonly lineId: string; readonly quantity: DecimalString; readonly receiveDate: string; readonly moveId: string; readonly vendorLocationId: string; readonly destLocationId: string; readonly accounts: InventoryValuationAccounts; readonly periods: readonly FiscalPeriod[]; readonly entryId: string; readonly layerId: string; readonly lotNumber?: string }`
- `VendorBillMatchLine`: `{ readonly lineId: string; readonly billedQty: DecimalString; readonly billedUnitPrice: Money }`
- `ThreeWayMatchTolerance`: `{ readonly maxPriceVarianceBps: number; readonly allowOverReceiptBilling?: boolean }`
- `LineMatchStatus`: `"matched" | "qty_mismatch" | "price_variance_exceeded"`
- `LineMatchResult`: `{ readonly lineId: string; readonly status: LineMatchStatus; readonly priceVariancePerUnit: Money; readonly totalLineVariance: Money }`
- `ThreeWayMatchResult`: `{ readonly passed: boolean; readonly status: LineMatchStatus; readonly totalPriceVariance: Money; readonly lineResults: readonly LineMatchResult[] }`
- `PurchaseOrderProposalState`: `{ readonly poId: string; readonly status: PurchaseOrderStatus; readonly grandTotalMinor: string; readonly summary: string }`

### 2.3 Functions & Invariants
- **`computePurchaseOrderTotals(lines, currency, scale)` — I-PUR-01:** rejects empty lines, duplicate `lineId`, non-positive `orderedQty`, negative `unitPrice`, currency/scale mismatch (`CurrencyMismatchError`), and out-of-range `taxRateBps` (`0..10_000`). Enforces `subtotal + taxTotal === grandTotal` with zero float math.
- **`sendRfq(order)` / `confirmPurchaseOrder(order, confirmedDate)` / `cancelPurchaseOrder(order)` — I-PUR-01:** enforces strict transitions (`rfq → sent`, `rfq|sent → confirmed`, `rfq|sent → cancelled`), `confirmedDate >= orderDate`, and positive `grandTotal`.
- **`receivePurchaseOrderLine(order, inventoryState, input)` — I-PUR-02:** requires PO in `"confirmed" | "partially_received"`, rejects `receivedQty + input.quantity > orderedQty` (`OverReceiptError`), calls `@ozeno/inventory`'s `postStockMoveWithValuation` at PO `unitPrice`, updates `line.receivedQty`, and transitions PO to `"received"` when all lines are fully received (else `"partially_received"`).
- **`evaluateThreeWayMatch(order, billLines, tolerance)` — I-PUR-03:** checks every billed line against PO `orderedQty`/`unitPrice` and `receivedQty` using exact `BigInt` cross-multiplication (`|billedUnitPrice - poUnitPrice| * 10_000 <= poUnitPrice * maxPriceVarianceBps`) and quantity cap (`alreadyBilledQty + billedQty <= receivedQty`, or `<= orderedQty` only if `allowOverReceiptBilling === true`).
- **`createMatchedVendorBill(order, billId, issueDate, billLines, tolerance)` — I-PUR-04:** requires PO in `"partially_received" | "received"`, validates `issueDate >= order.orderDate`, runs `evaluateThreeWayMatch` (throwing `ThreeWayMatchError` if `!passed`), emits a `@ozeno/accounting` draft `vendor_bill` (`partyId: order.vendorPartyId`) that posts cleanly via `postInvoice` and clears `Stock Interim`, updates `line.billedQty`, and transitions PO to `"billed"` once all lines have `billedQty === orderedQty`.
- **`stagePurchaseOrderProposal(order, mode, actorId, summary)` — I-PUR-05:** wraps `@ozeno/kernel`'s `runInSavepointSandbox` (`shadow`/`copilot` → `zenith_indigo`, `autopilot` → `ozeno_jade`). **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stagePurchaseOrderProposal` was removed.
- **Declarative `Zenblock` — I-PUR-06:** exports `PURCHASE_ZENBLOCK` (`purchase.{query,simulate,propose,audit}`).

---

## 3. Acceptance Criteria

1. `pnpm run typecheck` passes with `strict: true`, zero `any` across all 5 workspace packages.
2. All `Vitest` + `fast-check` invariant tests (`I-PUR-01` through `I-PUR-06`) pass with `>= 1,000` randomized iterations per property, alongside zero regressions in `@ozeno/kernel` (`20/20` + `7/7` PG), `@ozeno/accounting` (`26/26`), `@ozeno/crm` (`9/9`), and `@ozeno/inventory` (`10/10`).
3. Dual-license boundary guard confirms zero imports from `enterprise/` into `modules/purchase/`.
