# Ozeno Accounting — Bank Statement Reconciliation (`P1` Slice 2) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2026-12-31) • **Package:** `modules/accounting` (`@ozeno/accounting`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** [specs/kernel.spec.md](./kernel.spec.md) (`@ozeno/kernel`), [specs/accounting.spec.md](./accounting.spec.md) (`@ozeno/accounting` Slice 1)

---

## 1. Purpose & Boundaries

**Bank Statement Reconciliation** extends `@ozeno/accounting` with deterministic CSV statement ingestion, duplicate protection, invoice/bill matching (1:1, partial, 1:many batch, and bank-fee variance), AI `Co-Pilot`/`Shadow` proposal staging via `@ozeno/kernel`'s `SAVEPOINT` contract, direct non-invoice booking, and immutable reversal-based unreconciliation.

### In Scope (`P1` Slice 2, `AGPLv3`)
1. **Pure CSV Statement Parser** — parses RFC-style quoted CSV rows and signed decimal strings via `@ozeno/kernel` `parseMoney` (zero `parseFloat`, zero XML/OFX dependency bloat).
2. **Statement Balance & Deduplication** — enforces `openingBalance + SUM(lines) === closingBalance` and deduplicates re-imports using `externalTxId` (or deterministic fingerprint hash).
3. **Deterministic Matching & 1:Many Batch / Bank-Fee Variance Reconciliation** — ranks open invoices/bills by direction, tenant/company, and remaining balance; reconciles single or batch invoices with optional fee/write-off variance into one balanced `JournalEntry`.
4. **AI `Co-Pilot` / `Shadow` Staging** — stages proposed matches via `@ozeno/kernel`'s `runInSavepointSandbox` (**Zenith Indigo** pending proposal with `expectedVersionHash`; **Ozeno Jade** on `autopilot` / approval). **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stageBankReconciliationProposal` was removed.
5. **Direct Booking (Non-Invoice Lines)** — books bank fees, interest, or transfers directly against a counterpart CoA account.
6. **Idempotent Reconcile & Immutable Unreconcile** — rejects double-reconciling and reverses matches using `reverseJournalEntry` (never deletes ledger rows).
7. **Fiscal Period Lock, Currency Safety & `MCP` Zenblock** — enforces fail-closed period locks (`"open" | "closed"`), rejects currency/scale mismatch, and exposes `accounting_bank_reconciliation.{query,simulate,propose,audit}`.

### Out of Scope (`P1` Slice 2)
- Live Open-Banking feeds (Plaid / Brick / Salt Edge — Phase 3 `IAP` micro-rail).
- OFX / MT940 / CAMT.053 format parsers (thin adapter plugins later).
- Cross-Currency Realized FX Gain/Loss (dedicated Multi-Currency FX slice).
- Soft-lock adviser override (`"soft_closed"` — later `ACL` extension).
- Imports from `enterprise/` (`OEL`).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Error Classes
- `BankStatementError` — malformed CSV row, invalid date/amount, zero-amount line, invalid line IDs/accounts
- `StatementBalanceError` — `openingBalance + SUM(lines) !== closingBalance`
- `ReconciliationMismatchError` — direction mismatch, allocation/variance total mismatch, mismatched tenant/company, or mismatched reversal entry
- `AlreadyReconciledError` — attempting to reconcile a line already in `"reconciled"` status (or unreconciling an `"unmatched"` line)

