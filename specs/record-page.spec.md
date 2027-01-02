# Layouts, the Trail and Where It Stands — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `packages/kernel`, `apps/server`, `apps/web` (`AGPLv3`)
> **Depends On:** [zenui-v2](./zenui-v2.spec.md), [zenui-v2-1](./zenui-v2-1.spec.md), [proposals](./proposals.spec.md), [hardening](./hardening.spec.md), [identity](./identity.spec.md)
> **Mockup:** "Ozeno layout mockups", reviewed 2027-01-02. Section 9 lists where this spec differs from it.

## 1. Problem (checked in the code, `82ae37b`)

- **A record does not show where it stands.** A sales order page shows its own status. To learn what was delivered, whether the invoice is posted and how much is paid, a person opens Inventory, then Accounting.
- **A record has no history a person can read.** Every command writes audit events, but the only reader is the dashboard, which returns the whole company chain and needs `accounting:read`. `audit_events` has no index on the record.
- **A proposal does not say which record it is about.** The target is inside the `input` JSON or the free-text `subject`.
- **People cannot leave a note on a record.** There is no table for notes.
- **One page cannot open a record on another.** `openPage` takes a workspace only.
- **There is one layout.** The menu is always at the side and takes about 230px from wide tables.

## 2. Rules

1. **A record shows its chain.** Each step says its state in a word and gives the one number that matters.
2. **One timeline, three kinds of line.** What people did and wrote, what agents propose, and what the ledger posted. Each keeps its ZenUI state: a plain word, the dashed Proposed mark, the Posted seal.
3. **The Trail never decides.** It links to the proposal page. Approving and rejecting stay there.
4. **The Trail and the strip show nobody more than the existing pages do,** with one stated exception: the email of a colleague who acted on a record you can open (section 4, "Who did it").
5. **A layout moves the menu and nothing else.** Pages, order, groups, words, focus and permissions are the same in every layout.

## 3. Where it stands (the strip)

A row of steps at the top of a record page, under the title: one `surface` with `line` dividers. The step for the page itself is marked "this page" and is not a link.

### Steps

| Page | Steps, in order | Read from |
|---|---|---|
| Sales order | Order, Delivery, Invoice, Payment | `sales_orders`, `stock_moves.sales_order_id`, `sales_orders.invoice_id`, `settlements` |
| Purchase order | Order, Receipt, Bill, Payment | `purchase_orders`, `stock_moves.purchase_order_id`, `purchase_bill_lines`, `settlements` |
| Invoice or bill | Order (when one points to it), Invoice, Payment | the same links, read from the invoice |

### What a step shows

| Step | Words | Number |
|---|---|---|
| Order | The status word the page already uses, and its date | none |
| Delivery, Receipt | "Nothing delivered yet", "2 of 3 lines delivered", "All delivered" (or "received"). "Nothing to deliver" when no line moves stock. | lines in full, of lines that move stock |
| Invoice, Bill | The number as a link, and its status. Posted gets the seal, "Voided" gets none. "Not invoiced yet" when there is none, "Not billed yet" for a bill. Several bills show their count and total. | total |
| Payment | "Nothing received yet", "Part received", "Paid". For a bill: "Nothing paid yet", "Part paid", "Paid". "Nothing due" when the invoice is voided or missing. | received (for a bill: paid), open, and the earliest due date that is still open |

- The currency is stated once, in the strip's caption.
- Quantities and amounts are `Decimal` and `Money` strings from the server. The web app does no arithmetic on them.
- A sales order whose invoice was voided keeps its own status word, as its page shows today. The Invoice step says "Voided".

### Who sees what

- The route needs the read permission of the page's own record: `crm:read`, `purchase:read` or `accounting:read`. Without it the answer is 403 before any query.
- Each other step needs its own module's read permission: `inventory:read` for delivery and receipt, `accounting:read` for invoice, bill and payment. Without it the step shows only what the order's status already tells ("Invoiced"), with no number, amount or link.

