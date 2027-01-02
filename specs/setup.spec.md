# Company Setup and Everyday Actions — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `packages/kernel`, `modules/*`, `apps/server`, `apps/web` (`AGPLv3`), `packages/zenui` (`MIT`) if a control is missing
> **Depends On:** [foundation](./foundation.spec.md), [hardening](./hardening.spec.md), [proposals](./proposals.spec.md), [zenui-v2](./zenui-v2.spec.md)
>
> **Amended by [reorder-rules](./reorder-rules.spec.md)** (2027-01-02): `inventory.reorder_rule.set` can create a record and takes no `id`, because the product names it.
>
> **Amended by [demo-company](./demo-company.spec.md)** (2027-01-02): section 3 no longer names the demo as a company without a warehouse record. The demo now runs `company.setup`.

> **Amended by:** [zenui-v2-1](./zenui-v2-1.spec.md) (2027-01-02): "Each list gets one main button" in section 7 now reads "one button in its heading", in the `plain` kind.

## 1. Problem

A new company is empty and stays empty. It has no accounts, fiscal periods, customers or products, and no route or screen can add them. Only the demo seed can. People can advance a deal, invoice an order, and receive and bill a purchase, but they cannot create any of those records or record a payment. Selling goods never reduces stock.

After this slice, an owner with a new company can reach a paid sale and a paid purchase in the browser, without the seed or a terminal. An agent can propose the same everyday actions.

Creating the company itself stays in the `admin` tool.

## 2. One action, two callers

This amends [proposals](./proposals.spec.md) sections 2 and 7: more actions are registered, and the direct action routes become one.

- Every action here is one command, used by people directly and by agents through a proposal. There is no second version for agents.
- People call `POST /api/v1/actions/:name` with the command's input. It replaces the four separate action routes, which are removed. The purchasing settings route stays.
- An agent token still gets `403` there. It can only propose.
- **Retries:** an action that creates a record accepts an `id`, a UUID chosen by the caller. The web app always sends one. Using an id twice is refused with `409`, so a lost answer cannot create the record twice. This includes payments and journal entries.
- New documents use the company's currency. Foreign currency stays out.

## 3. Setup

`company.setup`, permission `company:configure` (owner only, never an agent). One transaction creates everything a company needs to post:

| Input | Creates |
|---|---|
| First month of the fiscal year | 12 monthly periods, all open |
| Warehouse code and name | The warehouse, plus one supplier, one customer and one stock loss location |
| Nothing | The starter accounts, posting and inventory settings, and the default deal stages |

- It runs once. A company that already has an account, a period or a location is refused with `409`, and nothing changes.
- **Starter accounts:** one short, neutral list for a trading company: bank, cash, receivable, payable, input and output tax, inventory, stock interim, equity, opening balance, sales, cost of goods sold, stock loss and general expenses. Names and codes can be changed afterwards. It is not a statutory chart for any country.
- `posting_settings` gains `sales_account_id` and `opening_balance_account_id`. Sales people cannot read accounts, so an order line uses the sales account without asking.
- **Default stock location:** a warehouse's stock location. Today the first code in the alphabet wins, which for a new warehouse is its root, not its stock room. A company without a warehouse record keeps today's rule.

## 4. Actions

"Agent" means the action may be proposed.

| Action | Permission | Agent |
|---|---|---|
| `crm.contact.create`, `crm.contact.update` | `crm:write` | create only |
| `purchase.contact.create`, `purchase.contact.update` | `purchase:write` | create only |
| `inventory.product.create`, `inventory.product.update` | `inventory:write` | yes |
| `accounting.account.create`, `accounting.account.update` | `accounting:write` | yes |
| `accounting.period.open_year`, `accounting.period.close` | `accounting:close_period` | no |
| `crm.opportunity.create` | `crm:write` | yes |
| `crm.order.create`, `.confirm`, `.cancel` | `crm:write` | yes |
| `crm.order.deliver_line` | `inventory:write` | yes |
| `purchase.order.create`, `.confirm`, `.cancel` | `purchase:write` | yes |
| `accounting.bill.post` (an expense without a purchase order) | `accounting:write` | yes |
| `accounting.payment.record`, `accounting.payment.reverse` | `accounting:write` | yes |
| `accounting.invoice.void` | `accounting:write` | yes |
| `accounting.journal.post` | `accounting:write` | yes |
| `accounting.opening_invoice.post` | `accounting:write` | yes |
| `inventory.opening_stock.post` | `inventory:write` and `accounting:write` | yes |
| `inventory.stock.write_off` | `inventory:write` | yes |

