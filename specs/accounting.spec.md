# Ozeno Accounting (`P1`) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2026-12-31) • **Package:** `modules/accounting` (`@ozeno/accounting`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** [specs/kernel.spec.md](./kernel.spec.md) (`@ozeno/kernel`)

---

## 1. Purpose & Boundaries

**`Ozeno Accounting`** is the first **`P1` Zero-State Wedge** `Zenblock`. It merges **Accounting + Invoicing** into one uncrippled, single-entity double-entry module built entirely on `@ozeno/kernel` primitives (`Money`, `validateAndPostEntry`, `reverseJournalEntry`, `ACL`/`RLS`, `SAVEPOINT` proposals, and `MCP` tool compilation).

### In Scope (`P1`, `AGPLv3`)
1. **Chart of Accounts (CoA)** — 5 root account classes (`asset`, `liability`, `equity`, `revenue`, `expense`), unique account codes per `(tenantId, companyId)`, immutable code once posted.
2. **Customer Invoices & Vendor Bills (Unified Document Model)** — `draft` → `posted` → `partially_paid` | `paid` | `voided`, exact minor-unit tax calculation (no JS floats), deterministic balanced journal entry generation.
3. **Payments & Reconciliation** — partial or full settlement against posted invoices/bills; rejects overpayment beyond remaining balance.
4. **Fiscal Periods & Period Lock** — open/closed period enforcement preventing backdated postings into closed periods.
5. **Trial Balance & Financial Snapshot** — derived deterministically from posted journal entries (`SUM(Debits) === SUM(Credits)` always holds).
6. **Declarative `Zenblock` & `MCP` Tools** — exposes `accounting_invoice.{query,simulate,propose,audit}` validated via `Zod`.

### Out of Scope (`P1`)
- Multi-Entity Consolidation, ASC-606/IFRS-15 RevRec, Financial Maker-Checker thresholds (`enterprise/`, `OEL`).
- Country-specific statutory e-invoicing / Open-Banking rails (`IAP` / `Ozeno Hub` packs).
- UI views (`apps/web/` / `packages/zenui/` — separate UI slice).
- Imports from `enterprise/`.

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Chart of Accounts (`Account`)
- `AccountType`: `"asset" | "liability" | "equity" | "revenue" | "expense"`
- `Account`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly code: string; readonly name: string; readonly type: AccountType; readonly isActive: boolean }`
- **Invariants:**
  - **I-ACC-01 (Unique CoA Codes):** `registerAccount(accounts, account)` rejects duplicate `code` within the same `(tenantId, companyId)` and rejects blank `code` or `name` (`AccountError`).

### 2.2 Invoice / Bill Lifecycle & Exact Tax Math
- `DocumentDirection`: `"customer_invoice" | "vendor_bill"`
- `InvoiceStatus`: `"draft" | "posted" | "partially_paid" | "paid" | "voided"`
- `InvoiceLine`: `{ readonly description: string; readonly quantity: string; readonly unitPrice: Money; readonly discountBps?: number; readonly taxRateBps: number; readonly revenueOrExpenseAccountId: string }`
  - `discountBps` is an integer in basis points (`0..10_000`); left out means `0` ([invoice-discount](./invoice-discount.spec.md)).
  - `taxRateBps` is an integer in basis points (`0..10_000`, e.g., `1100` = `11.00%` VAT — zero floating-point tax rates!).
- **Line Math (Deterministic `BigInt` / `decimal.js`, `ROUND_HALF_UP`):**
  - `gross = roundHalfUp(quantity * unitPrice.minorUnits)`
  - `subtotal = gross - roundHalfUp(gross * discountBps / 10_000)`
  - `taxAmount = roundHalfUp(subtotal * taxRateBps / 10_000)`
  - `lineTotal = subtotal + taxAmount`
- **Invariants:**
  - **I-ACC-02 (Exact Line Totals & Zero Float Tax):** `computeInvoiceTotals(lines, currency, scale)` rejects non-integer or out-of-range `taxRateBps` or `discountBps`, non-positive `quantity`, and mismatched currencies/scales (`InvalidInvoiceError`). Guarantees `grandTotal === subtotal + taxTotal`.
  - **I-ACC-03 (Balanced Posting & State Machine):**
    - Posting a `"draft"` invoice creates a balanced `@ozeno/kernel` `JournalEntry`:
      - **`customer_invoice`:** Debit `AR` (`grandTotal`), Credit `Revenue` (`subtotal` per line), Credit `Tax Payable` (`taxTotal`, omitted if `0`).
      - **`vendor_bill`:** Debit `Expense` (`subtotal` per line), Debit `Tax Receivable` (`taxTotal`, omitted if `0`), Credit `AP` (`grandTotal`).
    - Only `"draft"` invoices may be posted; posting any other status throws `InvalidInvoiceStateError`.
  - **I-ACC-04 (Immutable Void via Reversal):** Voiding a `"posted"` invoice (with `amountPaid === 0`) sets status to `"voided"` and generates a balancing reversal `JournalEntry` via `reverseJournalEntry` — never deletes the original entry.

### 2.3 Fiscal Periods
- `FiscalPeriod`: `{ readonly id: string; readonly startDate: string; readonly endDate: string; readonly status: "open" | "closed" }` (`YYYY-MM-DD`)
- **Invariants:**
  - **I-ACC-05 (Closed Period Lock):** Posting an invoice or payment whose `postingDate` falls inside a `"closed"` fiscal period throws `PeriodClosedError`.

### 2.4 Payments & Reconciliation
- `Payment`: `{ readonly id: string; readonly invoiceId: string; readonly amount: Money; readonly paymentDate: string; readonly cashAccountId: string }`
- **Invariants:**
  - **I-ACC-06 (Overpayment & Currency Protection):** `applyPayment(invoice, payment, periods)` rejects non-positive amounts, currency/scale mismatch (`CurrencyMismatchError`), payments against `"draft"`/`"voided"`/`"paid"` invoices (`InvalidInvoiceStateError`), and payments exceeding `remainingBalance` (`OverpaymentError`).
  - Transitions status cleanly to `"partially_paid"` when `0 < newAmountPaid < grandTotal`, or `"paid"` when `newAmountPaid === grandTotal`, and emits a balanced settlement `JournalEntry` (`Debit Cash / Credit AR` for customer invoice; `Debit AP / Credit Cash` for vendor bill).

### 2.5 Trial Balance
- **Invariants:**
  - **I-ACC-07 (Trial Balance Zero-Sum):** `computeTrialBalance(entries)` aggregates all posted entries (including reversals) by `accountId` and always satisfies `SUM(totalDebits) === SUM(totalCredits)` (`isBalanced === true`).

### 2.6 `Zenblock` & `MCP` Tool Contract
- `ACCOUNTING_INVOICE_ZENBLOCK`: exports `ZenblockDefinition` with `Zod` schema and permissions `["read", "simulate", "propose", "audit"]`, compiling cleanly via `@ozeno/kernel`'s `compileZenblockMcpTools`.

---

## 3. Acceptance Criteria for `P1` Accounting Exit

1. `pnpm run typecheck` passes with `strict: true`, zero `any` in `modules/accounting/`.
2. All `Vitest` + `fast-check` invariant tests (`I-ACC-01` through `I-ACC-07`) pass with `>= 1,000` randomized iterations per property.
3. Dual-license boundary guard confirms zero imports from `enterprise/` into `modules/accounting/`.