### Opening a record from another page

`App.tsx` gets `openRecord(kind, id)` for `sales_order`, `purchase_order`, `invoice`, `journal_entry` and `proposal`. It opens the record's workspace with that record in view and moves focus to its `h1`. It is in memory, like `openPage`; no URL changes.

- The strip and the Trail use it for every link, and only offer a link when the person may open that workspace.
- When the record is not in the loaded data, the data is loaded once more. If it is still missing, the page says "This record is no longer available."

### API

`GET /api/v1/records/{kind}/{id}/chain`, where `kind` is `sales_order`, `purchase_order` or `invoice`. One read transaction under RLS. The code that knows which documents belong together is in `apps/server`; the kernel and the modules do not import each other for it. Agent tokens are refused, as on every route that does not allow them.

## 4. The Trail

A section of the record page for sales orders, purchase orders, and invoices and bills. It is beside the record from 1440px of viewport width in the side layout and from 1280px in the top layout, and under it otherwise.

### One line is one command run

A command writes several audit events: `crm.order.invoice_and_post` writes `invoice/create_draft`, `sales_order/invoice`, `invoice/post` and its `command/run` event. The Trail shows them as one line.

- `runCommand` adds two fields to the `command/run` payload: `firstSeq`, the `seq` of the first event the run wrote, and `proposalId` when the run came from an approved proposal.
- A run is the events from `firstSeq` to its `command/run` event. A record's Trail shows a run when any of its events belongs to the record's chain (section 3).
- An event outside any run is a line of its own. These are events written by the seed or by an administrator, and events from before this change.
- **Every line has a `seq`:** a run has that of its `command/run` event, a proposal that of its `proposal/submit` event, a note that of its own event (see Notes). Lines are ordered and paged by it, newest first, 20 to a page, then "Show older".

### Sentences, permissions and the seal

A run is described by its last record event that the reader may read. The web app holds the sentence; the stored payload is never sent. A run with no event the reader may read is not sent.

| Event | Sentence | Needs | Journal entry read from |
|---|---|---|---|
| `sales_order/create`, `purchase_order/create` | "Order created" | the order's read | none |
| `sales_order/send`, `confirm`, `cancel`; `purchase_order/send_rfq`, `confirm`, `cancel` | "Order" and the new status word | the order's read | none |
| `sales_order/deliver`, `purchase_order/receive` | "Line 2 delivered" (or "received") | `inventory:read` | `stock_moves.entry_id`, by a new `moveId` in the payload |
| `sales_order/invoice` | "Order invoiced" | the order's read | none |
| `purchase_order/bill` | "Bill matched to the order" | the order's read | none |
| `invoice/create_draft` | "Invoice created" (or "Bill") | `accounting:read` | none |
| `invoice/post`, `post_foreign` | "Invoice posted" (or "Bill") | `accounting:read` | `invoices.posted_entry_id` |
| `invoice/void` | "Invoice voided" (or "Bill") | `accounting:read` | `invoices.reversal_entry_id` |
| `invoice/payment`, `settle_foreign` | "Payment received" (or "paid") | `accounting:read` | `settlements.entry_id`, by the payload's `entryId` |
| `invoice/reverse_payment`, `reverse_settlement` | "Payment reversed" | `accounting:read` | `settlements.reversal_entry_id`, by the payload's `entryId` |

- "Invoice" or "Bill" follows `invoices.direction`.
- **The seal is earned.** A run has the Posted seal when the journal entry named for any of its events is found in the database now. Everyone who is sent the run sees the seal. A delivery or receipt without `moveId` in its payload names no entry and has no seal.
- **Amounts and the link to the journal entry** are sent only with `accounting:read`.
- An event that is not in the table is shown as "Changed", with its time and actor, to roles that may read the page's record.

### Proposals

