# Ozeno Accounting — Multi-Currency Realized FX (`P1` Slice 3) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2026-12-31) • **Package:** `modules/accounting` (`@ozeno/accounting`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** [specs/kernel.spec.md](./kernel.spec.md) (`@ozeno/kernel`), [specs/accounting.spec.md](./accounting.spec.md) (`@ozeno/accounting` Slice 1)

---

## 1. Purpose & Boundaries

**Multi-Currency Realized FX** extends `@ozeno/accounting` so a company operating in a single functional currency (e.g., `IDR`, `USD`, `EUR`) can issue foreign-currency customer invoices, record foreign-currency vendor bills, convert amounts deterministically without IEEE 754 floating-point drift, and book exact **realized FX gains and losses** into balanced functional-currency `@ozeno/kernel` ledger entries upon full or partial settlement.

### In Scope (`P1` Slice 3, `AGPLv3`)
1. **Exact Exchange Rate Contract (`ExchangeRate`)** — stores exchange rates as `@ozeno/kernel` `DecimalString` (`NUMERIC(20, 6)` compatible, strictly `> 0`), enforces valid calendar ISO dates, rejects same-currency rates `!== 1`, and resolves the latest effective rate `<= asOfDate` per `(tenantId, companyId, baseCurrency, quoteCurrency)`.
2. **Deterministic Currency Conversion (`convertMoney`)** — converts `Money` (`BigInt` minor units + `scale`) across arbitrary ISO-4217 currencies and scales (`0..6`) using high-precision `decimal.js` (`ROUND_HALF_UP`), preserving sign symmetry (`convert(-x) === -convert(x)`) and zero JS float math.
3. **Multi-Currency Invoice & Bill Posting (`postForeignInvoice`)** — books a foreign-currency draft `Invoice` (`customer_invoice` or `vendor_bill`) into the company's functional currency at `bookingRate`, producing a balanced functional-currency `JournalEntry` and an immutable `ForeignInvoicePosition` tracking exact functional carrying value.
4. **Realized FX Gain / Loss on Settlement (`settleForeignInvoiceWithFx`)** — settles full or partial foreign-currency payments at `settlementRate`, computing proportional carrying value without residual rounding drift on final settlement, and emitting realized FX gain (`fxGainAccountId`) or loss (`fxLossAccountId`) in the **same balanced functional-currency `JournalEntry`** (`SUM(Debits) === SUM(Credits)` always holds).
5. **Immutable Foreign Settlement Reversal (`reverseForeignSettlement`)** — reverses a posted foreign settlement via `@ozeno/kernel` `reverseJournalEntry` (never deleting ledger entries), restoring `amountPaid`, `status`, `functionalSettled`, and `cumulativeRealizedFx`.
6. **Period Lock, Tenant/Company Isolation & `MCP` Zenblock** — fails closed on closed fiscal periods (`PeriodClosedError`), currency/scale mismatches (`CurrencyMismatchError`), and tenant/company mismatches (`FxSettlementError`). Exports `ACCOUNTING_FX_ZENBLOCK` (`accounting_fx.{query,simulate,propose,audit}`).

### Out of Scope (`P1` Slice 3)
- Period-end **unrealized** FX revaluation batches (open AR/AP mark-to-market).
- Live FX rate feed integrations (ECB / Bank Indonesia / OpenExchangeRates — thin adapter plugins later).
- Multi-entity group consolidation & CTA currency translation (`enterprise/` — `OEL`).
- Imports from `enterprise/` (`OEL`).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Error Classes
- `FxRateError` — non-positive rate, invalid decimal/date, missing rate for `(tenantId, companyId, baseCurrency, quoteCurrency, asOfDate)`, or same-currency rate `!== 1`
- `FxSettlementError` — tenant/company mismatch, zero/negative settlement, zero functional cash/carrying value, invalid reversal metadata, or foreign-position state mismatch

### 2.2 Types
- `ExchangeRate`:
  `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly baseCurrency: CurrencyCode; readonly quoteCurrency: CurrencyCode; readonly rate: DecimalString; readonly effectiveDate: string; readonly source: string }`
- `FxPostingAccounts`:
  `PostingAccounts & { readonly cashAccountId: string; readonly fxGainAccountId: string; readonly fxLossAccountId: string }`
- `ForeignInvoicePosition`:
  `{ readonly invoice: Invoice; readonly functionalCurrency: CurrencyCode; readonly functionalScale: number; readonly bookingRate: ExchangeRate; readonly functionalTotal: Money; readonly functionalSettled: Money; readonly cumulativeRealizedFx: Money }`
- `ForeignSettlementRecord`:
  `{ readonly entryId: string; readonly settlementDate: string; readonly settlementAmountForeign: Money; readonly settlementRate: ExchangeRate; readonly carryingValueSettled: Money; readonly cashFunctional: Money; readonly realizedFx: Money }`
