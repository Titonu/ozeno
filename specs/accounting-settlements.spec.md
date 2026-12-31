# Accounting — Dated Settlements & As-Of Open Items — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-01) • **Packages:** `@ozeno/accounting`, `@ozeno/pulse`, `@ozeno/server` (`AGPLv3`)
> **Depends On:** [accounting](./accounting.spec.md), [pulse](./pulse.spec.md) • Lands before Pulse Slice 2.

## 1. Problem

- `Invoice.amountPaid` is a running total. Payment dates exist only on journal entries, which do not reference the invoice, so open AR/AP cannot be computed as of a past date.
- `unreconcileBankLine` reverses the journal entry but does not return or restore the invoices it paid. They stay `paid` while the ledger shows the amount as open.

## 2. Data

```ts
interface InvoiceSettlement {
  readonly entryId: string;      // journal entry that settled
  readonly date: string;         // entry date
  readonly amount: Money;        // invoice currency
  readonly reversedOn?: string;  // date of the reversing entry
}
// Invoice gains: settlements?, postedOn?, voidedOn?
```

Invariant: `amountPaid` equals the sum of settlements without `reversedOn`.

## 3. Writers

| Operation | Change |
|---|---|
| `postInvoice`, `postForeignInvoice` | set `postedOn` |
| `applyPayment`, `settleForeignInvoiceWithFx`, `reconcileBankLineToInvoices` | append a settlement |
| `reverseForeignSettlement` | set `reversedOn` on that entry's settlement |
| `unreconcileBankLine` | **breaking:** takes the affected invoices; returns them with `reversedOn`, `amountPaid` and `status` restored; rejects a missing one |
| `voidInvoice` | set `voidedOn`; rejects an invoice with active settlements (not `amountPaid` alone) |

A reversal date may not precede the date of the entry it reverses. A settlement date may not precede the invoice's posting date (advance payments are out of scope).

## 4. As-Of Rule (Pulse)

`openAsOf(invoice, d)` is zero when the invoice is a draft, `(postedOn ?? issueDate) > d`, or `voidedOn <= d`. Otherwise it is `grandTotal` minus settlements with `date <= d` and not reversed on or before `d`.

`open_ar`, `open_ap`, `overdue_*`, `net_cash_position` and `ar_concentration` use `asOfDate`. The pivot `open_amount` measure stays current state.

## 5. Legacy Data

Rows without settlement records have unknown payment dates. Their unexplained `amountPaid` counts as paid at every date, and the brief lists this in `skipped` with the number of invoices affected. No dates are invented.

## 6. Invariants (`fast-check`, `>= 1,000` runs)

- `I-SETTLE-01` `amountPaid` equals active settlements after any sequence of pay, reverse, reconcile and unreconcile.
- `I-SETTLE-02` For any date `d`, as-of open AR/AP equals the AR/AP ledger balance from entries dated `<= d` (single functional currency).
- `I-SETTLE-03` Reconcile followed by unreconcile restores the invoices' `amountPaid` and `status`.
- `I-SETTLE-04` Server snapshot codec round-trips the new fields and accepts legacy rows without them.

## 7. Out of Scope

Credit notes, unapplied or advance payments, historical FX revaluation of open items, PG tables (Pulse Slice 2).