- **`proposal_subjects`** says which records a proposal is about. Each action definition states them, with the step of the strip it would change.
- A pending proposal is a line with the dashed `agent` edge on `agent-tint`, the Proposed mark, its subject, the agent's reason marked as its words, and one `plain` "Review" button that opens the proposal.
- A rejected, withdrawn or expired proposal is a plain line at the place of its submission. An approved one appears as its run, with "Proposed by the Sales agent, approved by" and the person.
- **The strip** shows a dashed Proposed chip on the step a pending proposal would change. No step's words or numbers change while a proposal is pending.
- **Visibility is the frozen rule plus one.** A proposal line, a chip, and the "Proposed by" words and link on a run are sent only when `proposals.spec.md` section 5 lets this person see that proposal, and the person may read the page's record. The subject follows the same rule as in the proposal list. A person who cannot see a proposal gets no sign that one exists; the run it became is an ordinary line.

### Who did it

Ozeno stores an email for a person, and no name.

- The Trail shows the email of the person who acted, "A former member" when that person has no membership in the company now, and "Ozeno" for the system.
- A new function `ozeno_auth.member_emails(token_hash, tenant, company, user_ids)` returns the emails of the given ids that have a current membership, and only to a session that is itself a member of that company. The server passes only the actors of the lines on the page.
- No role gets the list of members from it. That list stays with the owner.
- Agents are shown by their stored name, under the visibility rule above.

### Notes

- A field labelled "Write a note" and a `plain` button, "Add note". This is an exception to `zenui-v2-1.spec.md` section 3: the record page may already show the `main` button of an open form.
- Under the field: "Everyone who can open this order can read it."
- Plain text, 1 to 2,000 characters, shown as text. A note cannot be edited.
- **A note belongs to one record** and shows only on that record's Trail, not on the other records of the chain.
- **Writing** needs the read permission of that record and at least one permission that is not a read. A viewer reads notes and cannot write them, so the roles of `identity.spec.md` do not change.
- **Removing** is for the author, or a role with `members:manage`. The line stays as "Note removed", and the text is deleted from its row.
- Commands: `note.add.<kind>` and `note.remove.<kind>` for each of the three kinds. Each declares that kind's read permission and makes its second check inside the command.
- Adding writes the event `<kind>/note` on the record, and removing writes `<kind>/note_removed`, both with `{ noteId }` as payload. The commands declare `body` in `privateFields`. The audit log never holds note text.
- The note commands are not in the action registry: an agent cannot propose them, and no MCP tool returns note text.
- A note is never sent to anyone. Ozeno has no email delivery.

### Filter

All, People, Agents, Ledger. The choice is not stored.

- **Ledger:** runs with the seal.
- **Agents:** proposal lines, and runs that came from a proposal the reader may see.
- **People:** notes, and runs by a person that have no seal.

### Database (migration `0014`)

- **`audit_events`:** an index on `(tenant_id, company_id, entity, record_id, seq)`, and a partial index on `(tenant_id, company_id, seq)` where `entity = 'command'`, used to find the run an event belongs to. The chain and its triggers do not change.
- **`proposal_subjects`** `(tenant_id, company_id, proposal_id, entity, record_id, step)`: insert-only, written in the transaction that submits the proposal. `proposals.spec.md` `I-PROP-01` is amended to allow these rows. It is not a business table for the change recorder. Earlier proposals have no rows and do not appear.
- **`record_notes`** `(tenant_id, company_id, id, entity, record_id, author_id, body, created_at, removed_at, removed_by)`: `entity` is one of the three kinds; `body` is null exactly when `removed_at` is set. A trigger allows one update only, the removal. No delete. The add command checks that the record exists. It has the `record_change` trigger and an entry in `TABLE_RULES`.
- Both tables have RLS enabled and forced with the `in_scope` policy.
- `sales_order/deliver` and `purchase_order/receive` payloads gain `moveId`.
- **`ozeno_auth.member_emails`**, as described above.

