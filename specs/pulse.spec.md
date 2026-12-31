# Ozeno Pulse (Deterministic BI, Pivots & Anomaly Brief) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-01) • **Package:** `modules/pulse` (`@ozeno/pulse`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** [kernel](./kernel.spec.md), [accounting](./accounting.spec.md), [crm](./crm.spec.md), [inventory](./inventory.spec.md), [purchase](./purchase.spec.md)

---

## 1. Delivery Plan

| Slice | Content | PR |
|---|---|---|
| **0** | Ledger accounting date + invoice due date (prerequisite) | own PR |
| **1** | `@ozeno/pulse`: KPIs, pivot AST + in-memory executor, detectors, brief, `BYOK` ports | own PR |
| **2** | PG read-models + SQL compiler, server routes + MCP tools, web tab (separate spec amendment) | later |

---

## 2. Slice 0 — Prerequisite Ledger Changes

**Problem:** `JournalEntry` has only `postedAt` (wall-clock insert time). The posting date is checked against fiscal periods and then discarded, so no period-based figure can be derived from the ledger. `Invoice` has no due date.

- `JournalEntry.entryDate: string` (`YYYY-MM-DD`), required by `validateAndPostEntry`; every module call site passes its existing business date. `postedAt` stays as the audit timestamp.
- `reverseJournalEntry(entry, reversalId, reversalDate)`.
- `voidInvoice(invoice, originalEntry, reversalEntryId, reversalDate, periods)` — today it takes no date and checks no period; it must reject a closed period.
- PG: `kernel_journal_entries.entry_date DATE NOT NULL`. Idempotent migration backfills legacy rows from `posted_at::date` (approximate; accepted because pre-alpha) and must succeed for a non-superuser table owner under `FORCE RLS`.
- Snapshot codec: legacy entries without `entryDate` get the date part of `postedAt` on decode (same caveat).
- `Invoice.dueDate?: string`, `>= issueDate`; absent means due on `issueDate`. Draft-invoice builders in CRM and Purchase accept it optionally.
- Existing tests change only for the new required arguments; no assertion is weakened.

---

## 3. Slice 1 — `@ozeno/pulse`

### 3.1 Boundaries
- Pure, read-only functions. No I/O, no wall-clock reads (`asOfDate` and `period {from, to}` are inputs), no input mutation.
- `PulseSource` (inputs): accounts, journal entries, invoices, opportunities, pipeline stages, `InventoryState`, purchase orders, proposals (status), reorder rules, incoming quantities (`incomingQtyByKey?`), bank statement lines. Pulse never imports from `apps/`.
- `PulseConfig`: `cashAccountIds`, `cogsAccountIds`, `inventoryAssetAccountId`, `stockInterimAccountId`, `purchasePriceVarianceAccountId?`, detector thresholds.
- **Fail closed:** any input row outside the context `(tenantId, companyId)` throws `TenantIsolationError`.
- Money is `BigInt` minor units; ratios are integer `bps` (`ROUND_HALF_UP`). **Amounts are grouped by `(currency, scale)` and never summed across currencies.**

### 3.2 KPI Pack
| KPI | Definition |
|---|---|
| `cash_balance` | debit − credit on cash accounts, `entryDate <= asOfDate` |
| `open_ar` / `open_ap` | open items as of `asOfDate` via `openAmountAsOf` (see [accounting-settlements](./accounting-settlements.spec.md) §4) |
| `overdue_ar` / `overdue_ap` | the open subset with `(dueDate ?? issueDate) < asOfDate` |
| `net_cash_position` | cash + open AR − open AP |
| `revenue` | credit − debit on revenue-type accounts within `period` |
| `cogs` | debit − credit on COGS accounts within `period` |
| `gross_margin_bps` | `(revenue − cogs) / revenue`; `null` when `revenue <= 0` |
| `weighted_pipeline` | `computeWeightedPipeline` per currency (empty input yields no row) |
| `inventory_value` | sum of valuation layers, total and by product |
| `stock_interim_balance` | credit − debit on the stock interim account |
| `open_po_count` | POs in `confirmed`, `partially_received`, `received` |
| `reorder_alert_count` | `evaluateReorderRules(...).length` |
| `pending_proposal_count`, `unreconciled_bank_line_count` | counts |

