# Ozeno Technical Architecture Canon

> **Status:** Pre-alpha. Sections 0 and 1 say what is built; everything else in this file is the target design unless marked "built".

## 0. Status: built vs planned

| Area | Status |
| :--- | :--- |
| PostgreSQL ledger, triggers, RLS, numbering, audit hash chain | Built (`packages/kernel/migrations/0001`–`0004`) |
| Accounting, CRM, inventory, purchasing module logic | Built: pure TypeScript functions plus PostgreSQL command layers (`modules/*/src/pg`) |
| Sign-in: local accounts (scrypt), sessions, sign-in limits, security events, roles and enforced permissions, invitation and reset links | Built (`0005_identity.sql`, `0019_sign_in_limits.sql`, `apps/server/src/auth.ts`, `permissions.ts`) |
| HTTP API (`Hono`): workspace, paged lists and records, one route for every action, health | Built (`apps/server/src/app.ts`) |
| Web app (`Vite` + `React 19`) | Built: setup, contacts, products, accounts, periods, deals, orders, deliveries, stock write-offs, bills, payments, journal entries, opening balances, approvals |
| Demo company | Built (`admin create-demo`, `apps/server/src/demo/`, [`docs/demo.md`](./demo.md)) |
| Public demo site | Built (`docker-compose.demo.yml`, `apps/server/src/site/`, [`docs/demo-site.md`](./demo-site.md)). Off in every installation that does not set `OZENO_DEMO_SECRET` |
| Typed RPC and OpenAPI (`oRPC`) | Planned |
| MCP server at `/mcp`: paged reads, one tool per action an agent may propose, and its own proposals | Built (`apps/server/src/mcp.ts`, `apps/server/src/reads.ts`, `specs/mcp-server.spec.md`) |
| Daily brief: figures and checks added up in PostgreSQL on each request, for the Today page and over MCP | Built (`modules/pulse`, `apps/server/src/brief.ts`, `specs/pulse-slice2.spec.md`, low stock from `specs/reorder-rules.spec.md`) |
| Stock levels: one minimum and target per product, what is low worked out in SQL, on the Inventory page and over MCP | Built (`modules/pulse/src/pg/reorder.ts`, `apps/server/src/reorder.ts`, `specs/reorder-rules.spec.md`) |
| Reports: questions from fixed lists, each name mapped to fixed SQL, for the Reports page and over MCP | Built (`modules/pulse/src/pg/report.ts`, `apps/server/src/reports.ts`, `specs/pulse-slice2.spec.md`) |
| OAuth for AI apps | Planned |
| Background queues (`PgBoss` / `DBOS`) | Planned |
| `pgvector`, `tsvector` search | Planned |
| AI proposals: agent tokens, recorded previews, approval by re-running | Built (`0007_proposals.sql`, `packages/kernel/src/db/proposals.ts`, `apps/web/src/screens/Approvals.tsx`) |
| Notifications on a person's devices when a proposal waits (Web Push) | Built (`0021_push_subscriptions.sql`, `apps/server/src/push/`, `apps/web/public/sw.js`, `specs/phone.spec.md`). Sent once, without retries |
| Autopilot governance, SSO, two-factor, email delivery | Planned |
| Drizzle-generated migrations | Not used: migrations are hand-written SQL; Drizzle is the query layer |

**Security:** sign-in and role permissions are built. Not built: SSO, two-factor sign-in, email password reset, custom roles, and rate limits other than those on sign-in. Serve it over HTTPS and review it before any public exposure.

---

## 1. Core Architectural Pillars

