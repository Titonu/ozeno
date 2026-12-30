# Ozeno

> **🚧 Quiet Public Pre-Alpha** — Ozeno is under active foundation engineering (`P0: Deterministic Root Kernel`). APIs, schemas, and module interfaces are not yet stable for production use.

**Chaos automated. Clarity elevated.**
**Ozeno** (`oh-ZEH-noh` / `/oʊˈzɛnoʊ/`) is the **AI-First Open Business OS** — a calm, community-driven ERP where autonomous AI absorbs operational chaos inside an unbroken Open Loop (`o[zen]o`), so humans lead in `Zero-State` clarity.

- **Web & Ecosystem Root:** `https://ozeno.id`
- **Community:** **Ozenans** (*Citizens of the Open Loop & Artisans of Zen*)
- **Core Stack:** 100% End-to-End Strict TypeScript • PostgreSQL 17+ (`RLS`, `pgvector`, `NUMERIC(20,6)`) • `Hono` + `oRPC` + `Drizzle ORM` + `Zod` • `Vite` + `React 19` + `TanStack` + `ZenUI` • Native `MCP` (`BYOK` / open models)

---

## Architecture at a Glance

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the complete technical canon.

| Directory | License | Purpose |
| :--- | :--- | :--- |
| `packages/kernel/` | `AGPLv3` | `~15k LOC` Deterministic Root Kernel (Metadata ORM, Double-Entry Ledger, Postgres `SAVEPOINT` Diffs, Native `MCP` Server, Record Timeline) |
| `packages/zenui/` | `MIT` | `ZenUI` Design Tokens (`--oz-truth-*`, `--oz-agent-*`, `--oz-app-*`) & Auto-Renderer |
| `packages/cli/` | `AGPLv3` | `ozeno` CLI (`init`, `dev`, `agent simulate`) |
| `modules/` | `AGPLv3` | Community & Core `Zenblocks` (`P1` Wedge: Accounting, CRM & Sales, Inventory & Purchase) |
| `enterprise/` | `OEL` | Source-available Enterprise extensions (Multi-Entity Consolidation, Autopilot Governance, SSO/SCIM, Studio Pro) |
| `apps/web/` | `AGPLv3` | `Vite + React 19` ERP Workspace SPA |
| `apps/server/` | `AGPLv3` | Unified `Hono + Drizzle + MCP + PgBoss` Runtime |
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
