# Ozeno Technical Architecture Canon

> **Status:** Resolved Pre-Alpha Canon • **Target:** `P0` Deterministic Root Kernel (`~15k LOC`) → `P1` Zero-State Wedge (`Accounting`, `CRM & Sales`, `Inventory & Purchase`).

---

## 1. Core Architectural Pillars

1. **100% Unified Strict TypeScript:** One shared static type graph from PostgreSQL (`Drizzle ORM`) → declarative `Zenblock` schemas (`Zod`) → typed RPC & OpenAPI 3.1 (`Hono` + `oRPC`) → auto-generated `MCP` tools (`@modelcontextprotocol/sdk`) → `ZenUI` (`Vite + React 19 + TanStack`).
2. **2-Container Self-Hosting (`ozeno` + `postgres`):** PostgreSQL 17+ handles ACID ledgers (`NUMERIC(20,6)`), multi-tenant/company isolation (`RLS`), custom fields (`JSONB` + `Zod`), AI vector memory (`pgvector`), `⌘K` search (`tsvector` + `pg_trgm`), and durable background queues (`PgBoss` / `DBOS`). Zero Redis, Kafka, Elasticsearch, or external vector DB sprawl.
3. **Financial Math Invariant:** Never use IEEE 754 JS `number` for money, tax rates, or stock quantities. Enforce branded `Money` / `Decimal` (`BigInt` minor units + `decimal.js`) in TypeScript and `NUMERIC(20, 6)` with DB-level `CHECK` constraints (`Debits = Credits`) in PostgreSQL.

---

## 2. The `~15k LOC` Root Kernel (`packages/kernel/`)

Every business module is authored as a declarative **`Zenblock`** specification. From one source of truth, the Root Kernel automatically generates:

- **Schema & Migrations (`Drizzle ORM`)** + `RLS` tenant/company policies and RBAC/ACL enforcement.
- **Typed RPC & REST (`Hono` + `oRPC`)** + OpenAPI 3.1 spec.
- **Native `MCP` Tools (`@modelcontextprotocol/sdk`)**: Permission-scoped `simulate`, `propose`, `query`, and `audit` tools for internal and external AI agents (`Vercel AI SDK`, `BYOK` for Gemini/Claude/OpenAI/Ollama — zero model lock-in).
- **Postgres `SAVEPOINT` Diff & Proposal Engine:**
  - Every agentic write executes inside `BEGIN` + `SAVEPOINT dry_run`.
  - In `Shadow Mode` / `Co-Pilot`, the kernel captures the exact `Before ↔ After` row/ledger diff + optimistic row version hash, executes `ROLLBACK TO SAVEPOINT`, and persists an immutable `AgentProposal` rendered in **Zenith Indigo** (`--oz-agent-*`).
  - On human approval (`Cmd+Enter`) or authorized `Autopilot` policy, the kernel replays atomically and executes `COMMIT`, recorded in **Ozeno Jade** (`--oz-truth-*`) with an immutable audit hash.
- **Omnichannel Record Timeline & Message Bus (`record_messages` + `ChannelEnvelope`):** Every `Zenblock` record inherits an inline contextual thread (`Public Reply` vs. `Internal Note`) + immutable `audit_events`. External channels (Email, WhatsApp Business, Magic-Link Portal/Widget) and internal notifications (Slack/Teams) plug into one normalized bus — eliminating bloated standalone chat clones.

---

## 3. Dual-License Monorepo Topology

```text
ozeno/
├── packages/
│   ├── kernel/        # AGPLv3 — ~15k LOC Root Kernel
│   ├── zenui/         # MIT    — Tokens (ozeno-tokens.css/dtcg.json), Auto-Renderer, TanStack Grid
│   └── cli/           # AGPLv3 — `ozeno init`, `ozeno dev`, `ozeno agent simulate`
├── modules/           # AGPLv3 — Core & Community Zenblocks (P1: accounting, crm, inventory, purchase)
├── enterprise/        # OEL    — Source-Available (multi-entity, autopilot-governance, sso, studio-pro)
├── apps/
│   ├── web/           # AGPLv3 — Vite + React 19 ERP SPA + finalized brand SVGs
│   └── server/        # AGPLv3 — Hono + Drizzle + MCP + PgBoss unified runtime
└── specs/             # AGPLv3 — Frozen module specs (`specs/<module>.spec.md`)
```

**Import Boundary Rule:**
- `packages/zenui/` has **zero** imports from `packages/kernel/`, `modules/`, or `enterprise/`.
- `packages/kernel/` and `modules/` have **zero** imports from `enterprise/`.

---

## 4. `ZenUI` Design System & Epistemic Color Contract

- **Tokens:** `packages/zenui/tokens/ozeno-tokens.css` & `packages/zenui/tokens/ozeno-tokens.dtcg.json`.
- **Epistemic Contract:**
  - `Ozeno Jade` (`--oz-truth-*`) = Committed deterministic database truth.
  - `Zenith Indigo` (`--oz-agent-*`) = AI-staged proposals, diffs, and `Shadow Mode` simulations.
- **Typography & Density:** `Plus Jakarta Sans` (display/wordmark), `Inter` (UI), `JetBrains Mono` + `.tabular-nums` (ledgers/metrics); virtualized `TanStack Table v8` grids supporting `Compact (32px)`, `Default (40px)`, and `Comfortable (48px)`.
- **Modular App Icons (`apps/web/public/brand/app-icons/`):** 16 official modules × 3 variants (`dark`, `light`, `glyph` — 48 vector SVGs) across 5 chromatic domain families (`--oz-app-*`).

---

## 5. Verification Harness (CI Gate)

- **Static Gate:** `tsc --noEmit` + schema/lint validation (`<200ms` feedback).
- **Invariant Fuzzing (`Vitest` + `fast-check`):** Randomized multi-currency invoice, tax-rounding, credit-note, void, and refund sequences proving `SUM(Debits) === SUM(Credits)` and zero `RLS` cross-tenant leaks.
- **Visual & Density QA (`Playwright`):** Dark/Light themes and `Compact / Default / Comfortable` grid densities.
