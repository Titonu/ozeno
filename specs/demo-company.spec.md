# The Demo Company (PT Kayu Raya) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2027-01-02) • **Packages:** `apps/server` (`AGPLv3`), `docs/`, `scripts/`
> **Depends On:** [setup](./setup.spec.md), [proposals](./proposals.spec.md), [identity](./identity.spec.md), [pulse-slice2](./pulse-slice2.spec.md), [reorder-rules](./reorder-rules.spec.md)
> **Amends:** [self-hosting-guide](./self-hosting-guide.spec.md) and [setup](./setup.spec.md), as listed in section 11

## 1. Problem

Ozeno has one demo seed, `apps/server/src/seed.ts`. It loads 3 contacts, 2 products and 5 documents, and it does not show the product:

- **It is not a company anyone recognises.** It is in USD, sells IoT sensors and invoices an "Ozeno Platform Annual Subscription".
- **Its dates are fixed in April 2026.** The Today page and the reports have nothing current to say, and less each month.
- **It is behind the product.** It has no payments, proposals, warehouse record or stock levels, so the newest screens open empty.
- **Everything is written by `system-seed`.** No person or agent appears in the audit log.
- **It does not use the actions.** It calls module functions directly and builds its own accounts, so it never runs `company.setup` or any other action a person uses.

This slice adds one company, PT Kayu Raya, that every later module adds to. The same company is used on a developer's machine, in the self-hosting guide and in end-to-end tests. It is built so that a public demo site can use it later (section 9).

## 2. The company

**PT Kayu Raya** makes and sells teak furniture. It has a workshop and a showroom in Jepara, Central Java, and sells to hotels, cafés and walk-in customers.

| Fact | Value |
|---|---|
| Currency | IDR, no decimals (`scale 0`) |
| Tax | 11% on sales and purchases |
| Fiscal year | January to December |
| Warehouse | `JPR`, "Jepara Workshop" |
| Ids | tenant `demo`, company `kayu-raya` by default; both can be given |

Everything in it is invented. Every email address ends in `.example`. No real company, person, phone number or tax number is used.

**The cast.** One account per role, so each screen can be seen as the person who uses it.

| Name | Role | Does |
|---|---|---|
| Sari Wijaya | owner | Setup, settings, opening stock, approvals |
| Budi Santoso | accountant | Purchase orders, bills, payments, corrections, periods |
| Dewi Lestari | sales | Contacts, deals, sales orders |
| Agus Prasetyo | warehouse | Receipts, deliveries, stock levels |
| Rina Hartono | viewer | Reads only |
| Kayu Raya assistant | agent | Proposes; never writes directly |

Budi places the purchase orders because only the owner and the accountant may write them today.

**Until manufacturing exists**, Kayu Raya buys finished furniture from partner workshops and sells it. The manufacturing chapter later turns the same products into ones it makes itself.

## 3. How it is built

1. **Only registered actions write.** Each step is an action a person can run from the browser, with the same input. The build calls no module command and writes no table. If no action can do something, the demo does not contain it. It may use the registered reads to find an id, such as an account by its code.
2. **Each step runs as a cast member** with that role's permissions. One helper checks the permission, parses the input and runs the command, as `executeCommand` does, so a step the role may not run fails the build.
3. **It starts with `company.setup`**, as a new owner would. The starter accounts are then renamed or added to through the account actions.
4. **The agent's work goes through the proposal engine.** The agent proposes; a cast member approves or rejects. Some proposals are left waiting.
5. **One timeline.** Chapters describe their steps with a date. The build sorts all steps by date and runs them in that order, so document numbers, stock history and period closing read as they would in a real company.
6. **Deterministic.** Where an action takes an id, it is a UUID derived from a fixed namespace and a readable key such as `order/hotel-nusa-indah/1`. Volume comes from a random generator with a fixed seed. Nothing reads the clock except "today" in section 5. Ids the system assigns (starter accounts, invoices, receipts, proposals, accounts of people) differ between builds; document numbers do not.
7. **All or nothing.** The steps taken by people are one transaction. A failure leaves the company empty. The Assistant chapter runs after it, because the proposal engine commits each proposal by itself.

**Two database logins.** The owner login creates the company and the cast and does nothing else. Every chapter runs on the `ozeno_app` login, under row-level security, as the application does.

**Three things are not actions today**, and are the only exceptions to rule 1:

| What | How |
|---|---|
| The company | The `admin` tool's existing `create-company` code. Its audit row keeps the actor `system`. |
| The cast accounts | The `admin` tool, the way it creates the owner today. |
| The agent | The function the Agents screen uses. It needs the owner's session, so the build signs in as Sari. The agent's token is never printed or kept. |

None adds SQL to `0005_identity.sql`.

**Where the code lives:** `apps/server/src/demo/`, with one file per chapter. The actions and the proposal engine are assembled in `apps/server`, so the demo has to sit beside them.

**Running it again.** The build looks at the company first:

| The company | The build |
|---|---|
| Does not exist | Creates it and the cast, then builds everything. |
| Exists with the cast and no accounts (an earlier build failed) | Builds everything. |
| Holds the people's chapters and no assistant, or an assistant with proposals missing | Runs the Assistant chapter. It reuses the assistant it finds, and each proposal has a fixed key, so none is made twice. |
| Holds all of it | Answers `already-present`. Nothing changes. |
| Anything else | Refused. Nothing changes. |

"Holds the people's chapters" means the demo's first contact exists under its fixed id. On a second run the accounts keep their first password. If the password given does not sign Sari in, the build stops and says so.

## 4. Chapters

A chapter is one part of the business, told as dated steps. It is also an end-to-end test (section 10).

| Chapter | Story | In this slice |
|---|---|---|
| Base | Setup, accounts, cast, opening balances, opening stock | Yes |
| Buying | Orders to partner workshops and hardware suppliers: receive, bill, pay | Yes |
| Stock | One warehouse, stock levels, a write-off | Yes |
| Selling | Deals through every stage, orders, deliveries, invoices, payments | Yes |
| Books | Expense bills, a voided invoice, a reversed payment, a closed period | Yes |
| Assistant | Proposals waiting, approved and rejected | Yes |
| Manufacturing | Boards and hardware become chairs and tables | With its module |
| Showroom till | Walk-in sales | With its module |
| Projects | A hotel fit-out with milestones | With its module |

**The rule for later modules:** a module's spec adds its Kayu Raya chapter, and the module is not done without it. Invariant `DEMO-10` checks this for actions.

**Size in this slice:** about 25 contacts, 20 products, 120 days of history and 150 documents. Enough that lists page and reports have shape. PR B measures a build; if it is over the limit in `DEMO-09`, the size comes down, not the limit up.

## 5. Dates

- Every date is counted from **today**: "an invoice that fell due 18 days before the build". Today is the server's date, or `--today YYYY-MM-DD`.
- `company.setup` opens the fiscal year in which the history starts. If today is in the next year, `accounting.period.open_year` opens it.
- The oldest months of the history are closed, after every step dated in them has run.
- The audit log records when a step really ran. It is not back-dated. The log shows the build day for every step, while the documents carry their own dates.
- **A demo ages.** Late invoices get later and proposals expire after seven days. What section 6 promises is true on the day of the build and the six days after it. A demo meant to be looked at for longer is rebuilt.

## 6. What a visitor finds

The happy path alone makes a dull demo. These are promised, and tested (`DEMO-06`):

| Where | What is there |
|---|---|
| Today | Late customers, the oldest more than two weeks late. One customer owing more than 40% of the total, with at least three owing. Goods received and not billed. |
| Approvals | Three proposals waiting: a purchase order for a product that is low, a payment from a customer, a new contact. One approved and one rejected, with its reason. No later step changes a record that a waiting proposal depends on. |
| Sales | A deal in every stage, one lost with a reason. Orders that are confirmed, part delivered, delivered and not invoiced, invoiced, part paid and paid. One cancelled. |
| Purchasing | Orders that are confirmed, part received, received and not billed, and billed and paid. One cancelled. |
| Stock | Two products under their stock level. One write-off. |
| Accounting | One voided invoice, one reversed payment, a closed period, opening balances. |

## 7. Commands

```
pnpm --filter @ozeno/server run admin create-demo --tenant demo --company kayu-raya
```

- One command creates the company, the cast and the data. It needs `DATABASE_OWNER_URL` and `DATABASE_URL`, and uses each as section 3 says.
- It asks once for a password and gives it to the five cast accounts. A password is never taken as an argument.
- `--today` sets the date. `--chapters base,buying` builds part of it, for tests.
- The `seed` command and script are removed.

**The old seed becomes a test fixture.** Ten test files in `apps/server/tests/pg/` build on it and check its ids, its USD amounts and its April 2026 dates. `seed.ts` moves beside them unchanged and stops being shipped. Those tests are not rewritten in this slice.

## 8. Documentation