No role or permission changes.

### Contacts, products, accounts

- A contact is one record that can be both customer and supplier. Sales and purchasing each have their own action because their permissions differ. Both run the same code.
- Products are costed by FIFO or average. Standard cost stays out, because it also needs price-variance handling, and so does lot and serial tracking. Costing method and unit cannot change after creation.
- Records are never deleted. They can be made inactive. **New: an inactive contact or account is refused on new documents and entries.** Today only products and locations are checked. Payments, voids and reversals of earlier documents still work.
- An account used by the posting or inventory settings cannot be made inactive.

### Orders

- Sales and purchase orders get a **number**, assigned by the database when the order is created. Existing orders are numbered in date order by the migration. Screens show the number, never the id. Like invoice numbers, a preview shows "assigned on approval".
- An order is created as a draft. Its lines cannot be edited, as today: a mistake is cancelled and entered again.
- A confirmed order can now be cancelled while nothing is delivered, received, billed or invoiced.
- A purchase line always uses the stock interim account, so it is not asked for. Services and expenses go through `accounting.bill.post`.

### Selling stock

- A sales line may name a product. `sales_order_lines` gains `product_id` and `delivered_qty`. Lines without a product, such as services, need no delivery.
- `crm.order.deliver_line` moves stock out to the customer and posts cost of goods sold, through the stock code that exists today. Partial deliveries are allowed.
- Delivery and invoicing are independent. An order can be delivered once it is confirmed, before or after its invoice.
- The database checks at commit that `delivered_qty` equals the stock moves behind it and never exceeds the order, as it already does for purchase receipts.
- Warehouse staff cannot read sales. They get a list of lines to deliver with order number, customer, product and quantity, and no prices: `GET /api/v1/deliveries`, permission `inventory:read`.

### Payments and corrections

- Recording a payment books money that already moved. Ozeno never moves money, and the screen says so.
- The bank or cash account must be an active asset account other than receivable, inventory or input tax.
- A wrong payment is reversed, never edited. An invoice or bill can be voided once its payments are reversed.
- **A bill matched to a purchase order cannot be voided in this slice.** The order would still count it as billed, and no new bill could be entered. This needs credit notes, which come later.
- Voiding the invoice of a sales order leaves the order invoiced. The new invoice comes from a new order.

### Opening balances

- `accounting.journal.post` is a balanced entry with a memo. It refuses the receivable, payable, inventory and stock interim accounts, because those must agree with the documents behind them.
- `accounting.opening_invoice.post` brings in one unpaid customer invoice or supplier bill, with its original date and due date. It posts against the opening balance account, without tax, on a date in an open period.
- `inventory.opening_stock.post` brings in stock at a given unit cost, against the opening balance account. The stock interim account ends unchanged.

### Periods

- `open_year` opens the 12 months after the last period. `close` closes the oldest open period only and cannot be undone. The screen asks for confirmation.

## 5. Contact details and the audit log

The audit log can never be edited, and today it stores each command's whole input. Names, emails and phone numbers must not get in.

- A command can declare **private fields**. The audit event then records that the field was set, not its value. The three contact fields are private: name, email and phone.
- Records carry the details; the log carries their ids.
- Proposals cannot be deleted either. So an agent may propose a contact's name, which the approver must see, but **not an email or phone number**: that input is refused with `400`. A person adds them afterwards. An agent cannot propose a contact update, because the preview would keep the details the contact already has.
- A test fails if an action writes to `parties` without declaring these fields private.

## 6. Approvals list

The list shows only the action, so several waiting receipts look alike. Each action now gives a **subject**, such as "PO 12, Apex Industrial Supply, 10 Titanium Bolt". It is stored with the proposal and contains no prices or costs. Earlier proposals show none.

