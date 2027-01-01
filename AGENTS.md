# Ozeno — AI Coding Agent Rules (Public Repo)

> **Scope:** Contributor-safe engineering invariants for the **Ozeno** monorepo (`https://ozeno.id`).
> **Architecture Canon:** Read `docs/ARCHITECTURE.md` before designing schemas, kernel primitives, or UI components.

## 1. Non-Negotiable Technical Invariants

1. **100% End-to-End Strict TypeScript:** Never introduce Python/Go/Rust runtimes or `any` types in kernel or module code. All schemas are declarative `Zod` definitions shared across `Drizzle ORM`, `Hono` + `oRPC`, `MCP` tools, and `ZenUI`.
2. **Zero Floating-Point Financial Math:** NEVER use JS `number` for money, tax rates, exchange rates, or stock quantities. Use branded `Money` / `Decimal` (`BigInt` minor units + `decimal.js`) in TypeScript and `NUMERIC(20, 6)` in PostgreSQL.
3. **Deterministic Ledger & Postgres `RLS`:**
   - Every ledger write must enforce `SUM(Debits) === SUM(Credits)` inside an ACID transaction.
   - Every tenant/company query — including `MCP` agent tool calls — MUST execute under PostgreSQL **Row-Level Security (`RLS`)**.
4. **Postgres `SAVEPOINT` Sandbox for All AI Mutations:**
   - Never bypass the Kernel's `BEGIN + SAVEPOINT dry_run` diff engine for agentic writes.
   - Default to `Shadow Mode` / `Co-Pilot` (`ROLLBACK TO SAVEPOINT` + persist `AgentProposal`). Only `COMMIT` directly when policy explicitly authorizes `Autopilot` or a human approves with optimistic version check.
5. **2-Container Self-Hosting Budget:** Do not add Redis, Kafka, Elasticsearch, or external vector DB dependencies. Use PostgreSQL 17+ (`pgvector`, `tsvector`, `pg_trgm`, `PgBoss`/`DBOS`).
6. **Keep the Root Kernel Lean (`~15k LOC`):** Business logic belongs in `modules/` (`Zenblocks`), never hardcoded in `packages/kernel/`.

## 2. Design System (`ZenUI`) & Brand Contract

- **Epistemic Color Contract (Never Violate):**
  - **Ozeno Jade (`--oz-truth`, `--oz-truth-tint`)** = Verified deterministic database/ledger truth (`COMMIT`).
  - **Zenith Indigo (`--oz-agent`, `--oz-agent-tint`)** = AI-staged proposals, `Shadow Mode` / `Co-Pilot` diffs (`SAVEPOINT`).
  - Never style unverified AI output with Jade, and never style committed ledger truth with Indigo.
  - Use neither colour for anything else: not for buttons, menus, charts, icons or success messages. Every state also has its own shape and word (`specs/zenui-v2.spec.md`).
- **Tokens & Typography:** Bind all UI styling 1:1 to `packages/zenui/tokens/ozeno-tokens.css` (`Plus Jakarta Sans` for headings, `Hanken Grotesk` + `.tabular-nums` for everything else, numbers included). Fonts ship with the app; never load them from another host. Support `Compact (32px)`, `Default (40px)`, and `Comfortable (48px)` grid densities.
- **Terminology:** Community members are **Ozenans** (`oh-ZEH-nanz`). Modules are **Zenblocks**. Vertical packs are **Blueprints**.

## 3. Dual-License & Spec Boundaries

- `packages/kernel/`, `packages/cli/`, `modules/`, `apps/` → **AGPLv3** (open core; zero proprietary model lock-in; `BYOK` + open `MCP`).
- `packages/zenui/` → **MIT** (never import `AGPLv3` or `OEL` code into `packages/zenui/`).
- `enterprise/` → **OEL** (source-available; `packages/kernel/` and `modules/` must NEVER import from `enterprise/`).
- **Spec-First (`ISDLC`):** Do not write production module code without a frozen `specs/<module>.spec.md` and failing invariant tests (`Vitest` + `fast-check`) first.
- **Security:** Never commit `.env`, API keys, private founder strategy, or credentials to this public repository.