- `ForeignSettlementResult`:
  `{ readonly position: ForeignInvoicePosition; readonly entry: JournalEntry; readonly settlement: ForeignSettlementRecord }`

### 2.3 Functions & Invariants
- **`validateExchangeRate(rate)`** — **I-FX-01:** validates non-empty `id`, `tenantId`, `companyId`, `source`, valid ISO calendar `effectiveDate`, valid `DecimalString` (`> 0`), and `baseCurrency === quoteCurrency => rate === 1`. Throws `FxRateError` otherwise.
- **`resolveExchangeRate(rates, tenantId, companyId, baseCurrency, quoteCurrency, asOfDate)`** — **I-FX-01:** validates `asOfDate`; if `baseCurrency === quoteCurrency` returns deterministic identity rate (`"1"`); otherwise returns the latest valid rate for `(tenantId, companyId, baseCurrency, quoteCurrency)` with `effectiveDate <= asOfDate`, or throws `FxRateError`.
- **`convertMoney(amount, targetCurrency, targetScale, rate)`** — **I-FX-02:** validates `rate`, checks `amount.currency === rate.baseCurrency` and `targetCurrency === rate.quoteCurrency` (`CurrencyMismatchError`), converts using high-precision `decimal.js` `ROUND_HALF_UP` across scales `0..6`. Preserves `convertMoney(-x) === -convertMoney(x)` and `convertMoney(0) === 0`.
- **`postForeignInvoice(invoice, functionalCurrency, functionalScale, bookingRate, accounts, periods, entryId)`** — **I-FX-03:**
  - Enforces draft status, open fiscal period on `invoice.issueDate`, matching `(tenantId, companyId)` and `(baseCurrency, quoteCurrency)` on `bookingRate`.
  - Computes line subtotals/taxes in transaction currency via `computeInvoiceTotals`, converts each line subtotal and line tax into functional currency, and sets `functionalTotal = SUM(converted line subtotals) + SUM(converted line taxes)` so the posted functional-currency `JournalEntry` is strictly balanced (`SUM(Debits) === SUM(Credits)`).
  - Returns `{ position, entry }` with `position.invoice.status === "posted"`, `functionalSettled = 0`, `cumulativeRealizedFx = 0`.
- **`settleForeignInvoiceWithFx(position, settlementAmountForeign, settlementRate, settlementDate, accounts, periods, entryId)`** — **I-FX-04 & I-FX-05:**
  - Rejects `draft`/`paid`/`voided` invoices (`InvalidInvoiceStateError`), overpayments (`OverpaymentError`), closed fiscal periods (`PeriodClosedError`), currency/scale mismatch (`CurrencyMismatchError`), and tenant/company or zero-value mismatch (`FxSettlementError`).
  - **Partial Settlement Conservation (I-FX-05):** on final settlement (`settlementAmountForeign === remainingForeign`), `carryingValueSettled = remainingFunctional` (`functionalTotal - functionalSettled`), guaranteeing `SUM(carryingValueSettled) === functionalTotal` with zero residual AR/AP dust across arbitrary partial payment sequences.
  - **Realized FX Sign & Ledger Balance (I-FX-04):**
    - `customer_invoice` (AR): `realizedFx = cashFunctional - carryingValueSettled`. Gain (`> 0`) credits `fxGainAccountId`; Loss (`< 0`) debits `fxLossAccountId`.
    - `vendor_bill` (AP): `realizedFx = carryingValueSettled - cashFunctional`. Gain (`> 0`) credits `fxGainAccountId`; Loss (`< 0`) debits `fxLossAccountId`.
    - Emits one balanced functional-currency `JournalEntry` (`SUM(Debits) === SUM(Credits)`).
- **`reverseForeignSettlement(position, settlement, originalEntry, reversalEntryId, periods, reversalDate)`** — **I-FX-06:** enforces open fiscal period on `reversalDate`, matching `originalEntry.id === settlement.entryId`, tenant/company match, and valid state; calls `reverseJournalEntry` and restores `amountPaid`, `status`, `functionalSettled`, and `cumulativeRealizedFx`.
- **Declarative `Zenblock` — I-FX-06:** exports `ACCOUNTING_FX_ZENBLOCK` (`accounting_fx.{query,simulate,propose,audit}`).

---

## 3. Acceptance Criteria

1. `pnpm run typecheck` passes with `strict: true`, zero `any` in `modules/accounting/`.
2. All `Vitest` + `fast-check` invariant tests (`I-FX-01` through `I-FX-06`) pass with `>= 1,000` randomized iterations per property, alongside zero regressions in Slice 1 (`7/7`), Slice 2 (`8/8`), and `@ozeno/kernel` (`18/18` + `7/7` PG).
3. Dual-license boundary guard confirms zero imports from `enterprise/` into `modules/accounting/`.
