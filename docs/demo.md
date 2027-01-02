# The demo company: PT Kayu Raya

Ozeno comes with one demo company. It is there so that you can see every screen with records in it, and so that everyone who shows, tests or builds Ozeno looks at the same business.

**PT Kayu Raya** sells teak furniture from a workshop and a showroom in Jepara, Central Java. Its customers are hotels, cafés, a school, a gallery and people who walk in. For now it buys finished furniture from partner workshops and sells it on. It keeps its books in rupiah, without decimals, and adds 11% tax to sales and purchases.

Everything in it is invented: the company, the people, the customers and the suppliers. Every email address ends in `.example`.

## Create it

```sh
docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  create-demo
```

From a source checkout, with `DATABASE_OWNER_URL` and `DATABASE_URL` set as the [README](https://github.com/Titonu/ozeno/blob/main/README.md) shows:

```sh
pnpm --filter @ozeno/server run admin create-demo
```

- It asks for one password and gives it to the five people below.
- It creates the company `demo/kayu-raya`, beside any company you already have. A company cannot be removed afterwards, because records in Ozeno are never deleted.
- Running it again changes nothing, and a finished demo asks for no password.
- If a run stops half way, run it again. It goes on where it stopped, and may ask for Sari's password to finish the assistant's chapter. If the first run was on an earlier day, give that day with `--today`.
- The assistant's chapter needs all the others. A company built with `--chapters` and without them is refused when you ask for it, and nothing is changed.
- `--today 2027-03-01` builds it as if that were today. `--chapters buying,stock` builds only those chapters and the ones they need.

## The people

Sign in as any of them to see Ozeno as that role sees it.

| Name | Sign in as | Role | What they do in the demo |
|---|---|---|---|
| Sari Wijaya | `sari@kayuraya.example` | owner | Sets the company up, brings in the opening stock, sets the purchasing limits |
| Budi Santoso | `budi@kayuraya.example` | accountant | Places purchase orders, posts bills, books payments, closes months |
| Dewi Lestari | `dewi@kayuraya.example` | sales | Keeps customers and deals, writes sales orders, invoices them |
| Agus Prasetyo | `agus@kayuraya.example` | warehouse | Adds products, receives goods, delivers orders, keeps stock levels |
| Rina Hartono | `rina@kayuraya.example` | viewer | Reads only. She takes no step in the demo |

Budi places the purchase orders because only the owner and the accountant may write them.

There is also an agent, the **Kayu Raya assistant**. It has no sign-in. It can read and propose in sales, purchasing, stock and the books, and nothing it proposes is saved until one of the people approves it. The command creates it as Sari and shows its token to nobody, so connect an agent of your own under **Agents** if you want to try one.

## How it is made

- **Every record comes from an action a person can run in the browser.** The demo writes nothing directly, so it cannot hold anything Ozeno itself would refuse.
- **Each step is taken by the person whose job it is**, with that role's permissions. The audit log names them.
- **Dates are counted from the day you create it.** The history goes back 120 days, so "an invoice 18 days late" is true on that day.
- **Every build is the same.** Two companies built for the same day hold the same records.

## The chapters

Each chapter is one part of the business.

### Base

The starting position, on the first day of the history.

- `company.setup` opens the fiscal year, the warehouse `JPR` and the starter accounts. Budi renames three of them and adds four for rent, wages, freight and utilities.
- 18 customers, 7 suppliers and 20 products: chairs, tables, shelves and beds, and the hardware and finishing goods the workshop uses.
- What the company already had: stock for 18 products, two unpaid invoices, one unpaid bill and Rp 385,000,000 in the bank.

Look at: **Contacts**, **Inventory**, **Accounting**.

### Buying

- About every sixth day Budi orders what is lowest from one of five suppliers. Agus receives it a few days later, then the bill is posted and paid after two weeks or so. The newest bills are still open and none is late.
- Sari allows a bill to differ from its order by 2% at most, and never to be posted before the goods came.
- Four orders are kept in a state worth seeing: confirmed and not received, part received, received and not billed, and cancelled.

Look at: **Purchasing**, and "Goods received, not billed" on **Today**.

### Stock

- Agus keeps a stock level for six products. Teak oil and sandpaper are under theirs, and nothing is on order for either.
- One bar stool was broken in transport and written off.
- A level set by mistake on the writing desk is taken off again.

Look at: **Inventory**, its stock levels, and the low-stock line on **Today**.

### Selling

- Seven deals: one in every stage, one won and one lost with its reason.
- Regular customers order on account and pay within two weeks. People who walk into the showroom pay in cash and take the goods along.
- Nine orders are kept in a state worth seeing:

| Customer | State |
|---|---|
| Hotel Nusa Indah | Invoiced 32 days ago on 14 days, not paid. It is 18 days late and owes about two thirds of all that customers owe |
| Kafe Ruang Tengah | Invoiced, 16 days late |
| Villa Teratai Ubud | Half paid |
| Resto Dapur Ibu | Invoiced, not due yet |
| Penginapan Pantai Karang | Part delivered |
| Sekolah Alam Lestari | Delivered, not invoiced |
| Kantor Arsitek Garis | Confirmed, nothing delivered |
| Galeri Rupa Jawa | Cancelled |
| Ratna Kusuma | Invoiced at the counter, then voided when she changed her mind |

Look at: **Sales**, and on **Today** the late customers and the one customer who owes most.

**Today** also says that the margin fell. That comes from the two orders that were delivered and not invoiced yet: the goods have left and count as cost, and the invoices that bring the revenue are not written.

### Books

- Each month has rent, electricity and water, freight and wages.
- The invoices and the bill from the old books are paid in the first weeks.
- A transfer was booked on the café's invoice by mistake and reversed the next day.
- Months that ended more than 50 days ago are closed. The rest are open.

Look at: **Accounting**, its periods, and **Reports**.

### Assistant

The assistant made five proposals. Each says why, in its own words, and shows every change it would make.

| Proposal | State |
|---|---|
| Order nine cans of teak oil, which is under its stock level | Waiting |
| Book Rp 20,000,000 from Hotel Nusa Indah on their late invoice | Waiting |
| Add Hotel Bukit Cemara as a contact | Waiting |
| Add a deal with Kopi Senja for ten bar stools | Approved by Dewi, so the deal exists |
| Cancel the architects' order, which had no delivery yet | Rejected by Dewi, with her reason |

Sign in as Budi to approve the payment or the purchase order, or as Dewi for the contact. A waiting proposal expires seven days after the build.

Look at: **Approvals**, **Agents**, and the new deal under **Sales**.

## Chapters to come

A module is not finished until it has added its chapter here.

| Chapter | Story | Arrives with |
|---|---|---|
| Manufacturing | Boards and hardware become the chairs and tables Kayu Raya buys ready-made today | The manufacturing module |
| Showroom till | Walk-in sales at a counter | The point-of-sale module |
| Projects | A hotel fit-out with milestones | The projects module |

## What a demo cannot show

- **When things happened.** The audit log and a deal's stage history record the moment a step really ran, which is the moment you created the demo. The documents carry their own, older dates.
- **A demo ages.** Late invoices get later, what is "not due yet" becomes due, and the waiting proposals expire after seven days. What this page describes is true on the day of the build and for six days after it. Create a new demo company, under another name, when you need a fresh one:

```sh
pnpm --filter @ozeno/server run admin create-demo --company kayu-raya-2
```

The rules the demo is built by are in [`specs/demo-company.spec.md`](https://github.com/Titonu/ozeno/blob/main/specs/demo-company.spec.md).
