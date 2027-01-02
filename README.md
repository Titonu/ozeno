# Ozeno

> **🚧 Pre-Alpha — not for production.** Sign-in exists: local accounts with fixed company roles, enforced in the database. It has no SSO, no two-factor sign-in, no email password reset, and no rate limits other than those on sign-in. Serve it over HTTPS, and do not expose it publicly until that review is done.

**Chaos automated. Clarity elevated.**
**Ozeno** (`oh-ZEH-noh` / `/oʊˈzɛnoʊ/`) is an open-source business ledger and operations engine. Double-entry accounting, CRM and sales, and inventory and purchasing share one PostgreSQL database, and the database itself enforces the bookkeeping rules.

- **Community:** **Ozenans** (*Citizens of the Open Loop & Artisans of Zen*)
- **Stack:** TypeScript end to end • PostgreSQL 17 (row-level security, SQL triggers, `NUMERIC(20,6)`) • `Hono` API • `Vite` + `React 19` web app • `Zod` validation • `Drizzle ORM` for queries, plain SQL for migrations

---

## What is built

- **Double-entry ledger in PostgreSQL.** Entries must balance, must fall in an open fiscal period, cannot be edited or deleted, and are numbered without gaps. Every write appends to a SHA-256 hash-chained audit log.
- **Row-level security.** The application connects as `ozeno_app`, which is neither a superuser nor `BYPASSRLS`. Every company-scoped table is forced under RLS, and a request with no scope sees nothing.
- **Sign-in and roles.** Local email and password accounts (scrypt), HttpOnly `SameSite=Strict` session cookies, five fixed roles (owner, accountant, sales, warehouse, viewer). Every command and read declares the permissions it needs, and the server refuses anything undeclared. Owners invite members with one-time links, so nobody sets another person's password. Responses omit fields the role cannot read.
- **Accounting:** invoices and bills, payments and settlements, bank statement import and reconciliation, multi-currency invoices and FX gain or loss.
- **Company setup:** the owner of a new company picks the first month of the fiscal year and names the warehouse. That opens 12 periods and adds a short chart of accounts, the usual deal stages and the stock locations, in one transaction.
- **Everyday records:** contacts, products, accounts and fiscal periods, added and changed in the web app. Records are made inactive, never deleted.
- **Declared records:** a contact and a product are each declared once (`RecordKind`). The inputs of their actions, what an agent may send and what the audit log leaves out are worked out from that declaration, and `GET /api/v1/kinds/{kind}` serves what a form needs to draw it. The screens do not use it yet, and a company cannot add fields of its own yet (`specs/declared-records.spec.md`).
- **Everyday documents:** deals, sales and purchase orders, expense bills, payments and journal entries, entered in the web app. Orders are numbered per company and can be cancelled until they are invoiced or goods arrive or leave. A posted document is never edited: an invoice is voided and a payment reversed by an opposite entry. Ozeno records payments; it never moves money.
- **Opening balances:** unpaid invoices and bills, stock and account balances from before the company used Ozeno.
- **CRM and sales:** pipeline stages, opportunities with an audit trail of stage changes, sales orders that are delivered from stock, in full or in parts, and convert to posted invoices. A delivery posts the cost of what was sold.
- **Inventory and purchasing:** FIFO, average-cost and standard-cost valuation with purchase price variance, transfers, stock reservations, a minimum and target for each product that shows what is low, counting what is on order and still to deliver, purchase orders, goods receipts, and three-way matched vendor bills, stock write-offs, and a delivery list without prices for warehouse staff.
- **AI proposals.** An owner gives an external agent a token with chosen permissions. The agent can read and propose, never write or approve. The server runs the proposed action and rolls it back to record its exact changes, a person approves them, and the server runs it again and commits only if the changes are the same.
- **Daily brief:** the Today page shows cash, what customers owe and what you owe suppliers, sales and gross margin for the last 30 days, stock, open orders and deals. Fixed checks say what needs a look, such as late payments, a falling margin or products that run low, and a check that cannot run says so. PostgreSQL adds everything up on each request. Agents read the same brief over MCP, and each reader gets only what their permissions allow.
- **Reports:** the Reports page answers one question at a time about the ledger, invoices and bills, deals, purchase orders or stock value, such as sales by month or who owes the most. Questions are built from fixed lists, never from free text or SQL. PostgreSQL adds up every matching record, so totals are right even when the list is cut short, and a report stops after 5 seconds. Agents ask the same questions over MCP.
- **MCP server:** AI apps that speak the Model Context Protocol connect to `/mcp` with an agent's token. Small paged reads give an agent the ids and figures it needs, and every action it may propose is a tool. Nothing is saved until a person approves it, and there is no tool to approve. Purchase prices and costs need the accounting read permission, and contacts' email addresses and phone numbers are never given.
- **HTTP API:** reads that give each page what it shows (the workspace, lists a page at a time, one record, the audit log and its check), one route that runs every action (`POST /api/v1/actions/:name`: company setup, contacts, products, accounts, periods, deals, orders, receipts, deliveries, write-offs, invoices and bills, payments, corrections, journal entries and opening balances), the same actions for agents to propose, and a health check that reports PostgreSQL status.
- **Web app:** screens for sales, inventory, purchasing, contacts, accounting and settings, with the same actions, an Approvals screen that shows every change a proposal would make, and an Agents screen where owners create and revoke agents and see how to connect one. The menu groups the pages as work, setup and people, and on a phone it is one bar that opens on request. Each person chooses whether the menu is at the side or at the top. An order or invoice shows where it stands: what was delivered, invoiced and paid, with links to those records. Beside it is its Trail: what happened to it and who did it, the proposals that wait on it, and the notes people wrote for each other. Only a button that saves or decides is filled.
- **Demo company:** `admin create-demo` builds PT Kayu Raya, an invented teak furniture maker in rupiah, with one account for each role. Every record is made by a registered action, run as the cast member whose job it is, and its dates are counted from the day it is built. It holds 120 days of buying, stock, selling and bookkeeping, with orders and invoices in every state, and an agent whose proposals wait for approval, so each screen has something to show. [The demo guide](./docs/demo.md) tells the story.

