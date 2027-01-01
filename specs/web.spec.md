# Ozeno ZenUI (`MIT`) & Web ERP SPA (`apps/web`, `AGPLv3`) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2026-12-31) • **Packages:** `packages/zenui` (`@ozeno/zenui`, `MIT`), `apps/web` (`@ozeno/web`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** [specs/server.spec.md](./server.spec.md) (`@ozeno/server`)

> **Amended by:** [zenui-v2](./zenui-v2.spec.md) (2027-01-02), which replaces the theme, icon, badge and workspace descriptions below and `I-UI-02`, and changes `I-UI-01`.

---

## 1. Purpose & Dual-License Boundaries

**Vertical Slice B** ships the **MIT-licensed `@ozeno/zenui`** design-token & epistemic helper package alongside the **`AGPLv3` `@ozeno/web`** Vite + React 19 ERP SPA connected live to `@ozeno/server` (`/api/v1/*`).

### Strict Dual-License Boundary
- **`packages/zenui/` (`MIT`):** ZERO imports from `packages/kernel/`, `modules/`, `apps/`, or `enterprise/`. Exports `tokens/ozeno-tokens.css`, epistemic color contract mapping (**Ozeno Jade** `--oz-truth-*` vs. **Zenith Indigo** `--oz-agent-*`), grid density config (`compact: 32px`, `default: 40px`, `comfortable: 48px`), and zero-float `BigInt`-string money formatter (`formatMinorUnits`).
- **`apps/web/` (`AGPLv3`):** Consumes `@ozeno/zenui` tokens/helpers, finalized vector brand assets (`/brand/logo/*` and `/brand/app-icons/{dark|light}/*`), and live `@ozeno/server` JSON endpoints via Vite dev proxy (`/api` → `http://localhost:4000`). Zero imports from `enterprise/`.

### In Scope (`P1` Vertical Slice B)
1. **Epistemic UI Shell** — Persistent sidebar using official modular app icon SVGs, top bar with **Zen Obsidian (Dark)** / **Warm Alabaster (Light)** theme toggle, **3 Grid Densities** (`Compact 32px`, `Default 40px`, `Comfortable 48px`), live **Trial Balance Balanced** badge (**Ozeno Jade**), and live **SHA-256 Audit Chain Valid** indicator.
2. **6 Interactive Workspaces:**
   - **Overview & AI Proposals:** KPI summary cards, pending **Zenith Indigo** `SAVEPOINT` `Before ↔ After` diffs with one-click **Approve → Ozeno Jade**, and tamper-evident SHA-256 Audit Chain timeline.
   - **Accounting:** Live Trial Balance in `.tabular-nums` (`Debits`, `Credits`, `Net`), Posted Journal Entries, and Invoices/Bills.
   - **CRM & Sales:** Dynamic pipeline table, **Advance Stage** action (emitting `StageTransitionEvent`), and confirmed `SalesOrder` **Convert & Post Invoice** action.
   - **Inventory:** Product catalog (`SKU`, `barcode`, `costingMethod: fifo`), active internal warehouse availability (`onHand`, `reserved`, `available`), and FIFO `ValuationLayer`s.
   - **Purchase & 3-Way Match:** PO queue with one-click **Receive Goods**, **Test Overpriced Bill (`422`)** demo guard, and **3-Way Match & Bill** clearing `Stock Interim` to `$0.00`.
   - **MCP Tools Inspector:** All `24` compiled scoped `MCP` tools across the `6` `P1` Zenblocks (`query`, `simulate`, `propose`, `audit`).

### Out of Scope (`P1` Vertical Slice B)
- Client-side offline sync / IndexedDB mutation queue (`P4` POS / offline mode).
- Drag-and-drop Kanban board & inline spreadsheet formulas (`Ozeno Pulse` `P2`).
- Production SSO / login screen (`OEL` Phase 4).
- Imports from `enterprise/` (`OEL`).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 `@ozeno/zenui` (`MIT`) Contracts
- `EpistemicState`: `"ozeno_jade" | "zenith_indigo"`
- `GridDensity`: `"compact" | "default" | "comfortable"`
- `ThemeMode`: `"dark" | "light"`
- `EpistemicTokenSpec`: `{ readonly state: EpistemicState; readonly label: string; readonly solidVar: string; readonly bgVar: string; readonly borderVar: string; readonly textVar: string }`
- **`formatMinorUnits(minorUnitsStr, currency, scale?)` — I-UI-01:** formats an exact signed integer `BigInt` decimal string (e.g. `"-150025"` → `"-$1,500.25"` or `"USD 1,500.25"`, zero `Number()` / `parseFloat()` arithmetic on monetary magnitudes). Rejects non-integer strings or invalid `scale` (`0..6`).
- **`getEpistemicTokenSpec(state)` — I-UI-02:** maps `"ozeno_jade"` strictly to `--oz-truth-*` (verified deterministic ledger truth) and `"zenith_indigo"` strictly to `--oz-agent-*` (AI-staged `SAVEPOINT` proposals). Never swaps them.
- **`getGridDensityHeightPx(density)` — I-UI-03:** returns exact row heights: `compact -> 32`, `default -> 40`, `comfortable -> 48`.

---

## 3. Acceptance Criteria

1. `pnpm run typecheck` passes with `strict: true`, zero `any` across all `8` workspace packages.
2. `packages/zenui` invariant tests (`I-UI-01` – `I-UI-03`) pass with `>= 1,000` `fast-check` runs, alongside zero regressions in existing `84/84` tests + `7/7` PG CI tests.
3. `pnpm --filter @ozeno/web run build` produces a clean production Vite bundle.
4. Dual-license boundary guard confirms zero `packages/kernel/`, `modules/`, `apps/`, or `enterprise/` imports inside `packages/zenui/`, and zero `enterprise/` imports inside `apps/web/`.
