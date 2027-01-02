# Page Loading — Each Page Loads What It Shows — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `packages/kernel`, `modules/*` (read functions), `apps/server`, `apps/web` (`AGPLv3`)
> **Depends On:** [mcp-server](./mcp-server.spec.md) (paged reads), [pulse-slice2](./pulse-slice2.spec.md) (totals in SQL), [record-page](./record-page.spec.md), [reorder-rules](./reorder-rules.spec.md)

## 1. Problem (read and measured at `a8ca918`)

Every page waits for one request, `GET /api/v1/dashboard`. It returns every record of the company that the reader may see, and runs again after every save.

Measured on a laptop, for a company with 20,000 journal entries, 10,000 invoices and 500 contacts, and almost no orders or stock:

| | Time on the server | Size |
|---|---|---|
| The whole dashboard | 4.9 to 6.4 s | 23 MB |
| of which invoices | 4.6 to 4.8 s | 10 MB |
| of which journal entries | 0.5 s | 13 MB |
| One page of 50 invoices, by the read agents use | 6 to 10 ms | 0.01 MB |

The causes:

- **Invoices:** for each invoice, the code searches the lines of all invoices. Twice the invoices take about four times as long.
- **Invoices, again:** the list sends every invoice id as a query parameter, and PostgreSQL takes 65,535 at most. With 66,000 invoices the query fails, and a person who may read accounting cannot open any page.
- **Orders and deals:** the code runs one or two queries for each record, so 10,000 orders take about 20,000 queries.
- **Stock:** all stock moves are searched once for each product and place. They are also sent to the browser, where no page uses them.
- **Audit log:** the whole log is read and verified on every load, although one section of one page shows it.

## 2. Rules

1. A page asks only for what it shows. A list that grows with the company comes in pages.
2. The server sorts, filters, adds up and names. The browser never adds up a list to show a total, because it holds only a part.
3. The same paged queries choose and order the rows for people and for agents. Each has its own fields: people see a contact's email and phone, and agents never do. No agent answer gains a field.
4. **No role sees more than today.** A field or a name is sent only if this role gets it from the dashboard today. This holds for rows, records, proposals and errors.
5. A section that fails to load says so in its own place. The menu and the other sections keep working.

## 3. What the server offers

All are `GET` under `/api/v1`, for signed-in people, in one read-only transaction under RLS. Agent tokens are refused, because agents read at `/mcp`.

| Route | Returns | Permission |
|---|---|---|
| `workspace` | Currency, decimals, role, `needsSetup`, default accounts, and the short lists | Any read; each part as today |
| `lists/{list}` | One page of a list | In the next table |
| `records/{kind}/{id}` | One whole `sales_order`, `purchase_order`, `invoice` or `journal_entry` | As its list |
| `trial-balance` | The balance of each account, added up in SQL | `accounting:read` |
| `audit-log` | One page of events, newest first, with the record's name | `accounting:read` |
| `audit-log/check` | Whether the chain verifies, and up to which event | `accounting:read` |

**Short lists** are set by hand: accounts, fiscal periods, deal stages and stock locations. Each holds 2,000 rows at most. A longer one is reported in its own field of the answer, and only the sections that need it say so. It is never cut short without a word, and never stops the other pages.

**Lists**

| List | Order | Also carries, beyond the agent read | Permission |
|---|---|---|---|
| `contacts` | Name | Email, phone | `crm:read`, `accounting:read` or `purchase:read` |
| `products` | Code | Unit, costing method, barcode; filter `inStock` | `inventory:read` |
| `stock` | Code, then place | | `inventory:read` |
| `stock-levels` | Low, then late, then code | Comes whole, 2,000 rows at most, with a search. Takes `today` | `inventory:read` |
| `cost-layers` | Product code, then oldest | New; no agent read exists | `inventory:read` and `accounting:read` |
| `deliveries` | Order number, then line | What is in stock, by place | `inventory:read` |
| `opportunities` | Title | Filters `partyId` and "not lost". Total: weighted value and number of open deals | `crm:read` |
| `sales-orders` | Number, newest first | Invoice number, with `accounting:read` only | `crm:read` |
| `purchase-orders` | Number, newest first | First item and how many more. Total: received but not billed, with `accounting:read` only | `purchase:read` |
| `invoices` | Date, then number, newest first | | `accounting:read` |
| `journal` | Number, newest first | What the entry is about, as on screen today | `accounting:read` |

