# Discounts on Invoice Lines — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `modules/accounting`, `modules/crm`, `modules/pulse`, `packages/kernel`, `apps/server`, `apps/web` (`AGPLv3`)
> **Depends On:** [accounting](./accounting.spec.md), [crm](./crm.spec.md), [proposals](./proposals.spec.md), [pulse-slice2](./pulse-slice2.spec.md). Keeps `I-CRM-04`. Adds a discount to `InvoiceLine` and the line math of `accounting.spec.md` §2.2 (`I-ACC-02`); freezing this spec approves that.

## 1. Problem (checked in the code, `eab2a2e`)

When a sales order line has a discount, its invoice line loses the quantity, the price and the discount.

| | Quantity | Price | Discount | Before tax |
|---|---|---|---|---|
| Order line | 2 | 9,000.00 | 10% | 16,200.00 |
| Invoice line today | **1** | **16,200.00** | not shown | 16,200.00 |
| Invoice line after this change | 2 | 9,000.00 | 10% | 16,200.00 |

Totals, tax and the ledger entry are right. Lines without a discount are right too: they keep their quantity and price.

**Why it is so.** `I-CRM-04` requires the invoice to equal the order to the last minor unit, but `InvoiceLine` has no discount. `convertOrderToDraftInvoice` therefore writes a discounted line as one unit at its net amount, which is always exact. It has done so since its first version (`90da08f`). Neither the spec nor a test asks for quantity 1, and no comment or commit message explains it; the reason is read from the code and `I-CRM-04`.

**Why no test caught it.** The `I-CRM-04` test compares totals only, never the lines.

## 2. Rule

**An invoice made from a sales order repeats each order line's description, quantity, unit price, discount and tax rate.** Its totals equal the order's exactly, line by line.

The discount is stored on the invoice line as `discountBps`, as on the order line. Both documents then use the same inputs and the same function, `lineAmounts`, which already takes a discount:

1. `gross = roundHalfUp(quantity * unitPrice)`
2. `discount = roundHalfUp(gross * discountBps / 10_000)`
3. `net = gross - discount`
4. `tax = roundHalfUp(net * taxRateBps / 10_000)`

So exactness and display do not conflict. A reader who rounds in another order can still be off by one minor unit: 1 at 0.05 less 10% is 0.04 here, but 0.05 if 0.045 is rounded once. That is why the invoice also shows the amount of each line (section 4).

## 3. Options

| Option | Exact | Shows quantity, price and discount | Cost |
|---|---|---|---|
| **A. Store the discount on the invoice line (recommended)** | Always | Yes | One column, and one database function restated |
| B. Real quantity at a discounted unit price | **No** | No discount or list price | None. 7 at 19.99 less 15% is 118.94 on the order, but 7 at 16.99 is 118.93. |
| C. Keep today's line and add the order's figures for display only | Always | Yes | Two versions of one line, and a check that they agree |
| D. A full-price line and a negative discount line | No: tax is rounded on two lines instead of one | Yes | Negative prices, which the code and the database refuse |
| E. Read the figures from the order when the invoice is shown | Always | Yes | The document depends on another module's record. An agent with only `accounting:read` may not read orders. |

In a check of 200,000 random lines (quantity 1 to 25, price 1.00 to 2,001.00, discount up to 50%), B missed the order's net amount on 84% of them, by up to 0.12.

## 4. Changes (option A)

| Layer | Change |
|---|---|
| Migration, next free number | `invoice_lines.discount_bps integer NOT NULL DEFAULT 0 CHECK (discount_bps BETWEEN 0 AND 10000)`. `guard_invoice` is replaced with the same function, except that its check of `grand_total` takes the discount off first, rounded as in section 2. |
| `modules/accounting` | `InvoiceLine` and `DraftLineInput` get an optional `discountBps`; left out means 0. `computeInvoiceTotals` validates it and passes it to `lineAmounts`. The draft command saves it and the loader reads it. |
| `modules/crm` | `convertOrderToDraftInvoice` copies every line as it is; the special case for discounts goes. `invoiceSalesOrder` passes the discount on. |
| `modules/pulse` | The report SQL that adds up draft invoices takes the discount off. Posted invoices use their stored total and do not change. |
| `apps/server` | The dashboard and `accounting.invoice.get` return `discountBps` and the net amount of each line, from `computeInvoiceTotals`. |
| `apps/web` | The invoice page gets a "Discount" column, shown when a line has one, and an "Amount" column: after discount, before tax. In a proposal, new document lines leave out "Discount" when it is 0 on all of them. |

- **The ledger does not change.** Revenue is credited with the net amount, as today. There is no separate account for discounts given.
- **Everything that reads invoice totals stays right** (payments, bank matching, foreign currency, the brief), because it uses `computeInvoiceTotals` or the stored total.
- No action gets a new input. Bills cannot be entered with a discount; their lines have 0.

## 5. Existing data

- **Posted and voided invoices stay as they are.** Their lines are immutable and their totals are right. They get discount 0, so they still show one unit at the net amount and still add up. The true quantity is on the sales order, which points to its invoice.
- **They are not rewritten.** That would change a document the customer may already have, and would mean switching off the trigger that protects posted lines.
- **A company that needs a corrected document** voids the invoice and makes a new order, because a voided invoice leaves its order invoiced (`setup.spec.md`).
- **Draft invoices** made before the change keep their lines and can still be posted. The web app and agents never leave one: they invoice and post in one step.
- **Pending proposals that create an invoice or bill** ask for approval once more. The new column makes their changes differ from the stored preview, so the first approval answers `409` with the new preview (`proposals.spec.md` §4). Nothing wrong can be committed.

## 6. Tests (written first, and seen to fail first)

- `I-DISC-01` Random orders with several lines, fractional quantities, discounts from 0 to 100% and scales 0, 2 and 6: each invoice line has the order line's description, quantity, price, discount and tax rate, and each line's net and tax equal the order's. Orders with a total of zero stay refused.
- `I-DISC-02` The same kind of random orders, invoiced and posted in PostgreSQL: the database accepts each one, and the loaded lines equal the order's. This proves that SQL and TypeScript round alike.
- `I-DISC-03` A raw SQL posting whose `grand_total` ignores the discount is refused, and so is a discount below 0 or above 10,000.
- `I-DISC-04` The example in section 1 with 11% tax, through `crm.order.invoice_and_post`: the dashboard and `accounting.invoice.get` show 2, 9,000.00, 10% and 16,200.00. The entry is receivable 17,982.00, revenue 16,200.00, tax 1,782.00, the same as before this change.
- `I-DISC-05` On a database at the previous migration with a posted one-unit invoice, the new migration changes no line except for the new column. The invoice keeps its total and can be paid, and another like it can be voided.
- `I-DISC-06` A draft with a discount has the same total in the SQL report and in `runPulseQuery`.
- `I-DISC-07` A pending proposal stored without the new column answers `409` once, then can be approved.
- The existing `I-CRM-04` test stays as it is and must pass.

## 7. Decisions (approved by the founder, 2027-01-02)

1. **Option A?** Recommended: it is the only one that is exact, complete and keeps one version of the line.
2. **Leave existing invoices as they are?** Recommended, for the reasons in section 5. The alternative is a line of text on old invoices that links to the order; the order step planned in `record-page.spec.md` §3 will already give that link.

## 8. Out of Scope

- A discount on supplier bills and purchase orders, and a discount on a whole document.
- A separate ledger account for discounts given.
- Invoicing part of an order, credit notes, and a printed or PDF invoice.
- An "Amount" column on the sales order page.
