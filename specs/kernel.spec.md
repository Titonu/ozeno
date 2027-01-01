# Ozeno Root Kernel (`P0`) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2026-12-31) • **Package:** `packages/kernel` (`@ozeno/kernel`, `AGPLv3`) • **LOC Budget:** `~15,000 LOC` max
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)

---

## 1. Purpose & Boundaries

`@ozeno/kernel` is the lean, deterministic **Layer 0** engine for Ozeno. Every business module (`Zenblock`) is declared once as a `Zod`-backed specification and compiled by the Kernel into storage schemas, tenant-isolated queries, typed RPC endpoints, permission-scoped `MCP` tools, and `ZenUI` metadata.

### In Scope (`P0`)
1. **Branded Financial Primitives (`Money`, `Decimal`)** — zero IEEE 754 JS `number` math.
2. **Deterministic Double-Entry Ledger Engine** — immutable, balanced journal entries (`SUM(Debits) === SUM(Credits)`).
3. **Layer 0 `ACL` / `RLS` & `agent_principal` Sandboxing** — least-privilege tenant/company isolation for humans and AI agents.
4. **Postgres `SAVEPOINT` Diff & `AgentProposal` Engine** — safe dry-run staging (`Shadow Mode` / `Co-Pilot`) and optimistic-locked commit (`Autopilot` / Human Approval). **Replaced:** see section 2.4.
5. **Declarative `Zenblock` Registry & `MCP` Tool Compiler** — single `Zod` schema → Drizzle table metadata, `oRPC` contract, and scoped `simulate` / `propose` / `query` / `audit` `MCP` tools.
6. **Omnichannel Record Timeline & Audit Log** — `record_messages` (`public_reply` | `internal_note`) + tamper-evident `audit_events` hash chain.

### Out of Scope (`P0`)
- Business module logic (`Accounting` CoA templates, `CRM`, `Inventory`, `Purchase` — belong in `modules/`).
- Enterprise governance (`Multi-Entity Consolidation`, `ABAC` column masking, `SAML`/`OIDC` `SSO`, `Autopilot` maker-checker — belong in `enterprise/`).
- Standalone chat (`Discuss`), Live Chat, VoIP, or external infra (Redis, Kafka, Elasticsearch, Pinecone).
- Imports from `enterprise/` (enforced by import-boundary CI check).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Financial Primitives (`Money` & `Decimal`)
- **Types:**
  - `Money`: `{ readonly minorUnits: bigint; readonly currency: CurrencyCode; readonly scale: number }` (ISO-4217 uppercase 3-letter code; `scale` integer `0..6`).
  - `DecimalString`: exact decimal string serialized to/from PostgreSQL `NUMERIC(20, 6)` via `decimal.js`.
- **Invariants:**
  - **I-FIN-01 (No Float Contamination):** Construction (`createMoney`, `toDecimalString`) throws `InvalidMoneyError` on invalid ISO-4217 currency codes, scales outside integer `0..6`, non-numeric/float contamination, or `>6` fractional digits; canonical storage uses `bigint` minor units / `decimal.js`.
  - **I-FIN-02 (Currency Safety):** Adding or subtracting `Money` with mismatched `currency` or `scale` throws `CurrencyMismatchError`.
  - **I-FIN-03 (Exact Allocation Conservation):** `allocateMoney(total, weights)` distributes remainders deterministically so `SUM(parts.minorUnits) === total.minorUnits` for any positive `weights` and any `total` (positive, zero, or negative).
  - **I-FIN-04 (Associativity / Round-Trip):** `parseMoney(formatMoney(m))` equals `m` identically.

### 2.2 Double-Entry Ledger Engine
- **Types:**
  - `LedgerLine`: `{ accountId: string; debit: Money; credit: Money; memo?: string }`
  - `JournalEntry`: `{ id: string; tenantId: string; companyId: string; currency: CurrencyCode; lines: readonly LedgerLine[]; postedAt: string; status: "posted" | "reversed"; reversalOfId?: string }`
- **Invariants:**
  - **I-LED-01 (Zero-Sum Balance):** A journal entry MUST satisfy `SUM(lines.debit.minorUnits) === SUM(lines.credit.minorUnits)` with at least 2 lines, else throw `UnbalancedEntryError`.
  - **I-LED-02 (One-Sided Lines):** Each line must have non-negative `debit` and `credit`, and strictly one of `debit > 0` or `credit > 0`.
  - **I-LED-03 (Currency Homogeneity):** Every line's `debit` and `credit` currency must match the entry's `currency`.
  - **I-LED-04 (Immutability & Reversal):** Posted entries are never mutated or deleted. Corrections create a new entry with `reversalOfId` where every line swaps `debit ↔ credit`, restoring net account balances to `0n`.

### 2.3 Layer 0 `ACL` / `RLS` & `agent_principal`

> **Partly replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `grantedPermissions`, `AgentManifest`, `deriveAgentContext`, `hasPermission`, `I-ACL-01` and `I-ACL-03` were removed. The role permissions in [identity](./identity.spec.md) are enforced instead. `I-ACL-02` still applies.

- **Types:**
  - `PermissionAction`: `"read" | "create" | "update" | "delete" | "approve" | "simulate" | "propose" | "audit"`
  - `SecurityContext`: `{ tenantId: string; companyId: string; actorType: "human" | "agent"; actorId: string; grantedPermissions: ReadonlyMap<string, ReadonlySet<PermissionAction>> }`
  - `AgentManifest`: `{ agentId: string; allowedPermissions: ReadonlyMap<string, ReadonlySet<PermissionAction>> }`
