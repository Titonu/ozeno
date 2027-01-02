# Pulse Slice 2 — The Daily Brief and Reports — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `modules/pulse`, `modules/accounting`, `packages/kernel` (one column), `apps/server`, `apps/web` (`AGPLv3`)
> **Depends On:** [pulse](./pulse.spec.md), [setup](./setup.spec.md), [mcp-server](./mcp-server.spec.md), [zenui-v2](./zenui-v2.spec.md)
> **Amends:** [pulse](./pulse.spec.md) §3.2 to §3.5, as listed in section 8
>
> **Amended by [reorder-rules](./reorder-rules.spec.md)** (2027-01-02): low stock returns to the brief as the check `stock_low`, which needs `inventory:read` alone.

## 1. Problem

Ozeno can record a sale, a purchase, a payment and a delivery, but it cannot answer "how are we doing?".

- The Today page shows a trial balance to people who may read accounting, and one sentence to everyone else. Nobody is told that a customer is 40 days late.
- `@ozeno/pulse` already calculates these figures and checks, with 41 tests, but nothing uses it: no route, screen or tool.
- It works on whole lists in memory. Using it as it is would load every journal entry on each visit.
- An agent can list invoices a page at a time, but has to add them up itself to answer "who owes us the most?". Models are unreliable at that.

This slice calculates the figures in PostgreSQL and shows them to people on Today and a new Reports page, and to agents through two read tools. **It only reads.** Ozeno still calls no model itself.

## 2. Where the numbers come from

- New read functions in `modules/pulse/src/pg` add up in SQL and return totals, not rows to add up later. They run through `authorizedRead`: permissions checked, one read-only snapshot, row-level security on.
- **The in-memory engine stays as the second opinion.** Tests give both the same records and expect the same answer to the last unit. The server never loads whole lists for Pulse.
- The checks in section 4 are one pure function over the totals, used by both, so a rule is written once.
- Money is added per currency and never across currencies. Rounding is the same as in the documents: a deal is weighted and rounded first, then added.

**Today's date.** Forms already use the person's own date, so the web sends it. The server refuses a date more than one day from its own, which covers every time zone. Agents get the server's date, as in `company.get`. There is no choice of an earlier day: stock value, deals and orders are only known as they are now, and mixing days would mislead.

## 3. The figures

"Now" means as recorded at this moment. "Today" leaves out entries dated later. "Last 30 days" ends today and includes it.

| Figure | As of | Needs |
|---|---|---|
| Cash and bank | today | `accounting:read` |
| Customers owe, and how much of it is late | today | `accounting:read` |
| You owe suppliers, and how much of it is late | today | `accounting:read` |
| Cash after both are settled | today | `accounting:read` |
| Revenue, cost of goods sold, gross margin | last 30 days, next to the 30 days before | `accounting:read` |
| Goods received, not billed yet | today | `accounting:read` |
| Stock value | now | `accounting:read` and `inventory:read` |
| Open deals, weighted by their chance | now | `crm:read` |
| Open purchase orders, as a count | now | `purchase:read` |

- A figure the caller may not see is absent from the answer, not zero or empty.
- A figure that cannot be known says why. It is never shown as zero.
- No role or permission changes.

**Cash needs one new fact.** Nothing says which accounts hold money: a payment may use any active asset account that is not kept for receivables, input tax or stock.

- Accounts get a yes/no "Bank or cash" mark (`is_cash`). Only an asset account can have it, and not one of those three.
- Setup marks Bank and Cash. An existing company marks its own in Settings. Until it does, cash says "Mark your bank and cash accounts in Settings".
- `accounting.account.create` and `accounting.account.update` get the field, so agents can propose it too, as they can for the rest of an account.
- Payments keep working as today. One made through an unmarked account gives a finding, because cash would then be wrong.

## 4. What needs a look

| Check | When | State |
|---|---|---|
| The ledger does not balance | debits and credits differ | Stopped |
| Customers are late | any invoice past its due date; the finding says how much and how many days the oldest is | Needs a look |
| You are late paying | the same, for bills | Needs a look |
| One customer owes most | over 40% of what customers owe, when three or more owe | Needs a look |
| Margin fell | by 5 percentage points or more against the 30 days before | Needs a look |
| Purchase prices drifted | net price variance over 2% of cost of goods sold | Needs a look |
| A payment used an unmarked account | see section 3 | Needs a look |

- A finding is data: its check, its state, the amounts, the days, and the contact or account with its name. The screen and the tool description put it into words. Today's engine writes sentences that hold ids and smallest-unit amounts.
- A check that could not run is listed with its reason, such as "No sales in both periods to compare".
- Purchase prices are checked only when the company has a price variance account. Without one Ozeno refuses to post a variance, so there is nothing to check.
- The limits are fixed in this slice. Settings for them can come when somebody needs other ones.

## 5. Reports

One question at a time, built from fixed lists. There is no free text, formula or SQL in it.

| About | Group by | Show | Dates | Needs |
|---|---|---|---|---|
| Ledger | account, account type | debit, credit, net, lines | entry date | `accounting:read` |
| Invoices and bills | direction, status, contact | total, paid, unpaid, count | issue date | `accounting:read` |
| Deals | stage, stage kind, contact | value, weighted value, count | expected close | `crm:read` |
| Purchase orders | supplier, status | total, count | order date | `purchase:read` and `accounting:read` |
| Stock value | product | value, layers | received date | `accounting:read` and `inventory:read` |

