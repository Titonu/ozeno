# Reorder Rules — What Is Running Low — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `modules/inventory`, `modules/pulse` (the shared SQL), `modules/crm`, `modules/purchase`, `packages/kernel` (one constraint), `apps/server`, `apps/web` (`AGPLv3`)
> **Depends On:** [inventory-slice2](./inventory-slice2.spec.md), [setup](./setup.spec.md), [mcp-server](./mcp-server.spec.md), [zenui-v2-1](./zenui-v2-1.spec.md), pulse-slice2
> **Amends:** [inventory-slice2](./inventory-slice2.spec.md) pulse-slice2, [mcp-server](./mcp-server.spec.md) and [setup](./setup.spec.md), as listed in section 8

## 1. Problem

Ozeno knows what is in stock, but not how much there should be, so nobody is told that something is running out.

- The rule for a minimum and a target exists in `@ozeno/inventory`, with its table, but no action, route or screen can enter one.
- The existing calculation counts goods on order only if the caller passes them in, and does not count goods already sold but not delivered.
- The command behind the table is not ready to use. It accepts two rules for one product and place, and a change to a saved rule would be refused by the database, because it writes two columns the app may not update (read from the code, not yet run).

This slice lets people set a minimum and a target for a product's stock, and shows what is low. It orders nothing. It is built on the daily brief, so it starts once that is on `main`.

## 2. Rules

A rule belongs to one product and one stock location. There is at most one for each pair. In this slice the location is always the default stock location ([setup](./setup.spec.md) §3): the warehouse's stock room, or in a company without a warehouse record, such as the demo, the first active internal location by code. It is where receipts and deliveries go when nobody says, and no action can create another. So nobody chooses a place (section 13).

| Field | Meaning |
|---|---|
| Minimum (`minQty`) | Below this the product is low. Zero or more |
| Target (`targetQty`) | What to fill up to. Not below the minimum. Stored in `max_qty` |
| Multiple (`multipleQty`) | Optional. The quantity to order is rounded up to it, such as a box of 12. Above zero |

Quantities are decimal text with up to six decimals, never JavaScript numbers.

- The product is active.
- The stored supplier column stays unused (section 13).

## 3. Actions

| Action | Permission | Agent | Does |
|---|---|---|---|
| `inventory.reorder_rule.set` | `inventory:write` | yes | Creates the product's rule, or changes it, or brings back a removed one |
| `inventory.reorder_rule.remove` | `inventory:write` | yes | Switches the rule off |

- Input of `set`: `productId`, `minQty`, `targetQty`, optional `multipleQty`. It replaces the whole rule: a multiple left out is cleared.
- Input of `remove`: `productId`. Without an active rule for the product it is refused.
- The product names the rule, so sending the same request twice changes nothing more. Neither action takes an `id`. An agent that proposes a change to nothing gets the usual "This action changes nothing".
- `set` is refused for an inactive product. `remove` is not.
- The audit event holds the ids and the quantities.
- An agent proposes both. The approval subject names the product and the levels, such as "BOLT-10 Titanium Bolt: minimum 5, target 20". It holds no price or cost. The preview labels the stored `max_qty` "Target".

No role or permission changes. Today `inventory:write` belongs to owners and warehouse staff.

## 4. What counts as low

For each active rule whose product is active:

```
held     = on hand − reserved − to deliver
expected = held + on order
to order = target − expected, rounded up to the multiple
```

| State | When | Means |
|---|---|---|
| Low | `expected < minimum` | Order more. Only this state has a quantity to order |
| Waiting | `held < minimum ≤ expected` | Enough is on order, but it has not arrived |
| Enough | `minimum ≤ held` | Nothing to do |

A waiting rule is **late** when one of the open purchase orders for the product is past its expected date, or has none and was ordered more than 30 days ago.

| Part | What it adds up |
|---|---|
| On hand, reserved | Stock moves and active reservations at the rule's location |
| On order | Ordered less received, on purchase orders that are confirmed or partly received |
| To deliver | Ordered less delivered, on sales lines that name the product, on orders that are confirmed or invoiced. An order whose invoice was voided adds nothing |

- Exactly at the minimum is not low. `held` and `expected` can be below zero.
- Draft and sent sales orders, drafts and requests for quotation to suppliers, and cancelled orders count for nothing.
- A product without a rule is never low.
- Dates on orders do not change what is counted, only whether a wait is late.
- Orders do not name a location. All of "on order" and "to deliver" counts at the default stock location.

**One rule written once.** The formula stays a pure function in `@ozeno/inventory`. It takes the rules, the stock records and the open order lines with their status and dates, not totals, so the choice of what counts is tested too. The server calculates the same in SQL, in `@ozeno/pulse/pg`: that package may read every module, and the brief and the lists need the same rows. A test gives both the same records.

**Known limits.**

- A supplier who delivers short leaves the rest "on order", because a partly received order cannot be closed. The row shows as waiting, then late, until somebody orders more and the product is no longer short.
- A sales order left "invoiced" after its invoice was voided still appears in the delivery list, though it no longer counts here.
- Nothing reserves stock for a sales order today. If something does later, it must not count the same goods again as "to deliver".
- Stock kept in a location inside the default one is not counted. No action can create such a location; the demo's bin is empty.

## 5. Reading

A row holds: product id, code, name and unit; minimum, target, multiple; on hand, reserved, on order, to deliver, expected; the state; whether a wait is late, and since which date; and to order when low.

- People get the rows in the dashboard, under `inventory:read`.
- Agents get `inventory.reorder.list`, permission `inventory:read`: paged as in [mcp-server](./mcp-server.spec.md) §4, by product code, with filters for text, product and state.
- Removed rules, and rules of inactive products, are not listed. Reactivating the product brings its rule back.
- A row holds no price, cost, supplier or order number. It needs no `accounting:read`.
- "On order" and "to deliver" are totals. Roles that may not read purchase or sales orders see them (section 13).