## What is planned, not built

- Typed RPC and OpenAPI (`oRPC`). The API is plain JSON over `Hono`.
- OAuth sign-in for AI apps that cannot send a token.
- Background job queues (`PgBoss`), full-text and vector search (`tsvector`, `pgvector`).
- Two-factor sign-in, SSO, email password reset, custom roles, and autopilot governance.
- HTTP routes for bank reconciliation and FX (the modules exist).
- Customer returns and credit notes. A delivery or a stock write-off cannot be taken back yet.

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the technical detail.

## Run it

You need Docker, or Node.js 24 with pnpm 10 plus PostgreSQL 17.

**With Docker**

```sh
cp .env.example .env                 # replace both placeholder passwords (letters and digits only)
docker compose up -d --build         # a one-shot `migrate` service runs first, then the API starts
# Create the company and its first owner (prompts for the password; never pass it as an argument):
docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  create-company --tenant tenant-demo --company company-hq --name "Ozeno HQ" \
  --currency USD --scale 2 --email owner@example.com
docker compose run --rm migrate ./apps/server/node_modules/.bin/tsx apps/server/src/admin.ts \
  create-demo                                    # optional: the demo company, PT Kayu Raya
```

Open `http://localhost:4000` and sign in with the owner email and password. The API is on the same port.

The [self-hosting guide](./docs/self-hosting.md) explains each step and covers HTTPS, updates, and backup and restore. CI follows that guide on every pull request. To host a public demo, see [Run the public demo site](./docs/demo-site.md).

**From source**