### API

- `GET /api/v1/records/{kind}/{id}/trail?before={seq}&show={all|people|agents|ledger}`. It needs the read permission of the page's record, and reads by the new indexes, not the whole chain.
- `POST /api/v1/records/{kind}/{id}/notes`
- `POST /api/v1/records/{kind}/{id}/notes/{noteId}/remove`
- Agent tokens are refused on all three.

The kernel gets the two tables, the `command/run` fields and a function that reads runs, proposals and notes for a list of records. Which records form a chain stays in `apps/server`.

## 5. Layouts

### The choice

A third preference, `layout`, beside theme and row height in the account panel: "Menu at the side" (default) or "Menu at the top". It is stored as `oz-layout` in `localStorage` and put on `<html data-layout>` by `public/preferences.js` before React starts. Each browser has its own choice.

### Menu at the top

- One bar on `canvas`, 56px high, that stays at the top while the page scrolls. The page sets `scroll-padding-top` so a focused heading is never under it.
- It holds the logo, the pages in the group order of `zenui-v2-1.spec.md` section 4 with a vertical `line` between groups, and the account button.
- The current page has a 2px `ink` line under it and weight 600. Colour alone never marks it.
- **The account button shows the company's name** in this layout, at most 180px wide, cut with an ellipsis. The panel under it holds the email, the company choice, row height, theme, layout and "Sign out". The current company is always in view.
- **From 1280px** of viewport width the bar shows the pages in one line; it never wraps or scrolls sideways. **Below 1280px** this layout shows the closed "Menu" bar that small screens already have, and opens it the same way. Below 900px both layouts are the same, as today.
- The content keeps its current maximum width and its alignment.
- Focus behaves as at the side: choosing a page moves focus to the `h1` only from the opened "Menu".

## 6. Out of Scope

- **Tasks and reminders**, **watching a record** and **mentions.** They need notifications, which need delivery.
- **Asking a question about a record.** The product has no model of its own; agents reach it over MCP.
- **Agents reading or writing notes**, and the Trail as an MCP read.
- **Messages to customers and suppliers** from a record.
- **A command bar layout** with "go to a page, find a record or ask". It needs search across records.
- **URLs for records, breadcrumbs, and previous and next record.**
- **A company-wide default layout** and any per-person setting stored on the server.
- **Names for people.** The Trail shows emails until a slice adds names.
- **Custom layouts, moving fields or sections, and Studio.**
- **Partial invoicing.** A sales order has one invoice.
- **The Trail on journal entries,** contacts, products, accounts and settings.

## 7. Invariants

- `I-CHAIN-1` For generated orders with deliveries, bills and payments: the delivered and received counts equal the number of lines whose `stock_moves` quantities sum to the ordered quantity, and each amount equals the exact decimal sum of its rows in `invoices` and in `settlements` that are not reversed.
- `I-CHAIN-2` For every role, a step holds a number, amount, date or link only when the role has that step's permission. Without the page record's read permission the route answers 403.
- `I-CHAIN-3` While a proposal is pending, the strip's words and numbers equal those without the proposal.
- `I-TRAIL-1` The Trail returns every run and proposal of the chain and every note of the record that the role may see, each exactly once, in `seq` order across pages, and nothing else.
- `I-TRAIL-2` A run is marked posted if and only if a journal entry named in section 4 for one of its events exists.
- `I-TRAIL-3` No trail response holds an audit payload. No `audit_events` row, the `command/run` event included, holds note text.
- `I-TRAIL-4` The row of a removed note has a null `body`, and no statement can change a note's `body` to another text.
- `I-TRAIL-5` Under another tenant or company, the routes return no run, note or subject row.
- `I-TRAIL-6` A proposal line, a chip, and a run's "Proposed by" words are returned to a person only if the proposal route would return that proposal to them.
- `I-TRAIL-7` A note cannot be added to a record that does not exist, by a role that cannot read it, or by a role that holds only read permissions. It can be removed only by its author or a role with `members:manage`.
- `I-TRAIL-8` An agent token gets 403 from the chain, trail and note routes, and no registered action adds or removes a note.
- `I-TRAIL-9` A trail read touches a number of audit rows bounded by the page size and the size of the chain, not by the company's history.
- `I-TRAIL-10` `member_emails` returns an email only for an id that was asked for and has a current membership in the caller's company, and nothing to a session outside it.
- `I-UI-16` In every layout, each role sees the same pages in the same order, each exactly once.
- `I-UI-17` The Trail holds no `main` button and no button that approves or rejects.
- `I-UI-18` An unknown or missing `oz-layout` value gives "Menu at the side".
- `I-UI-19` The stylesheet shows the top bar's pages only from 1280px, and caps the account button at 180px.