1. **Strict TypeScript:** Module logic is TypeScript; the HTTP API uses `Zod` for input validation. Each action's schema is also its MCP tool, so every field needs a description. Typed RPC and OpenAPI are planned (see section 0).
2. **Two-Container Self-Hosting (`ozeno` + `postgres`):** PostgreSQL 17 holds the ledgers (`NUMERIC(20,6)`) and enforces tenant and company isolation with row-level security. Search, vector memory and background queues are planned. No Redis, Kafka or Elasticsearch.
3. **Financial Math Invariant:** Never use IEEE 754 JS `number` for money, tax rates, or stock quantities. Enforce branded `Money` / `Decimal` (`BigInt` minor units + `decimal.js`) in TypeScript and `NUMERIC(20, 6)` with DB-level `CHECK` constraints (`Debits = Credits`) in PostgreSQL.

---

## 2. Root Kernel (`packages/kernel/`)

Business modules define their rules as pure TypeScript functions and `Zenblock` descriptions. The kernel supplies what they persist to:

- **Migrations (plain SQL, `packages/kernel/migrations/`)** applied in order, each in its own transaction, with checksums. Drizzle is the query layer.
- **Scoped transactions (`withCompanyTransaction`, `withCompanyRead`, `executeCommand`)** that set the tenant and company for row-level security and serialize writes per company.
- **Planned:** typed RPC and OpenAPI.
- **Postgres `SAVEPOINT` Diff & Proposal Engine** (API built; see `specs/proposals.spec.md`):
  - An agent submits a registered action and its input. The server runs it after a `SAVEPOINT`, checks the commit-time rules, records every row change with database triggers, and rolls it back.
  - On approval the same action runs again as the person who approved. It commits only if its changes equal the preview; otherwise nothing is saved and a new preview is shown.
  - Any new business table needs the `record_change` trigger in its migration and a rule in `apps/server/src/tables.ts`. Tests fail without them.
  - The Approvals screen shows each recorded change, in **Zenith Indigo** (`--oz-agent`) until the commit. **Ozeno Jade** (`--oz-truth`) appears after it, and only when the action posted to the ledger. `Autopilot` is planned.
- **Planned — Omnichannel Record Timeline & Message Bus (`record_messages` + `ChannelEnvelope`):** Every `Zenblock` record inherits an inline contextual thread (`Public Reply` vs. `Internal Note`) + immutable `audit_events`. External channels (Email, WhatsApp Business, Magic-Link Portal/Widget) and internal notifications (Slack/Teams) plug into one normalized bus — eliminating bloated standalone chat clones.

---

## 3. Dual-License Monorepo Topology

```text
ozeno/
├── packages/
│   ├── kernel/        # AGPLv3 — ~15k LOC Root Kernel
│   ├── zenui/         # MIT    — Tokens (ozeno-tokens.css/dtcg.json), Auto-Renderer, TanStack Grid
│   └── cli/           # AGPLv3 — `ozeno init`, `ozeno dev`, `ozeno agent simulate`
├── modules/           # AGPLv3 — Zenblocks (accounting, crm, inventory, purchase, pulse)
├── enterprise/        # OEL    — Source-Available (multi-entity, autopilot-governance, sso, studio-pro)
├── apps/
│   ├── web/           # AGPLv3 — Vite + React 19 ERP SPA + finalized brand SVGs
│   └── server/        # AGPLv3 — Hono API over PostgreSQL (commands, page reads, demo company)
└── specs/             # AGPLv3 — Frozen module specs (`specs/<module>.spec.md`)
```

**Import Boundary Rule:**
- `packages/zenui/` has **zero** imports from `packages/kernel/`, `modules/`, or `enterprise/`.
- `packages/kernel/` and `modules/` have **zero** imports from `enterprise/`.

---

## 4. `ZenUI` Design System & Epistemic Color Contract

- **Tokens:** `packages/zenui/tokens/ozeno-tokens.css` and `ozeno-tokens.dtcg.json` hold the same values, one tier, named by use, in a light and a dark theme. Light is the default. Spec: `specs/zenui-v2.spec.md`.
- **Epistemic Contract:**
  - `Ozeno Jade` (`--oz-truth`) = Committed deterministic database truth.
  - `Zenith Indigo` (`--oz-agent`) = AI-staged proposals, diffs, and `Shadow Mode` simulations.
  - Neither colour is used for anything else. Every state also has its own shape and word. Tests enforce this (`I-UI-06`, `I-UI-07`).