## 6. The daily brief

Low stock returns to the brief as one finding.

- Check `stock_low`, state "needs a look": how many products are low, how many are waiting and late, and the first three by code, low ones first, with their names. It links to Inventory.
- A wait that is not late is not in the brief: somebody has already ordered.
- It needs `inventory:read` alone, so warehouse staff get it. Today the brief only checks anything for readers of accounting, so that changes.
- With nothing low or late, there is no finding and nothing under "could not be checked".
- `pulse.brief.get` returns the same finding.

## 7. Web

**Inventory** gets a section "Stock levels", above "Stock by location".

- Columns: code, product, on hand, on order, to deliver, expected, minimum, target, to order, state. Low rows come first, then late ones. Low and late carry the "needs a look" mark with the words "Low" and "Late". Waiting is the word "Waiting" alone.
- "Set stock level" is a `plain` button in the heading, for people with `inventory:write`. It opens a form: product, minimum, target, multiple. Choosing a product that has a rule fills the form with it.
- A row has "Edit" as a `link` and "Remove" as a `danger` button, which acts at once. Setting the level again brings it back.
- Empty: "No stock levels yet. Set one to be told when a product runs low."

Colours follow the contract. Figures are ink. The preview of an agent's proposal is Indigo, as all previews are.

## 8. What changes in frozen specs

1. [inventory-slice2](./inventory-slice2.spec.md): the calculation takes open order lines and subtracts "to deliver"; `expected` may be negative (`I-INV2-04`). There is one rule for each product and location, removed or not.
2. pulse-slice2: reorder alerts return (§8 item 8, §12); a finding now reaches readers without accounting (§4, `I-PULSE-11`); the in-memory engine takes sales orders and rules (`I-PULSE-08`). Unmatched bank lines stay out.
3. [mcp-server](./mcp-server.spec.md) §4: one more read.
4. [setup](./setup.spec.md) §2: `set` can create a record and takes no `id`.

## 9. Database

One migration, with the next free number at build time:

- `reorder_rules` gets a unique constraint on tenant, company, product and location. Only module code can have written rows so far. If two exist for a pair, the migration stops and changes nothing.

No new table, column or permission for the app. The change recorder and the preview rule for `reorder_rules` already exist. An index is added only if measurement shows it is needed.

The command updates only the levels and the on/off flag of an existing rule.

## 10. Invariants (real PostgreSQL, unless marked)

- `I-REORD-01` For random histories of receipts, deliveries, write-offs, reservations, voided invoices and orders in every status and of any date, each row from SQL equals the pure calculation over the same records, to the last unit.
- `I-REORD-02` (pure) Every rule is in exactly one state, as in section 4. A low rule's quantity to order is at least `target − expected`, and with a multiple it is the smallest multiple that is.
- `I-REORD-03` Any sequence of `set` and `remove`, also two at once, leaves at most one row for each product and location. Sending one twice gives the same rule.
- `I-REORD-04` Every role and agent permission list may do exactly what sections 3, 5 and 6 say. A refused call writes nothing.
- `I-REORD-05` No action, row or finding shows or changes another tenant's or company's data, also with its product id.
- `I-REORD-06` No answer, preview or subject from this slice holds a price or a cost.
- `I-REORD-07` No `set`, `remove` or read changes stock, an order, the ledger or a number counter.
- `I-REORD-08` Approving a proposed `set` or `remove` commits exactly the preview.
- `I-REORD-09` A bad quantity, a target below the minimum, a multiple of zero or an inactive product is refused, and the field is named.
- `I-REORD-10` The brief counts exactly the rows that `inventory.reorder.list` shows as low and as late, from SQL and from the in-memory engine alike.
- `I-REORD-11` (web) No id appears in the section, and every low or late row has a mark and a word.

## 11. Delivery (each PR keeps CI green)

Both start once the daily brief is on `main`: it brings `@ozeno/pulse/pg`, and it removes the code that calls the calculation today.

| PR | Content |
|---|---|
| A | Sections 2 to 5 and 7: the constraint, the two actions, the read, the Inventory section |
| B | Section 6 |

The README and the architecture page are updated with each.

## 12. Out of scope

- Ordering: no draft purchase order is made or filled in (section 13).
- A preferred supplier, lead times, safety stock, forecasts and suggestions from sales history.
- Rules at other locations, one minimum for the whole company, new warehouses or locations, and transfers.
- Closing a partly received purchase order.
- Reservations made by sales orders.
- Notifications by email or chat, and setting many rules at once or from a file.

## 13. Decided at freeze

1. **Counted: stock less reservations, plus open purchases, less open sales.** With available stock alone, an item stays low after it was reordered, and is not low when all of it is already sold.
2. **Rules sit at the default stock location only.** Nobody can create a second one. The table keeps the column, so other locations can follow without a migration.
3. **Two actions, `set` and `remove`, named by the product.** One rule per product leaves nothing for a rule id to say.
4. **Agents may propose both.** A person approves each, and no money or stock moves.
5. **No draft purchase order.** Filling in the order form is a good next step once rules are in use.
6. **An order multiple, no preferred supplier.** A supplier does nothing until something uses it to fill an order.
7. **The brief reports low products and late waits.** With low alone, a delivery that came short can hide a shortage for good.
8. **Anyone with `inventory:read` sees the open-order totals.** They are quantities without names or prices. Sales staff therefore see how much of a product is on order.
9. **`remove` switches the rule off and keeps the row,** as nothing else in Ozeno is deleted.
