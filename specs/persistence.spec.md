# Ozeno PostgreSQL 17 Persistence & 2-Container Self-Hosting — Technical Specification

> **Status:** Superseded by [specs/foundation.spec.md](./foundation.spec.md) (Foundation PR D cutover). The JSON snapshot store and `@ozeno/kernel/pg` it describes were removed.
>
> Previously: Frozen (Human Gate #1 — 2026-12-31) • **Package:** `apps/server` (`@ozeno/server`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** `@ozeno/kernel` (`@ozeno/kernel/pg`), `@ozeno/accounting`, `@ozeno/crm`, `@ozeno/inventory`, `@ozeno/purchase`, `@ozeno/web`

---

## 1. Purpose & Boundaries

**`P1` Vertical Slice C** upgrades `@ozeno/server` from in-memory demo state to durable **PostgreSQL 17** persistence backed by `@ozeno/kernel/pg` (`SET LOCAL ROLE ozeno_app` + `FORCE ROW LEVEL SECURITY` + real `BEGIN + SAVEPOINT dry_run`), and packages the entire **Ozeno `P1` Zero-State Wedge** (`@ozeno/web` + `@ozeno/server` + `pgvector/pgvector:pg17`) into the **2-Container Self-Hosting Budget** (`ozeno` + `postgres`, zero Redis/Kafka/Elasticsearch/Nginx sidecars).

### In Scope (`P1` Vertical Slice C, `AGPLv3`)
1. **Injectable `WorkspaceStore` Port (`apps/server/src/store.ts`)** —
   - `MemoryWorkspaceStore` (default when `DATABASE_URL` is unset — preserves zero-DB unit tests and instant local dev).
   - `PgWorkspaceStore` (activated automatically when `DATABASE_URL` is set — persists every tenant/company workspace in PostgreSQL 17 inside `withTenantTransaction` under non-superuser role `ozeno_app`).
2. **Pragmatic Hybrid PostgreSQL 17 Schema (`initServerPgSchema`)** —
   - **Real SQL Double-Entry Ledger:** Every posted `JournalEntry` (opening balance, CRM Order → Invoice, Purchase Goods Receipt, 3-Way Matched Vendor Bill) writes atomically into `kernel_journal_entries` + `kernel_journal_lines` (`NUMERIC(20, 6)` with PostgreSQL `SUM(debit) = SUM(credit)` check before `COMMIT`).
   - **Real SQL `SAVEPOINT` AI Sandbox:** `POST /api/v1/agents/proposals` and `POST /api/v1/agents/proposals/:id/approve` execute real PostgreSQL `BEGIN + SAVEPOINT dry_run` / `ROLLBACK TO SAVEPOINT` against `kernel_records` + `kernel_agent_proposals` under `ozeno_app` `RLS`.
   - **RLS-Protected Aggregate Snapshot (`workspace_snapshots`):** Per `(tenant_id, company_id)` row with `SELECT ... FOR UPDATE`, optimistic `version BIGINT NOT NULL DEFAULT 1`, `snapshot JSONB NOT NULL`, and `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`. Enforces `FORCE ROW LEVEL SECURITY` using the exact `tenant_isolation_policy` (`app.tenant_id` / `app.company_id`).
3. **Lossless `BigInt` JSON Codec (`encodeWorkspaceState` / `decodeWorkspaceState`)** —
   - Serializes every `bigint` using a tagged envelope (`{ "__oz_bigint__": "<signed-decimal-string>" }`) so nested `Money.minorUnits` and `bigint` fields round-trip identically without IEEE 754 JS `number` conversion or silent stringification drift.
   - Rejects malformed envelopes (non-integer strings, extra keys) with explicit validation errors.
4. **Atomic Transaction Semantics** —
   - Every mutating endpoint runs inside a single PostgreSQL transaction scoped to `(tenantId, companyId)`:
     - Locks the tenant's `workspace_snapshots` row (`FOR UPDATE`).
     - Computes the domain state transition in strict TypeScript.
     - Writes any newly posted `JournalEntry` to `kernel_journal_entries` + `kernel_journal_lines` and verifies `SUM(debit) = SUM(credit)` inside PostgreSQL.
     - Updates `workspace_snapshots.snapshot` and increments `version = version + 1`.
     - If any invariant fails (e.g. `ThreeWayMatchError`, `OptimisticLockError`, `UnbalancedEntryError`), the entire transaction rolls back cleanly with zero partial writes.
5. **True 2-Container Self-Hosting (`Dockerfile` + `docker-compose.yml`)** —
   - **Container 1 (`ozeno`):** Multi-stage Node 24 Alpine image building `@ozeno/web` (`vite build`) and running `@ozeno/server` on port `4000`, serving `/api/*` and static SPA assets (`apps/web/dist`) with `index.html` fallback for non-API GET routes (zero Nginx sidecar).
   - **Container 2 (`postgres`):** `pgvector/pgvector:pg17` with persistent named volume and `pg_isready` healthcheck.
   - Zero Redis, zero Kafka, zero Elasticsearch, zero external vector DB.
6. **PostgreSQL Integration & Codec Tests (`apps/server/tests/server-pg.test.ts` + `pnpm run test:pg`)** —
   - Wired into GitHub Actions CI (`pnpm run test:pg` against `pgvector/pgvector:pg17`).

### Out of Scope (`P1` Vertical Slice C)
- Full Drizzle SQL normalization of CRM, Inventory, and Purchase sub-tables (`opportunities`, `stock_moves`, `parties`, `invoices`) — intentionally deferred to `P2` `Ozeno Pulse` when direct SQL analytical joins / NL-to-SQL pivots are required.
- Production JWT/OAuth2/OIDC auth & `OEL` SSO (Phase 4).
- Multi-entity consolidation or intercompany eliminations (`OEL`, Phase 4).
- External LLM API streaming routers (`BYOK`, Phase 3).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Database Tables (`workspace_snapshots`)
```sql
CREATE TABLE IF NOT EXISTS workspace_snapshots (
  tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
  company_id TEXT NOT NULL CHECK (btrim(company_id) <> ''),
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  snapshot JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id)
);
```
- `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`.
- `tenant_isolation_policy` scoped `TO ozeno_app` requiring non-empty `current_setting('app.tenant_id', true)` and `current_setting('app.company_id', true)` matching `(tenant_id, company_id)` on both `USING` and `WITH CHECK`.
- Grants strictly `SELECT, INSERT, UPDATE, DELETE` on `workspace_snapshots` to `ozeno_app`.

### 2.2 Public Exports (`apps/server/src/store.ts` & `apps/server/src/index.ts`)
- `WorkspaceStore` interface (`read(ctx)`, `seedIfMissing(ctx, factory)`, `transact(ctx, fn)`).
- `encodeWorkspaceState(state)` / `decodeWorkspaceState(raw)`.
- `MemoryWorkspaceStore` & `PgWorkspaceStore`.
- `initServerPgSchema(pool)` — calls `initKernelPgSchema(pool)` and creates/secures `workspace_snapshots`.
- `OzenoAppOptions` extended with optional `readonly store?: WorkspaceStore` and `readonly staticDir?: string`.
- Backward-compatible `createOzenoApp(options?)` API: when `store` is omitted, defaults to `MemoryWorkspaceStore` seeded with `options?.initialState ?? createSeededWorkspaceState()`.

### 2.3 Security & Fail-Closed Rules
- Static asset serving must defend against path traversal (`path.resolve` containment check inside `staticDir`) and must NEVER intercept `/api/*` routes (unknown `/api/*` routes still return JSON `404`).
- `PgWorkspaceStore` never executes tenant reads or writes as superuser; every query runs under `SET LOCAL ROLE ozeno_app`.
- Cross-tenant requests fail closed with `403` (or empty scoped result strictly isolated by PG `RLS`).
- `DATABASE_URL` and any credentials are read strictly via `import { env } from "node:process"` (`env["DATABASE_URL"]`), never hardcoded in source or committed environment files.

---

## 3. Acceptance Criteria

1. **`I-PG-API-01` (Multi-Tenant `RLS` Isolation):** Two tenants (`tenant-a / company-a` and `tenant-b / company-b`) share one PostgreSQL 17 database; mutating CRM/Accounting/Purchase in Tenant A never leaks into Tenant B snapshots, journal entries, or proposals.
2. **`I-PG-API-02` (Restart Durability):** Mutate CRM Opportunity + Order→Invoice + Purchase Receipt + 3-Way Matched Bill in `app1`, destroy `app1`, create `app2` against the same PostgreSQL pool → exact `BigInt` Trial Balance, `Stock Interim = 0`, FIFO layers, and `auditChainValid === true` survive unchanged.
3. **`I-PG-API-03` (SQL Ledger Balance Parity):** Every posted `JournalEntry` exists inside `kernel_journal_entries` + `kernel_journal_lines` (`NUMERIC(20, 6)`) with PostgreSQL-verified `SUM(debit) = SUM(credit)` under `ozeno_app`.
4. **`I-PG-API-04` (Real SQL `SAVEPOINT` & Optimistic Approval):** Staging a `Co-Pilot` proposal executes `BEGIN + SAVEPOINT dry_run` + `ROLLBACK TO SAVEPOINT` and persists `pending` / `zenith_indigo`; approving across a server restart flips it to `committed` / `ozeno_jade`, and double-approval fails with `409`.
5. **`I-PG-API-05` (Lossless `BigInt` Codec & Safe SPA Fallback):** `fast-check` (`1000` runs) verifies exact round-trip preservation for signed `BigInt`s, nested arrays/objects, and rejection of malformed envelopes; static asset handler rejects path traversal (`/../`) and returns JSON `404` for unknown `/api/*` paths.
6. **Zero Regressions:** `pnpm run typecheck` (all 8 packages), `pnpm run test` (88/88+ unit tests), `pnpm run test:pg` (7 kernel PG + 5 server PG = 12/12 PG CI tests), and `pnpm --filter @ozeno/web run build` all pass cleanly.
7. **2-Container Budget Verified:** `Dockerfile` + `docker-compose.yml` define exactly 2 services (`ozeno` + `postgres`), zero Redis/Kafka/Elasticsearch/Nginx.
