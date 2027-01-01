# Ozeno Unified Runtime Server (`apps/server` — `Hono` API & `MCP` Surface) — Technical Specification

> **Status:** Superseded by [foundation](./foundation.spec.md), [identity](./identity.spec.md) and [hardening](./hardening.spec.md). The proposal routes and in-memory state it describes were removed, and [setup](./setup.spec.md) replaced the action routes with `POST /api/v1/actions/:name`. • **Package:** `apps/server` (`@ozeno/server`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** `@ozeno/kernel`, `@ozeno/accounting`, `@ozeno/crm`, `@ozeno/inventory`, `@ozeno/purchase`

---

## 1. Purpose & Boundaries

**`@ozeno/server`** is the unified `Hono` TypeScript HTTP/RPC runtime that exposes the entire `P1` Zero-State Wedge (**Accounting**, **CRM & Sales**, **Inventory**, **Purchase & 3-Way Match**, **AI `SAVEPOINT` Proposals**, **SHA-256 Audit Chain**, and **Compiled `MCP` Tools**) over strict `Zod`-validated JSON endpoints with fail-closed tenant/company scoping (`X-Tenant-Id`, `X-Company-Id`) and exact string-serialized `BigInt` monetary values (zero JS float conversion over the wire).

### In Scope (`P1` Vertical Slice A, `AGPLv3`)
1. **Strict Tenant/Company Scope Gate (`I-API-01`)** — every `/api/v1/*` business endpoint requires valid `X-Tenant-Id` and `X-Company-Id` headers (defaulting only when explicitly configured on the dev demo seed; failing closed with `403` `TenantIsolationError` on cross-tenant/company requests and `400` on blank headers).
2. **Unified Workspace Snapshot & Live Trial Balance (`GET /api/v1/dashboard`, `I-API-02`)** — returns Parties, CoA, Invoices/Bills, Journal Entries, Live Trial Balance (`isBalanced`, `totalDebits`, `totalCredits` as exact decimal strings), CRM Pipeline & Sales Orders, Inventory Products/Locations/Availability/FIFO Layers, Purchase Orders, Pending/Committed `AgentProposal`s, and `auditChainValid` (`verifyAuditChain`).
3. **End-to-End CRM Order → Accounting Invoice Flow (`I-API-03`)** —
   - `POST /api/v1/crm/opportunities/:id/advance` — advances opportunity stage via `advanceOpportunityStage`, records `StageTransitionEvent`, appends tamper-evident SHA-256 audit event.
   - `POST /api/v1/crm/orders/:id/invoice` — converts confirmed `SalesOrder` into draft `Invoice` (`convertOrderToDraftInvoice`) and posts balanced GL entry (`postInvoice`), keeping Trial Balance strictly balanced.
4. **End-to-End Purchase Goods Receipt → 3-Way Match → Stock Interim Clearing (`I-API-04`)** —
   - `POST /api/v1/purchase/orders/:id/receive` — calls `receivePurchaseOrderLine` (updates FIFO Inventory + `Debit Inventory Asset / Credit Stock Interim`).
   - `POST /api/v1/purchase/orders/:id/bill` — calls `createMatchedVendorBill` + `postInvoice`, returning `422` on `ThreeWayMatchError` (out-of-tolerance price or unreceived qty) and clearing `Stock Interim` to `0` on matched bills.
5. **AI `SAVEPOINT` Proposal Staging & Optimistic Approval (`I-API-05`)** —
   - `POST /api/v1/agents/proposals` — stages a `Co-Pilot` / `Shadow` proposal via `runInSavepointSandbox` (**Zenith Indigo** `pending`, `rolledBack: true`).
   - `POST /api/v1/agents/proposals/:id/approve` — commits via `approveProposal` with optimistic `expectedVersionHash` check (**Ozeno Jade** `committed`, returning `409` on stale version or double-approval).
6. **Health & Compiled `MCP` Tools Discovery (`GET /api/v1/health`, `GET /api/v1/mcp/tools`, `I-API-06`)** — compiles and exposes all 24 scoped `MCP` tools across the 6 `P1` Zenblocks (`accounting_invoice`, `accounting_bank_reconciliation`, `accounting_fx`, `crm_sales`, `inventory`, `purchase`).

### Out of Scope (`P1` Vertical Slice A)
- Production JWT/OAuth2/OIDC session identity provider (`OEL` SSO in Phase 4).
- External LLM API network calls (`BYOK` streaming router in Phase 3).
- Full Drizzle SQL table persistence for CRM/Inventory/Purchase (Kernel PG `SAVEPOINT`/`RLS` tables already exist in `@ozeno/kernel/src/pg.ts`; this vertical slice provides an injectable `WorkspaceStore` interface backed by deterministic in-memory state for fast CI + dev preview, ready for Drizzle PG adapter swap).
- Imports from `enterprise/` (`OEL`).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Error Classes & HTTP Status Mapping
- `400 Bad Request` — Zod schema validation failures, invalid dates/amounts, blank headers
- `403 Forbidden` — `TenantIsolationError` / cross-tenant or cross-company scope mismatch
- `404 Not Found` — missing opportunity, sales order, purchase order, or proposal ID
- `409 Conflict` — `OptimisticLockError`, `ProposalStateError`, invalid state transitions (`InvalidSalesOrderStateError`, `InvalidPurchaseOrderStateError`, `InvalidInvoiceStateError`)
- `422 Unprocessable Entity` — domain invariant rejections (`ThreeWayMatchError`, `OverReceiptError`, `InsufficientStockError`, `PeriodClosedError`, `UnbalancedEntryError`)

### 2.2 Public Exports (`apps/server/src/index.ts`)
- `WorkspaceState` — typed immutable state container holding tenant/company scoped domain records, `AgentProposal`s, `StageTransitionEvent`s, and tamper-evident `AuditEvent[]` chain
- `OzenoAppOptions` — `{ readonly initialState?: WorkspaceState; readonly allowCorsOrigin?: string }`
- `createSeededWorkspaceState(tenantId?, companyId?)`: returns deterministic seeded P1 workspace (`tenant-demo` / `company-hq`) with balanced opening Trial Balance, active Parties, CoA, open fiscal period, CRM opportunity + confirmed sales order, Inventory products/locations/FIFO stock, Purchase order ready for 3-way match, and 1 pending **Zenith Indigo** AI proposal
- `createOzenoApp(options?)`: returns `{ readonly app: Hono; readonly getState: () => WorkspaceState }`
- Zero floating-point JSON serialization: all `bigint` minor units serialize strictly as exact decimal strings (`"150000"`) and formatted display strings (`"$1,500.00"`).

---

## 3. Acceptance Criteria

1. `pnpm run typecheck` passes with `strict: true`, zero `any` across all 6 workspace packages (`@ozeno/kernel`, `@ozeno/accounting`, `@ozeno/crm`, `@ozeno/inventory`, `@ozeno/purchase`, `@ozeno/server`).
2. All `Vitest` integration tests (`I-API-01` through `I-API-06`) pass via Hono's in-process `app.request(...)`, alongside zero regressions in all prior `75/75` unit tests and `7/7` PG CI tests.
3. Dual-license boundary guard confirms zero imports from `enterprise/` into `apps/server/`.