Open items are **not** historical: payments carry no date on the invoice, so `asOfDate` only drives overdue classification. Valuation layers have no location, so **inventory value by warehouse is not offered**.

### 3.3 Pivot Query AST (`PulseQuerySpec`, Zod `.strict()`)
- `dataset`: `ledger_lines | invoices | opportunities | inventory_valuation | purchase_orders`
- `dimensions` and `measures`: per-dataset allowlists; `currency`/`scale` is an implicit group key for money measures.
- `filters` (`eq | in | between`), `timeGrain` (`day | month | quarter | year`), `orderBy`, `limit <= 1000`.
- No raw SQL, expressions, or free-form field names anywhere.
- *Amendment (founder-approved):* `draft`/`voided` invoices and `cancelled` purchase orders are excluded unless the query filters on `status`. Duplicate measures are rejected.

### 3.4 Anomaly Detectors (thresholds configurable; defaults shown)
| Code | Rule | Severity |
|---|---|---|
| `ledger_unbalanced` | any currency trial balance not balanced | critical |
| `overdue_receivables` / `overdue_payables` | any overdue; `> 30` days | info; warning |
| `ar_concentration` | one party `> 4000 bps` of open AR | warning |
| `margin_compression` | margin down `>= 500 bps` vs the preceding equal-length period | warning |
| `ppv_spike` | `abs(net PPV) > 200 bps` of period COGS | warning |
| `stockout_risk` | each replenishment suggestion | warning |
| `pending_proposals` / `unreconciled_bank_lines` | count `>= 1` | info |

A detector that cannot run (e.g. no PPV account) is listed in `skipped` with the reason, never silently dropped.

### 3.5 Brief, `BYOK` Ports & MCP
- `buildDailyBrief` returns `{ asOfDate, kpis, findings, skipped }`, findings ordered by severity then stable ID. Deterministic output is `ozeno_jade`.
- `PulseBriefNarrator` port: narrative text only, always wrapped as `zenith_indigo`; it cannot alter figures.
- `PulseNLTranslator` port: returns `unknown`, accepted only after `PulseQuerySpec` validation; the unexecuted plan is `zenith_indigo`. No provider SDK dependency.
- `PULSE_ZENBLOCK` permissions `["read", "audit"]` (no mutation tools).

---

## 4. Invariants (`Vitest` + `fast-check`, `>= 1,000` runs per property)
- **`I-PULSE-00`** (Slice 0): every posted or reversed entry has a valid `entryDate`; no dated operation lands in a closed period; PG round-trips `entry_date`.
- **`I-PULSE-01`** Determinism and input immutability.
- **`I-PULSE-02`** Foreign tenant/company rows always throw.
- **`I-PULSE-03`** No cross-currency or cross-scale summation.
- **`I-PULSE-04`** Pivot group sums equal the ungrouped total and the matching KPI.
- **`I-PULSE-05`** Revenue/COGS/cash reconcile with `computeTrialBalance` over the same filtered entries.
- **`I-PULSE-06`** Unknown datasets, fields, operators, or extra keys are rejected.
- **`I-PULSE-07`** Narrator and translator output is never `ozeno_jade`.

---

## 5. Out of Scope
PG analytical tables and SQL compiler, server/web wiring, persisting reorder rules and bank lines in `WorkspaceState`, offline natural-language parser (all Slice 2); forecasting; historical open-item aging; per-warehouse valuation; multi-entity consolidation (`OEL`); any import from `enterprise/`.

## 6. Acceptance Criteria
1. Human Gate #1 before any production code.
2. `pnpm run typecheck`, `pnpm run test`, `pnpm run test:pg`, and the web build pass with zero `any`.
3. Dual-license boundary guard passes.