- **Buttons and menu (`specs/zenui-v2-1.spec.md`):** four button kinds. `main` (ink) sends a form or confirms a decision, at most one in view. `plain` opens a form from a heading. `link` is an action on one table row. `danger` takes something away. The menu groups pages as work, setup and people; below 900px it is one bar with a Menu button. Tests enforce this (`I-UI-11` to `I-UI-15`).
- **The Trail (`specs/record-page.spec.md` section 4):** the same three pages show what happened to the record and its chain, newest first. One line is one command run: a command's `command/run` event names the first event the run wrote (`firstSeq`), so the events between the two are what it did. `GET /api/v1/records/{kind}/{id}/trail` reads them by index, never the company's whole history, and sends what happened as a kind of event, never a stored payload. A line has the Posted seal only when a journal entry the run posted is in the ledger now. A proposal shows on the pages of the records it is about (`proposal_subjects`), to the people who could see it in Approvals and to nobody else. People write notes for each other (`record_notes`): a note is never edited, removing it deletes its text, and the audit log never holds it. Agents reach none of this. The kernel reads runs, notes and proposals for a list of records; which records form a chain stays in `apps/server/src/chain.ts`.
- **Where a record stands (`specs/record-page.spec.md` section 3):** a sales order, a purchase order and an invoice or bill show their chain under the title: the order, what was delivered or received, what was invoiced and what was paid. `GET /api/v1/records/{kind}/{id}/chain` reads it in one snapshot. It needs the read permission of the page's record, and a step of a module the reader may not read holds no number, amount, date or link (`I-CHAIN-1` to `I-CHAIN-3`). `apps/server/src/chain.ts` is the one place that knows which documents belong together. Any page can open a record on another page.
- **Layouts (`specs/record-page.spec.md` section 5):** a person chooses per browser whether the menu is at the side or in a bar at the top. The top bar shows the pages in a row from 1280px and is the closed Menu bar below that. A layout moves the menu and nothing else (`I-UI-16`, `I-UI-18`, `I-UI-19`).
- **Typography & Density:** `Plus Jakarta Sans` (headings/wordmark) and `Hanken Grotesk` + `.tabular-nums` (everything else), bundled with the app; virtualized `TanStack Table v8` grids supporting `Compact (32px)`, `Default (40px)`, and `Comfortable (48px)`.
- **Modular App Icons (`apps/web/public/brand/app-icons/`):** 16 official modules × 3 variants (`dark`, `light`, `glyph` — 48 vector SVGs). Each is one flat shape on a tile. The tile colour shows the kind of work: money, goods, selling or work in `--oz-chart-1` to `--oz-chart-4`, platform in `--oz-ink`. Never Jade or Indigo.

---

## 5. Deployment and roles

