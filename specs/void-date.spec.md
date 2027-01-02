# Void Date After Payment Reversal — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `modules/accounting`, `packages/kernel` (`AGPLv3`), tests also in `apps/server`
> **Depends On:** [accounting-settlements](./accounting-settlements.spec.md), [setup](./setup.spec.md). Restores `I-SETTLE-02`; changes no frozen rule.

## 1. Problem

An invoice or bill can be voided with a date before one of its payments was reversed.

| Date | Step | Receivable account | Open amount of the invoice |
|---|---|---|---|
| 11 July | Invoice of 100.00 posted | 100.00 | 100.00 |
| 20 July | Payment of 25.00 | 75.00 | 75.00 |
| 21 July | **Void** | **-25.00** | **0.00** |
| 5 August | Payment reversed (entered before the void) | 0.00 | 0.00 |

From 21 July to 4 August the ledger and the open items disagree, which breaks `I-SETTLE-02`. The void cannot be undone. Balances after the last date are right, so a check of final balances does not see it.

`voidInvoice` and the database both check that no payment is still active. Neither compares the dates.

## 2. Rule

**The void date may not be before the latest `reversedOn` of the document's settlements.** The same day is allowed.

- It applies to invoices and bills, in any currency, and to every way a payment is reversed: a reversed payment, an unmatched bank line and a reversed foreign settlement.
- A document that was never paid keeps today's rules: the void date is on or after the posting date, in an open period.
- The date is refused, never moved to a valid one.
- It is slightly stricter than `I-SETTLE-02` needs: a payment made and reversed on one day also blocks an earlier void. One simple rule is worth that.

No other order of dates breaks `I-SETTLE-02`: a payment before posting, a reversal before its payment, a payment after a void and a second reversal are already refused.

## 3. Where it is enforced

| Layer | Change |
|---|---|
| `voidInvoice` in `modules/accounting/src/index.ts` | Throws `InvalidInvoiceError` naming the latest reversal date, after the existing posting-date check. People and agent proposals both pass through it. |
| New trigger on `ozeno.invoices` | Refuses a change to `voided` while a settlement of that invoice has `reversed_on > NEW.voided_on`, with `check_violation`. A small trigger of its own, like `keep_matched_bill` in `0009_orders.sql`, so `guard_invoice` is not restated. |

- The API answers `400`, as it does for a payment reversed before its own date. The message: `Its payment was reversed on 2026-08-05, so it cannot be voided on 2026-07-21`.
- The void form already shows the server's message, so no screen changes.
- The migration takes the next free number. The delivery work already uses `0010`, but neither needs the other, so whichever merges second renumbers.

## 4. Existing data

The migration does not change or reject documents that were already voided too early. Posted entries are never edited, and the product is pre-alpha.

## 5. Tests (written first, and seen to fail first)

- `I-VOID-01` In `accounting-settlements.test.ts`, the random sequences behind `I-SETTLE-02` choose reversal and void dates freely instead of always moving forward. Every accepted sequence keeps `I-SETTLE-02` on each date where something happened. A refused void changes nothing.
- `I-VOID-02` In `subledger.test.ts`, a void on the day before the latest reversal is refused and writes nothing, and a void on the same day works. Cases: an invoice with two payments, the later reversal entered first; a bill paid through a matched bank line; a foreign invoice.
- `I-VOID-03` A raw SQL void dated before a reversal is refused by the database.
- `I-VOID-04` Through `accounting.invoice.void`, the example in section 1 answers `400` with the message above, and the document stays posted.

**Why the tests missed it:** the pure test only moves each invoice's dates forward. `I-FND-03` does choose dates freely, but with 25 random runs it rarely meets this case. It could fail on `main` at any time; this fixes that too.

**To check when built:** the random test for `I-SET-03` has a fixed seed and needs at least one accepted void. Some of its voids will now be refused. If none is left, change how it picks dates, not what it requires.

## 6. Out of Scope

- Repairing documents voided before this change.
- Suggesting a date in the void form.
- The missing test for reversing a payment from a bank account that is now inactive. It belongs to `setup.spec.md`.
- Credit notes, and voiding a bill matched to a purchase order.