- Also: by day, month, quarter or year; filters on the same fields; sorting; 100 rows by default and 1,000 at most.
- Drafts, voided invoices and cancelled orders are left out unless the question filters on status, as today.
- Rows carry names next to ids: account code and name, contact, stage, product.
- **The totals cover every row that matched**, also when the list is cut short, and the answer says when it is.
- Each name in the question maps to a fixed piece of SQL. Values are always parameters. An unknown name is refused, not ignored.
- A report may run for 5 seconds. After that it stops and says to choose a shorter period. One heavy question must not hold a connection that others need.
- Grouping deals by the person who owns them is left out: names of members are only shown to those who manage members.

## 6. Routes and tools

| For people | For agents | Gives |
|---|---|---|
| `GET /api/v1/brief?today=YYYY-MM-DD` | `pulse.brief.get` | the figures, what needs a look, what could not be checked |
| `POST /api/v1/reports` | `pulse.report.run` | rows and totals |

- The routes are for signed-in people, like the dashboard. Agents use `/mcp`.
- Any read permission gives the brief, holding only what the caller may see. A report on something the caller may not read is refused.
- The tools follow [mcp-server](./mcp-server.spec.md) §4 to §6: money as decimal and smallest-unit text with its currency, a description on every field, the same errors, never an email or phone number.
- A bad date or question answers `400` and names the field. Another company answers `403`.

An agent that turns "who owes us most this quarter?" into a report question, and explains the answer, does what Pulse's two unused model ports were for.

## 7. Web

**Today** becomes the brief:

- The heading says how many things need a look, or that nothing does. The findings follow, stopped ones first, each with a link to the page where it can be handled.
- Then the figures, in groups: money, last 30 days, stock and orders, deals. They are plain rows with aligned numbers.
- One line keeps today's proof that the ledger balances. The full trial balance stays on Accounting.
- Setup and the notice about waiting proposals stay as they are. If the brief fails to load, the page says so and the rest keeps working.

**Reports** is a new page under Work, for people who may read accounting or deals:

- It opens on a ready question the person may ask: sales by month, or deals by stage.
- Choices for what it is about, what to show, how to group, and the dates. The answer is a table with totals.

**Settings:** the account form gets "Bank or cash", and the accounts list shows it.

Colours follow the contract. Figures are ink. Jade appears only on the line that proves the ledger balances. Nothing here is proposed by an agent, so there is no Indigo. Findings use the existing marks and words.

## 8. What changes in the frozen Pulse spec

1. Periods are the last 30 days against the 30 before, where the caller used to choose.
2. "One customer owes most" needs three customers who owe. With two, one of them always owes at least half, so the check would always fire.
3. Findings are data, not sentences.
4. Waiting proposals leave the brief: Today already shows them, and `proposal.list` gives agents their own.
5. Anything late needs a look. The step at 30 days goes, because the design has no mark for a milder state and the days are shown anyway.
6. Purchase prices are not listed as "could not be checked" when there is no price variance account (section 4).
7. Report rows carry names and totals, and deals are no longer grouped by owner (section 5).
8. Reorder alerts and unmatched bank lines leave the brief, because nobody can enter a reorder rule or a bank line yet. A check that can never run is noise.
9. The model ports (`narrateBrief`, `translatePulseQuery`) and `PULSE_ZENBLOCK` are removed. Nothing uses them. `I-PULSE-07` goes with them.

## 9. Database

One migration: the `is_cash` column with its asset-only rule, permission for the app to update it, and any index the measurements show is needed. No new table and no stored totals: a stored total can be wrong, and a fresh one cannot be out of date.

Before PR A is presented, the brief is measured on 100,000 journal entries, and the time is reported. The aim is under half a second.

## 10. Invariants (real PostgreSQL, unless marked)

- `I-PULSE-08` For the same records, the brief from SQL equals the one from the in-memory engine. Random histories include voids, reversed payments, part payments and later-dated entries.
- `I-PULSE-09` The same holds for every report question, for random questions and records.
- `I-PULSE-10` No brief or report changes a row, a counter or the audit log.
- `I-PULSE-11` Each role, and an agent with any set of permissions, gets exactly the figures, checks and reports in sections 3 to 5. Nothing it gets holds a cost without `accounting:read`.
- `I-PULSE-12` No answer holds another company's data, also when a filter names an id from it.
- `I-PULSE-13` Cash equals the balance of the marked accounts in the trial balance to today. What customers and suppliers owe equals the unpaid amounts on their documents to today.
- `I-PULSE-14` Report totals equal the sum of all rows, also when only some are returned.
- `I-PULSE-15` Unknown names, extra fields, bad dates and SQL in any value are refused or treated as plain text.
- `I-PULSE-16` (web) No id or smallest-unit amount appears on Today or Reports, and every finding has a mark and a word.

`I-PULSE-01` to `06` stay.

## 11. Delivery (each PR keeps CI green)

| PR | Content |
|---|---|
| A | The bank or cash mark, the brief in SQL, its route and tool, the Today page (sections 3, 4 and 8) |
| B | Reports in SQL, their route and tool, the Reports page (section 5) |

The README and the architecture page are updated with each.

## 12. Out of scope

- Reorder rules, bank lines and their screens. Each needs its own actions first.
- Charts, exports, saved or scheduled reports, and sending the brief by email.
- Opening the records behind a report row.
- Forecasts, budgets, earlier days, and figures across several companies.
- Running a model inside Ozeno.
- Paging or shrinking the dashboard that the other pages load.

## 13. Decided at freeze

1. **The period is the last 30 days against the 30 before.** A month to date is nearly empty on the 1st, and comparing it with the days just before says little.
2. **A mark on the account says it is cash.** Guessing from past payments would miss an account that only has an opening balance.
3. **The two unused model ports are removed.** Agents connected over MCP now do both jobs. They can return if Ozeno ever calls a model itself.
4. **Reorder rules come later, as the next small slice.** Low-stock warnings are useful, but they need a new action and a screen, which is work of its own.