- `docs/demo.md` tells the story: the company, the cast, each chapter and which screen shows it. A test checks that every chapter and cast member named in it exists in the code.
- The self-hosting guide's "Try it with demo data" uses `create-demo`.
- `README` and `docs/ARCHITECTURE.md` name `create-demo` where they name the seed today, and point to `docs/demo.md`.

## 9. The public demo site (a later spec)

This slice does not build it. A public site needs a demo mode, and the review found that it is a security slice of its own. That spec has to answer at least:

- **Signing in without a password.** Today a session is only opened by a password check in the database. A new way in would exist in every installation, and needs the founder's sign-off for `0005_identity.sql`. A password kept by the server can be locked out for everyone by five wrong tries.
- **What a visitor must not do:** invite, change or reset passwords, change a member's role, create or revoke an agent, close a period (nothing reopens one), change settings.
- **Abuse of a shared company:** there is no rate limit, one visitor can fill the write queue, and typed text is shown to the next visitor.
- **Rebuilding:** records cannot be deleted, so the site is rebuilt from an empty database, which signs everyone out.

What this slice does for it: one command builds the whole company from nothing, for any date, with the same content each time.

## 10. Invariants (real PostgreSQL, unless marked)

| Id | Invariant |
|---|---|
| `DEMO-01` | (static) Files in `apps/server/src/demo/` import no module `pg` command, no table and no SQL. Only actions, registered reads, the proposal engine and the three exceptions in section 3. |
| `DEMO-02` | Two empty databases built with the same `--today` hold the same records, compared by document number, account code, SKU and contact name, with their amounts, dates and statuses. Timestamps and system-assigned ids are left out. |
| `DEMO-03` | A second run answers `already-present` and changes no row. A run after each kind of failure in section 3's table ends with the same content as a clean build, and one assistant. |
| `DEMO-04` | For each of a fixed list of dates, including 1 January, 31 December, 28 and 29 February and a month end, the demo builds, the ledger balances and `DEMO-06` holds. |
| `DEMO-05` | The only audit row with the actor `system` is the one that created the company. At least four people and one agent appear. |
| `DEMO-06` | Every line of the table in section 6 is true after a build, and still true with today moved six days on. The Today lines are checked by calling the brief's read function with that date, because the route only accepts the real date. |
| `DEMO-07` | A failure forced in the last step taken by a person leaves a company with no accounts, periods or contacts. |
| `DEMO-08` | Every email address ends in `.example`. |
| `DEMO-09` | A build takes under 60 seconds on CI. |
| `DEMO-10` | Every registered action that writes, and `purchase.settings.save`, is used by a chapter or is named in a short list of exceptions with a reason. |
| `DEMO-11` | No chapter statement runs on the owner login: a build given an owner login that cannot read the company's tables still succeeds. |

## 11. Delivery (each PR keeps CI green)

| PR | Content | Review |
|---|---|---|
| A | `create-demo`, the cast, the step runner and the Base chapter. `DEMO-01`, `02`, `03`, `05`, `07`, `08`, `11`. The old seed moves to the tests and the `seed` command is removed. The guide, its smoke test and `README` change with it. | Risky: it creates accounts |
| B | The Buying, Stock, Selling and Books chapters. `DEMO-04`, `06`, `09`, `10`. `docs/demo.md`. | Normal |
| C | The agent and the Assistant chapter. | Risky: it signs in and creates an agent |

**Amendments to frozen specs, in PR A:**
- [self-hosting-guide](./self-hosting-guide.spec.md) section 5: the demo section uses `create-demo`, and the company is in IDR. The smoke test's step 13 and the guide checker change with it.
- [setup](./setup.spec.md) section 3: "A company without a warehouse record, such as the demo" loses "such as the demo". The rule itself stays.

## 12. Out of scope

- The public demo site and demo mode (section 9).
- A company for each visitor.
- Other demo companies, and choosing between them. Kayu Raya is the only one.
- Languages other than English for names and descriptions.
- Rewriting the tests that use the old seed.
- Back-dating the audit log.
- Foreign currency. Kayu Raya's export customers come with a later chapter.

## 13. Decided at freeze

1. **Currency:** IDR with no decimals.
2. **The old seed:** kept as a test fixture and no longer shipped. The ten test files are not rewritten.
3. **Cast passwords:** one password, asked once, for all five accounts.
4. **Who buys:** the accountant places purchase orders. No buyer role is added.
5. **Size:** 120 days of history and about 150 documents.
6. **Demo mode:** a spec of its own, later.