```sh
pnpm install --frozen-lockfile
export DATABASE_OWNER_URL=postgresql://ozeno:<owner-password>@localhost:5432/ozeno_dev
export DATABASE_URL=postgresql://ozeno_app:<app-password>@localhost:5432/ozeno_dev
export OZENO_APP_PASSWORD=<app-password>
pnpm --filter @ozeno/server run migrate                    # once, as the owner; then the API refuses to start unmigrated
pnpm --filter @ozeno/server run admin create-company --tenant tenant-demo --company company-hq \
  --name "Ozeno HQ" --currency USD --scale 2 --email owner@example.com
pnpm --filter @ozeno/server run dev                        # API on :4000 (needs DATABASE_URL only)
pnpm --filter @ozeno/server run admin create-demo          # optional: the demo company, PT Kayu Raya (needs both URLs)
pnpm --filter @ozeno/web run dev                           # web app on :5173, proxies /api to :4000
```

Passwords go inside URLs, so use letters and digits only. The API refuses to start if `DATABASE_URL` logs in as a superuser or a role with `BYPASSRLS`, or if the schema is missing or behind.

**Plain HTTP and Safari.** Session cookies are `Secure` by default, so Safari does not keep them over plain HTTP, even on localhost. The guide covers the [local setting](./docs/self-hosting.md#plain-http-on-your-own-machine) for that.

**Connecting an AI app.** An owner creates an agent on the Agents screen and copies its token, which is shown once together with the address to use. What the agent reads goes to the AI service it runs on. Any MCP client that can send a header can use it. With Claude Code, and the token in `OZENO_AGENT_TOKEN`, put this in `.mcp.json`:

```json
{
  "mcpServers": {
    "ozeno": {
      "type": "http",
      "url": "http://localhost:4000/mcp",
      "headers": { "Authorization": "Bearer ${OZENO_AGENT_TOKEN}" }
    }
  }
}
```

**Administration.** The `admin` tool creates companies and owners and resets passwords. Owners invite members with one-time links that they send themselves; there is no email delivery. See [Invite people](./docs/self-hosting.md#invite-people) and [Reset a password](./docs/self-hosting.md#reset-a-password).

## Architecture at a Glance

| Directory | License | Purpose |
| :--- | :--- | :--- |
| `packages/kernel/` | `AGPLv3` | Root kernel: PostgreSQL ledger and migrations (`packages/kernel/migrations/`), scoped transactions, audit chain, and pure domain primitives |
| `packages/zenui/` | `MIT` | `ZenUI` design tokens (`--oz-*`, light and dark) and exact money formatting |
| `packages/cli/` | `AGPLv3` | `ozeno` CLI (`init`, `dev`, `agent simulate`) |
| `modules/` | `AGPLv3` | Community & Core `Zenblocks` (`P1` Wedge: Accounting, CRM & Sales, Inventory & Purchase) |
| `enterprise/` | `OEL` | Source-available Enterprise extensions (Multi-Entity Consolidation, Autopilot Governance, SSO/SCIM, Studio Pro) |
| `apps/web/` | `AGPLv3` | `Vite + React 19` ERP Workspace SPA |
| `apps/server/` | `AGPLv3` | `Hono` API over PostgreSQL: sign-in, permissions, commands, the reads each page uses, the demo company, admin and migration tools |
| `specs/` | `AGPLv3` | Frozen technical specs (`specs/<module>.spec.md`) |

---

## Licensing

Ozeno uses a clean **Dual-License Monorepo**:
- **Core Kernel, Standard Modules (`Zenblocks`), CLI & App Shell:** [GNU AGPLv3](./LICENSE)
- **Design System (`@ozeno/zenui` tokens & components):** [MIT](./packages/zenui/LICENSE)
- **Enterprise Extensions (`enterprise/`):** [Ozeno Enterprise License (OEL)](./enterprise/LICENSE-OEL.md)

---

## The 3 Ozenan Vows

1. **Keep it Zen** — Remove friction before adding buttons.
2. **Open the Loop** — Contribute improvements back to the open ecosystem.
3. **Humans Lead, Machines Reconcile** — AI stages in `Zenith Indigo`; humans commit to `Ozeno Jade`.

*"Anyone can add complexity. It takes an Ozenan to engineer calm."*