### 2.2 Types
- `BankLineStatus`: `"unmatched" | "reconciled"`
- `BankStatementLine`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly bankAccountId: string; readonly txDate: string; readonly amount: Money; readonly reference: string; readonly counterparty: string; readonly externalTxId?: string; readonly fingerprint: string; readonly status: BankLineStatus; readonly reconciledEntryId?: string }`
- `BankStatementImport`: `{ readonly statementId: string; readonly tenantId: string; readonly companyId: string; readonly bankAccountId: string; readonly currency: CurrencyCode; readonly scale: number; readonly openingBalance: Money; readonly closingBalance: Money; readonly lines: readonly Omit<BankStatementLine, "fingerprint" | "status" | "reconciledEntryId">[] }`
- `CsvParseOptions`: `{ readonly tenantId: string; readonly companyId: string; readonly bankAccountId: string; readonly currency: CurrencyCode; readonly scale: number }`
- `MatchCandidate`: `{ readonly invoiceId: string; readonly remainingBalance: Money; readonly score: number; readonly matchType: "exact" | "partial" | "over_tolerance"; readonly reason: string }`
- `InvoiceAllocation`: `{ readonly invoice: Invoice; readonly allocatedAmount: Money }`
- `ReconciliationVariance`: `{ readonly amount: Money; readonly accountId: string; readonly memo?: string }`
- `BankLineProposalState`: `{ readonly lineId: string; readonly status: BankLineStatus; readonly targetSummary: string }`

### 2.3 Functions & Invariants
- **`parseBankStatementCsv(csv, options)`** — parses `txDate,amount,reference,counterparty[,externalTxId]` with quoted-field support and `parseMoney`. Rejects `0` amounts, invalid dates, and malformed numbers with `BankStatementError`.
- **`ingestBankStatement(existingLines, statement)`** — **I-REC-01:** rejects mismatched `currency`/`scale` (`CurrencyMismatchError`), rejects `openingBalance + SUM(lines) !== closingBalance` (`StatementBalanceError`), and skips duplicates matching an existing `externalTxId` (within same `(tenantId, companyId, bankAccountId)`) or deterministic `fingerprint`.
- **`suggestBankMatches(line, invoices)`** — **I-REC-02:** considers only `"posted"` / `"partially_paid"` invoices matching `line.tenantId`, `line.companyId`, `line.amount.currency`, `line.amount.scale`, and direction (`inflow > 0` → `customer_invoice`, `outflow < 0` → `vendor_bill`). Ranks exact remaining-balance matches highest (`matchType: "exact"`).
- **`reconcileBankLineToInvoices(line, allocations, accounts, periods, entryId, variance?)`** — **I-REC-02:**
  - Inflow (`amount > 0`) settles `customer_invoice`(s): `Debit Bank (amount) + Debit Variance (optional fee) === Credit AR (SUM allocations)`.
  - Outflow (`amount < 0`) settles `vendor_bill`(s): `Debit AP (SUM allocations) + Debit Variance (optional fee) === Credit Bank (|amount|)`.
  - Throws `ReconciliationMismatchError` when totals fail to balance, direction mismatches, or tenant/company mismatches.
  - Updates each invoice's `amountPaid` / `status` (`"partially_paid"` | `"paid"`) and marks `line.status = "reconciled"`.
- **`reconcileBankLineDirect(line, counterpartAccountId, periods, entryId, memo?)`** — **I-REC-04:** posts balanced 2-line entry between `line.bankAccountId` and `counterpartAccountId` and marks `line.status = "reconciled"`.
- **`unreconcileBankLine(line, originalEntry, reversalEntryId, periods, reversalDate)`** — **I-REC-05:** checks `line.status === "reconciled"`, checks `originalEntry.id === line.reconciledEntryId`, enforces open fiscal period on `reversalDate`, creates reversal via `reverseJournalEntry`, and returns `line` reset to `"unmatched"` (without deleting the original entry).
- **`stageBankReconciliationProposal(line, mode, actorId, targetSummary)`** — **I-REC-03:** wraps `runInSavepointSandbox`: `"shadow"`/`"copilot"` roll back (`rolledBack: true`, `pending` / `zenith_indigo`), `"autopilot"` commits (`rolledBack: false`, `committed` / `ozeno_jade`). **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stageBankReconciliationProposal` was removed.
- **Period Lock, Currency Safety & `MCP` — I-REC-06:** all posting/unreconciling operations fail closed on closed fiscal periods (`PeriodClosedError`) and mismatched currencies/scales (`CurrencyMismatchError`). Exports `ACCOUNTING_BANK_RECON_ZENBLOCK` (`accounting_bank_reconciliation.{query,simulate,propose,audit}`).

---

## 3. Acceptance Criteria

1. `pnpm run typecheck` passes with `strict: true`, zero `any` in `modules/accounting/`.
2. All `Vitest` + `fast-check` invariant tests (`I-REC-01` through `I-REC-06`) pass with `>= 1,000` randomized iterations per property, alongside zero regressions in Slice 1 (`7/7`) and `@ozeno/kernel` (`18/18` + `7/7` PG).
3. Dual-license boundary guard confirms zero imports from `enterprise/` into `modules/accounting/`.