- **Input:** `limit` (1 to 100, 50 when left out), `cursor`, `search`, and the filters of that list. An unknown filter is refused and named.
- **Answer:** `rows`, `nextCursor` (absent on the last page) and `total` where the table names one. There is no count of all rows, because counting reads them all.
- `today` is the reader's own date, checked as for the brief, so Inventory and the Today page call the same orders late.
- The sales order record also carries what is in stock for its products, by place.
- Forms that choose a contact or product use these lists, with `search`, active records only and `limit=20`.

**What changes in order, for people:** deals go by title, where they had no useful order. **For agents:** invoices of one day go by number, where they now go by a random id. Drafts come after the numbered ones of their day. This needs an index, in the next free migration number.

**Names in a proposal.** The preview shows names for ids, and finds them in the loaded lists today. For a signed-in person, the proposal's detail answer gets a `names` map for the ids it holds, by rule 4. Warehouse staff keep seeing a sales order's number while that order is on their delivery list. An agent's answers, by token or at `/mcp`, never hold this map.

**The log check** reads events in batches, in order, and lets other requests run between batches. It answers with the number of the last event it checked.

## 4. What the web app does

- On sign-in, and when the company changes, it loads `workspace` and the proposals. The menu shows at once.
- Each page loads its own sections, at the same time. A section shows "Loading…" in its place, then its rows.
- **Long lists:** 50 rows, then "Show more" below the table adds the next 50. Each list has a search field. Invoices can also be narrowed to invoices or bills, and by status; orders by status.
- **Choosing a contact or product** becomes a field to type in, with up to 20 matches. It is one new part, `ui/SearchInput.tsx`. It works by keyboard and screen reader, and never shows an id. Deals, accounts, stages and places stay plain lists.
- **After a save**, `workspace` and the sections on screen load again, and no others. The list keeps its search and filters and loads as many rows as it showed, up to 100. The answer names the record that was saved, as now.
- **Opening a record** loads that record. Closing it returns to the list with its search and filters as they were. On a 404 the page says "This record is no longer available."
- **Late answers:** each section counts its loads, and drops any answer that is not from its latest one. This covers a changed company, page, search text or filter, and a "Show more" that arrives after a save.
- **Errors:** a 401 from any request signs the person out. A 403 for `workspace` shows today's notice about access. Anything else shows in its section, with "Try again".
- **Nothing is kept between page visits**, so coming back never shows old figures.
- **Headings** take the currency from `workspace`. A row in another currency shows its own.
- **Audit log:** the newest 50 events and the button "Check the log". Before a check, the section says "Not checked yet". After one that passes, it shows the Posted seal and "Verified up to entry 1,234 at 09:14". Leaving the page clears it.

No list library, cache library or test library is added. Loading, reloading and dropping late answers live in one plain module that takes its `fetch` as an input, so tests can run it without a browser.

## 5. What goes away

In the last PR: `GET /api/v1/dashboard`, `readDashboard`, `DashboardData`, `withDefaults`, and the full-list functions only they used. So does `GET /api/v1/deliveries`, which returns an unpaged list and which the web app does not call.

**Kept for tests only (2027-01-02, approved by the founder with PR E):** the read behind the dashboard stays as `apps/server/tests/pg/whole-company.ts`, and with it the whole-list functions it calls in the modules. No route and no code of the product uses it. The tests hold every new read to it: it works each figure out in memory from all the records, and it says what each role got from the dashboard.

`scripts/self-hosting-smoke.sh` reads the dashboard and runs in CI. It moves to `workspace`, `audit-log` and `audit-log/check` in the same PR, and still proves the same things.

## 6. Invariants (real PostgreSQL, unless marked)

- `I-LOAD-01` Following a list from page to page gives the same ids as the stored records, each once, in the stated order. Tested with pages of 1 to 3 rows and with equal sort keys.
- `I-LOAD-02` A record added between two pages neither hides nor repeats another one.
- `I-LOAD-03` With the same filters, people and agents get the same ids in the same order. Agent answers keep exactly the fields they had.
- `I-LOAD-04` No role gets a field or name that it does not get from the dashboard today. Tested for all five roles by giving costs, purchase prices, emails and invoice numbers values that occur nowhere else, and searching every answer for them, errors included.
- `I-LOAD-05` Nothing from another company appears in an answer, and its ids, cursors and filters give the same answer as ones that do not exist.
- `I-LOAD-06` Each total from SQL equals the one worked out in memory from all the records, to the last unit.
- `I-LOAD-07` No answer holds more rows than its limit. A short list over its limit is reported, and every page that does not need it still opens.
- `I-LOAD-08` The log check finds a changed, a removed and a reordered event, also at the edge of a batch.
- `I-LOAD-09` No route here changes a row, a counter or the audit log.
- `I-LOAD-10` (web, the loading module) A late answer is never shown or added, in each case named in section 4.
- `I-LOAD-11` (web, the loading module) A page that has moved asks only for its own sections. After a save, only those and `workspace` load again.
- `I-LOAD-12` (web) "Verified" appears only after a check that passed. A failed section offers "Try again" while the others show their rows.