- **Owner login** (`DATABASE_OWNER_URL`): used only by the one-shot `migrate` step and the `admin` tool. The API container does not receive it.
- **Application login** (`DATABASE_URL`, role `ozeno_app`): not a superuser and not `BYPASSRLS`. The server refuses to start otherwise. It can read and write through the command layer only. Password digests and sessions are reached only through `SECURITY DEFINER` functions in the `ozeno_auth` schema. The ledger tables reject updates and deletes even for the owner, by trigger.
- **Sessions:** random 256-bit token, only its SHA-256 stored; idle expiry 12 hours, absolute 7 days; logout and password change revoke.
- **Headers and hosts** (`specs/assurance.spec.md` section 5): every answer carries a content policy that allows only the app's own files, and no API answer may be cached. The web build keeps small files as files, because the policy refuses fonts built in as `data:` addresses. With `OZENO_PUBLIC_ORIGIN` set, the server answers only that host name, those in `OZENO_ALLOWED_HOSTS` and loopback names.
- **Notifications** (`specs/phone.spec.md` section 6): after an agent's proposal is saved, the server process tells the people who may approve it through the push services of their browsers. It is built on `node:crypto` and `fetch`, sends once from memory, and is the only place where the server calls another server.
- **Checking the audit log:** `admin verify-audit` checks every company's chain on the owner login, each inside its own scope, and compares it with the heads that `admin audit-head` printed earlier. `ozeno_auth.company_list` says which companies exist, because row-level security hides them from an owner who is no superuser.
- **Permissions:** every command and read declares the permissions it needs and is refused without them before any database work. Composite actions need every step's permission. A read gives only what the role may read, and no role gets a field or a name from one read that it may not get from another.
- **Composite actions** run every write of one user action in one serializable transaction. A failure rolls back all of it.
- **Reads** run in a read-only repeatable-read snapshot.
- **Pages load their own sections** (`specs/page-loading.spec.md`). After sign-in the web app reads `GET /api/v1/workspace`: currency, role, setup state and the short lists (accounts, periods, deal stages, stock places; a list over 2,000 rows is named instead of sent). Each page then reads what it shows: `GET /api/v1/trial-balance` (added up in PostgreSQL) and `GET /api/v1/lists/{list}` (50 rows a page, "Show more", search). The lists are contacts, products, stock, stock levels, cost layers, deliveries, deals, sales orders, purchase orders, invoices and the journal. `GET /api/v1/records/{kind}/{id}` gives one whole sales order, purchase order, invoice or journal entry. `GET /api/v1/audit-log` gives the log a page at a time, and `GET /api/v1/audit-log/check` verifies the whole chain in batches when someone asks: no page load checks it any more. These routes are for signed-in people; agents keep their own reads over the same queries, and neither side gains a field from the other. Every page loads this way. A proposal's detail carries, for a signed-in person, the names of the records its preview points to, each kind only for those who may read it. The one answer that held the whole company, `GET /api/v1/dashboard`, is gone; tests keep its read as the reference the page reads are held to (`apps/server/tests/pg/whole-company.ts`).
- **Declared kinds of record** (`specs/declared-records.spec.md` section 2, first of five parts). A kind is a plain object of type `RecordKind` (`packages/kernel/src/db/kinds.ts`): its words, table, actions with their permissions, who may read it, and its built-in fields in the order a form shows them. The contact is declared in the kernel beside `parties`, the product in `modules/inventory`, and `apps/server/src/kinds.ts` lists them: a kind has no effect until it is listed. From a declaration `apps/server/src/kind-inputs.ts` works out the `Zod` input of the create and update actions with every description, the smaller input an agent may send, and the fields the audit log records as set and never by value; the types of those inputs are worked out from the same object. What a command does when it runs, and what an agent reads of a record, stay hand-written. `GET /api/v1/kinds/{kind}` sends a signed-in person who may read the kind its description: one ordered list of fields, each saying that it comes from Ozeno, and the names of the actions that person may run. It holds no column, permission or word written for agents, and an agent's token does not open it. The hand-written inputs are kept as a test fixture until the last part, and the derived ones are held to them for random inputs (`I-DREC-01`); each declaration is held to the columns of its table (`I-DREC-02`). A sales order is declared as a fixture that nothing uses, with the list of what the shape cannot say about a document yet (`I-DREC-17`). The web forms and a company's own fields are the next parts.
- **Whole lists** take a fixed number of queries, however many records the company has. They never send one query, or one parameter, for each record. Lists that can grow are read a page at a time.

## 6. Verification Harness (CI Gate)

- **Static Gate:** `tsc --noEmit` + schema/lint validation (`<200ms` feedback).
- **Invariant Fuzzing (`Vitest` + `fast-check`):** Randomized multi-currency invoice, tax-rounding, credit-note, void, and refund sequences proving `SUM(Debits) === SUM(Credits)` and zero `RLS` cross-tenant leaks.
- **Visual & Density QA (`Playwright`, planned):** Dark/Light themes and `Compact / Default / Comfortable` grid densities.