`I-UI-05` to `I-UI-15` stay. Before "ship", the sales order page is viewed in both layouts and both themes at 375, 899, 900, 1279, 1280, 1366 and 1440px, as owner, accountant, sales, warehouse and viewer, and by keyboard alone.

## 8. Delivery

Three PRs, each from `main`:

- **A. Layouts** (`apps/web` only).
- **B. Where it stands:** `openRecord`, the chain route and the strip, without the Proposed chip.
- **C. The Trail:** migration `0014`, the `command/run` fields, subject rows, `member_emails`, notes, the trail route, the section and the strip's chip.

C follows B. A is independent. C changes the kernel's command runner, adds tables with RLS and adds a function to `ozeno_auth`, so it is written by the lead session and gets the risky review before "ship".

Documents that change with the code:

- `docs/ARCHITECTURE.md`: the planned "Record Timeline" line.
- `proposals.spec.md`: `I-PROP-01`, and that an action states its subjects.
- `hardening.spec.md`: the two `command/run` fields.
- `identity.spec.md`: a note that `member_emails` exists and what it returns. The roles and their permissions do not change. Frozen; the founder signs this off.
- `zenui-v2-1.spec.md`: the third preference, the "Add note" exception, and that "The top bar is removed" (section 4) holds for the side layout.

## 9. Differences from the mockup

- No "Quote" step: a quote is the order before it is confirmed.
- One invoice per order, so no "not invoiced yet" amount beside a posted invoice.
- The proposal in the Trail has one "Review" button.
- People are shown by email, not by name.
- In the top layout the company choice is inside the account panel, and the button shows the company's name.
- No "Ask", no "Plan a task", no "Watching" line, no breadcrumb, no command bar.

## 10. Decided at freeze

1. **Emails in the Trail.** A member sees the email of a current member who acted on a record they can open. Nobody but the owner gets the list of members. This adds a function to `ozeno_auth`; the founder signed it off with the freeze.
2. **Who may write a note.** Every role that can read the record and holds at least one permission that is not a read: every role but the viewer. A viewer stays read only, so the roles of `identity.spec.md` do not change.
3. **Removing a note.** The author and roles with `members:manage`.
4. **The name on screen** is "Trail".
5. **Layouts in this slice** are "Menu at the side" and "Menu at the top". A layout that keeps the menu closed at every width is left for later.
6. **The layout is stored per browser.** No preferences table is added.

## 11. Amended after freeze

- **2027-01-02, with PR C:** the Trail's migration is `0016_trail.sql`, because `0014` and `0015` were taken before it was written. A proposal's step is stored as `order`, `goods`, `document` or `payment`, so one word covers a delivery and a receipt, and an invoice and a bill. `invoice/reverse_payment` events gain `entryId`, which the seal is read by.
- **2027-01-02, by the founder:** a bill's steps use the buying words. The Bill step says "Not billed yet" when there is none. The Payment step says "Nothing paid yet", "Part paid" and "Paid", and names its figure "Paid" in place of "Received".