**Speed, measured before each "ship" and not in CI.** The company has 100,000 journal entries, 50,000 invoices, 20,000 orders, 2,000 products, 100,000 stock moves and 500 stock levels. On the server:

- `workspace`, a page of any list and one record: under 100 ms.
- The trial balance, the stock levels and each total: under 500 ms.
- No answer over 300 KB, except the two that come whole: short lists and stock levels.
- The log check: the time is reported, and other requests stay under 200 ms while it runs.
- The same once more without planner statistics.

If one is missed, the PR says so and by how much.

## 7. Delivery (each PR keeps CI green)

| PR | Content | What gets better |
|---|---|---|
| A | The slow lists of section 1: invoices, orders and deals. No change in any answer. | Every page, at once, and no failure at 66,000 invoices |
| B | The loading module, `workspace`, `trial-balance`, contacts, the search field. Today, Settings and Contacts move. | The app opens without the dashboard |
| C | Invoices, journal, records, audit log. Accounting moves. | The largest lists |
| D | Products, stock, cost layers, deliveries, deals, orders. Sales, Purchasing and Inventory move. | The rest |
| E | Names in proposals. Approvals moves. The dashboard goes, and the tests and the smoke script that read it change. | |

- From B on, a page that has not moved loads the dashboard itself. The others never ask for it.
- B to E are risky changes: permissions, ledger figures and cost fields.
- **A can start now.** It changes only read functions in `modules/accounting`, `modules/crm` and `modules/purchase`, and adds one small helper to `packages/kernel` that groups rows.
- **B waits for the Trail** (record-page PR C), which changes `App.tsx` and the record pages. Before B, the uses of the dashboard are listed again on `main`, and a new one is added to this spec first.
- `docs/ARCHITECTURE.md` changes with each PR.
- **Added with B (2027-01-02, approved by the founder):** a first `products` list comes with B, because the opening stock form on Settings chooses a product. It gives the code, name, unit and whether the product is active, by code, with `search` and `isActive`, for `inventory:read`. D adds the costing method, the barcode and `inStock`. Reports moves with B too: it needs only the currency.
- **Dashboard uses found on `main` before B:** the Trail on the pages of an order, an invoice and a journal entry loads again when the dashboard does. Those pages move in C and D, and the Trail then reloads with its page.

**Frozen specs this changes:**

| Spec | What changes |
|---|---|
| [identity](./identity.spec.md), route permissions | "The dashboard returns only the sections the role may read" becomes the same rule for these routes. Approved with this freeze. |
| [record-page](./record-page.spec.md) §3 | How a record that is not loaded is found, and when the strip loads again |
| [mcp-server](./mcp-server.spec.md) §4 | The order of invoices on one day |
| [proposals](./proposals.spec.md) | `names` in the detail answer for people |
| [reorder-rules](./reorder-rules.spec.md) §5 | People get the rows from a list |
| [setup](./setup.spec.md) | `GET /api/v1/deliveries` is replaced by the list |
| [self-hosting-guide](./self-hosting-guide.spec.md) §6, steps 6 and 10 | The smoke test reads the new routes |
| [zenui-v2](./zenui-v2.spec.md) | The seal on the audit log appears after a check |
| [invoice-discount](./invoice-discount.spec.md) `I-DISC-04`, [hardening](./hardening.spec.md), [foundation](./foundation.spec.md), [server](./server.spec.md) | They name the dashboard; the same facts are tested on the new routes |

## 8. Out of scope

- Addresses for pages and records, and the browser's Back button.
- Sorting by a column, saved filters, and export.
- Live updates when someone else saves.
- Commands that load whole lists: contact and invoice names in action titles, bank import, and stock revaluing, reserving and releasing.
- Journal search beyond memo and number.

## 9. Decided at freeze (2027-01-02)

1. **Long lists use "Show more", not numbered pages.** It stays right when records are added meanwhile, and needs no count of all rows.
2. **The audit log is checked on a button.** The cost is that nobody is told of a broken log unless someone checks. Until now every load checked it, which reads the whole log each time.
3. **Forms search for contacts and products in this slice.** Without it, every form would still load every name.
4. **PR A starts now**, beside the other two builds.