## 7. Web

- **First use:** an owner of an empty company sees the setup form in place of Today. Other roles are told that the owner has to finish setup.
- **Settings** (owner, accountant): accounts, periods and, for the owner, the purchasing limits that so far have only an API.
- **Contacts:** a new page. Products join Inventory.
- Each list gets one main button, such as "New order". Forms open as a page, keep what was typed when the server refuses, and mark the field that is wrong.
- Totals shown while typing come from the same exact functions the server uses, never from floating-point numbers. The server's figures are the ones that count.
- Names and numbers replace ids everywhere, including Approvals.
- Demo values leave the code: the fixed `2150-stock-interim` account on Purchasing and the fixed stage ids on Sales. A deal can move to any stage, and "Lost" asks for a reason.
- The colour rules hold. A draft has no Jade, and nothing a person types is Indigo.

## 8. Storage

- `posting_settings`: `sales_account_id`, `opening_balance_account_id`, both optional for companies that exist already. An action that needs a missing one says which and where to set it.
- `sales_orders` and `purchase_orders`: `number`, unique per company.
- `sales_order_lines`: `product_id`, `delivered_qty`. `stock_moves`: the sales order line it delivers.
- `proposals`: `subject`.
- The order rules allow cancelling a confirmed order under the conditions in section 4, and refuse lowering `delivered_qty`.
- The order rules refuse any change but the status today, so the migration numbers existing orders before the new rules apply.
- No new business table. The change recorder covers the new columns without changes.

## 9. Invariants (real PostgreSQL)

- `I-SET-01` Setup creates everything or nothing, and runs once, also when two requests arrive together.
- `I-SET-02` From an empty company, using only the actions above, the whole path works: setup, contact, product, purchase, receipt, bill, payment, sale, delivery, invoice, payment. The trial balance balances and stock interim ends at zero.
- `I-SET-03` Any random sequence of these actions keeps the ledger balanced, the inventory account equal to the stock value, and the receivable and payable accounts equal to the unpaid documents.
- `I-SET-04` For every action and role, a caller without the permission is refused and nothing is written.
- `I-SET-05` Every action marked "yes" can be proposed, and approving it commits exactly the preview. Every other action is refused to agents.
- `I-SET-06` No contact name, email or phone number appears in any audit event, and no email or phone number in any proposal or preview.
- `I-SET-07` Sending the same create twice makes one record.
- `I-SET-08` Delivered quantity never exceeds the order or the stock, also with two deliveries at once.
- `I-SET-09` No inactive contact, account or product is used by a new document.
- `I-SET-10` Without `accounting:read`, no answer shows a cost. The delivery list shows no price.
- `I-SET-11` A reversed payment or voided invoice leaves every account as if it had never been posted, with both entries still in the ledger.

## 10. Delivery (each PR keeps CI green and is usable by itself)

| PR | Content |
|---|---|
| A | Sections 2, 3, 5 and 6, with new actions registered as they are built; contacts, products, accounts and periods, with their screens |
| B | Orders, expense bills, payments, corrections and opening balances, with their screens |
| C | Selling stock, write-offs, and the delivery list and screen |

Each PR adds the columns it needs: `0008` in A, and its own migration in B and C.

## 11. Out of Scope

- Creating a company or signing up in the browser.
- **Statutory charts and tax codes by country.** Tax is a percentage typed on each line. An Indonesian chart and PPN rules need checking by an Indonesian accountant.
- Credit notes, returns, and voiding a bill that is matched to a purchase order.
- Foreign-currency documents, bank import and matching, standard cost, lot and serial tracking, stock counts that find extra stock, transfers and extra warehouses.
- Printing, PDF and sending documents, and importing from files.
- Paged lists and small reads for agents, which come with the MCP server slice.
- Undoing a closed period, and showing who decided a proposal.

## 12. Decided at freeze

1. Fiscal periods are monthly, 12 at a time.
2. Agents may propose only a contact's name, never an email or phone number.
3. Selling stock (PR C) is part of this slice.