- **Invariants:**
  - **I-ACL-01 (Least-Privilege Intersection):** `deriveAgentContext(human, manifest)` produces permissions strictly equal to `manifest.allowedPermissions ∩ human.grantedPermissions` per resource. An AI agent can **never** escalate beyond its spawning human supervisor.
  - **I-ACL-02 (Tenant/Company Isolation):** Every generated RLS predicate and query scope binds both `tenant_id` and `company_id`. Cross-tenant or cross-company access returns empty/denied (`TenantIsolationError`).
  - **I-ACL-03 (Fail-Closed Default):** Any resource or action missing from `grantedPermissions` is denied.

### 2.4 Postgres `SAVEPOINT` Diff & `AgentProposal` Sandbox

> **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** this in-memory code and its tests were removed. It never wrote to the database.

- **Execution Modes:** `"shadow" | "copilot" | "autopilot"`
- **Flow:**
  1. Execute mutation inside `BEGIN` + `SAVEPOINT dry_run`.
  2. Compute exact `before` ↔ `after` diff and `versionHash` (SHA-256 of canonical row state).
  3. In `"shadow"` or `"copilot"` mode, always execute `ROLLBACK TO SAVEPOINT dry_run` and persist an immutable `AgentProposal` (`status: "pending"`, epistemic state: **Zenith Indigo**).
  4. On human approval (`approveProposal`) or authorized `"autopilot"` policy, verify current row `versionHash === proposal.expectedVersionHash` (else throw `OptimisticLockError`), replay inside a transaction, and `COMMIT` (epistemic state: **Ozeno Jade**).
- **Invariants:**
  - **I-SAV-01 (Dry-Run Side-Effect Freedom):** Running `"shadow"` or `"copilot"` leaves authoritative DB state identical to pre-execution state (`ROLLBACK TO SAVEPOINT` always runs, even on thrown errors).
  - **I-SAV-02 (Stale-Approval Rejection):** Approving a proposal whose `expectedVersionHash` no longer matches current state throws `OptimisticLockError` without committing.
  - **I-SAV-03 (Single-Commit Idempotency):** An already-committed or rejected proposal cannot be re-committed (`ProposalStateError`).

### 2.5 Declarative `Zenblock` Registry & `MCP` Tool Compiler
- Each `Zenblock` registers `{ name, version, schema (ZodObject), permissions, ledgerHooks? }`.
- From one definition, the compiler emits:
  - Scoped `MCP` tool definitions: `<block>.simulate`, `<block>.propose`, `<block>.query`, `<block>.audit`.
- **Invariants:**
  - **I-MCP-01 (Permission Mirroring):** `invokeMcpTool(ctx, tool, input, execute)` throws `PermissionDeniedError` when `hasPermission(ctx, tool.resource, tool.requiredAction)` is `false`, without invoking `execute`. **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `invokeMcpTool` was removed.
  - **I-MCP-02 (Schema Validation Gate):** Invalid tool payloads fail `Zod` parsing before opening a DB transaction.

### 2.6 Omnichannel Record Timeline & Audit Hash Chain
- **Message Visibility:** `"public_reply" | "internal_note"`
- **Audit Event:** `{ seq: number; entity: string; recordId: string; actorId: string; action: string; payloadHash: string; prevHash: string; hash: string; createdAt: string }`
- **Invariants:**
  - **I-AUD-01 (Visibility Isolation):** Queries scoped to external/customer portals NEVER return `"internal_note"` messages.
  - **I-AUD-02 (Tamper-Evident Chain):** `audit_events` forms a linear hash chain (`event[i].prevHash === event[i - 1].hash`). Modifying any historical event invalidates `verifyAuditChain(events)`.

### 2.7 Unified Party & Hierarchy Primitive
- **Purpose:** Lean Layer 0 identity (`person` or `organization`) shared across all Zenblocks (`Accounting`, `CRM`, `Purchase`, `Inventory`, `Desk`, `HR`) via `partyId` composition — avoiding the `res.partner` god-object anti-pattern.
- **Party:** `{ id, tenantId, companyId, kind: "person" | "organization", name, email?, phone?, parentPartyId?, isActive }`
- **Invariants:**
  - **I-PTY-01 (Identity & Email Uniqueness):** Rejects blank `id`/`tenantId`/`companyId`/`name`, duplicate `id`, malformed email syntax, or case-insensitive duplicate email within the same `(tenantId, companyId)` (`PartyError`).
  - **I-PTY-02 (Cycle-Free Scoped Hierarchy):** `parentPartyId` must reference an existing `Party` in the exact same `(tenantId, companyId)`; rejects self-parenting and cyclic ancestor chains (`PartyError`). `resolvePartyHierarchy` returns `[self, parent, ...]`.

---

## 3. Acceptance Criteria for `P0` Exit

1. `pnpm run typecheck` passes with `strict: true`, zero `any` in `packages/kernel/`.
2. All `Vitest` + `fast-check` invariant tests (`I-FIN-*`, `I-LED-*`, `I-ACL-*`, `I-SAV-*`, `I-MCP-*`, `I-AUD-*`, `I-PTY-*`) pass with `>= 1,000` randomized iterations per property.
3. PostgreSQL 17 integration test verifies real `BEGIN + SAVEPOINT` rollback and `RLS` cross-tenant isolation in CI.
4. License-boundary check confirms zero imports from `enterprise/` into `packages/kernel/` or `packages/zenui/`.
