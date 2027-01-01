# Ozeno CRM & Sales (`P1` Zero-State Wedge) — Technical Specification

> **Status:** Frozen (Human Gate #1 — 2026-12-31) • **Package:** `modules/crm` (`@ozeno/crm`, `AGPLv3`)
> **Architecture Canon:** [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) • **Depends On:** [specs/kernel.spec.md](./kernel.spec.md) (`@ozeno/kernel`), [specs/accounting.spec.md](./accounting.spec.md) (`@ozeno/accounting`)

---

## 1. Purpose & Boundaries

**Ozeno CRM & Sales** (`@ozeno/crm`) is the second `P1` Zero-State Wedge Zenblock. It composes `@ozeno/kernel`'s unified `Party` primitive (`partyId`, supporting person/organization hierarchies without a `res.partner` god-object), providing dynamic pipeline stages with transition event hooks, predictive-ready integer basis-point probabilities, exact-precision Quotations & Sales Orders (discounts + tax in integer `bps`), an exact zero-drift **Order-to-Invoice** bridge into `@ozeno/accounting`, and AI `Co-Pilot` / `Shadow` quote staging via `@ozeno/kernel`'s `SAVEPOINT` contract.

### In Scope (`P1` Slice 1, `AGPLv3`)
1. **Kernel `Party` Composition (`partyId`)** — links CRM opportunities and sales orders directly to `@ozeno/kernel`'s `Party` (`person` / `organization` + `parentPartyId` hierarchy), matching `@ozeno/accounting`'s `Invoice.partyId` 1:1.
2. **Dynamic Sales Pipeline & Opportunities (`PipelineStageDefinition`, `Opportunity`)** — customizable tenant/company stage definitions (`category: "open" | "won" | "lost"`) plus built-in defaults (`createDefaultPipelineStages`, `registerPipelineStage`). `advanceOpportunityStage` enforces category invariants (`won` terminal, `lostReason` required, no-op rejected), tracks `probabilitySource` (`"stage_default" | "manual" | "ai_predicted"`), and emits a pure `StageTransitionEvent` hook (`crm.opportunity.stage_changed`) for downstream automations. `computeWeightedPipeline` keys strictly off `stage.category`.
3. **Quotations & Sales Orders (`SalesOrder`)** — unified Quote-to-Order lifecycle (`draft → sent → confirmed → invoiced`, plus `cancelled` from `draft`/`sent`) with exact `decimal.js` (`ROUND_HALF_UP`) line totals, line discounts (`discountBps: 0..10_000`), and tax (`taxRateBps: 0..10_000`).
4. **Exact Order-to-Invoice Bridge (`convertOrderToDraftInvoice`)** — converts a `"confirmed"` `SalesOrder` into a `@ozeno/accounting` draft `customer_invoice` whose `computeInvoiceTotals` matches `computeSalesOrderTotals` down to the exact minor unit (zero rounding drift even with fractional discounts), and marks the order `"invoiced"` (preventing double-invoicing).
5. **AI `Co-Pilot` / `Shadow` Quote Staging (`stageSalesOrderProposal`)** — wraps `@ozeno/kernel`'s `runInSavepointSandbox` (**Zenith Indigo** pending proposal in `shadow`/`copilot`; **Ozeno Jade** committed in `autopilot`). **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stageSalesOrderProposal` was removed.
6. **Declarative `MCP` Zenblock (`CRM_SALES_ZENBLOCK`)** — exposes `crm_sales.{query,simulate,propose,audit}` with strict Zod validation.

### Out of Scope (`P1` Slice 1)
- Workflow automation engine, activity/todo schedulers, notification templates, & Email/WhatsApp dispatchers (owned by **`Ozeno Flow`** + **Kernel Omnichannel Timeline**, subscribing to `crm.opportunity.stage_changed`).
- Historical win-rate / Bayesian predictive scoring engine (Phase 3+ — pure TS/PostgreSQL stats or AI `Co-Pilot` proposal via `MCP`, zero Python runtime in Kernel).
- Drag-and-drop Kanban UI & per-team multi-pipeline permissions (`ZenUI` / `OEL`).
- Recurring subscriptions & MRR schedules (`P2` `Ozeno Subscriptions`).
- Multi-tier pricelists & promotional coupon engines (later slice).
- Marketing email blasts, Live Chat, VoIP, or standalone team chat (deliberately rejected per Business Canon).
- Imports from `enterprise/` (`OEL`).

---

## 2. Core Contracts & Non-Negotiable Invariants

### 2.1 Error Classes
- `OpportunityError` — invalid stage or opportunity fields, missing stage for `(tenantId, companyId)`, out-of-range `probabilityBps` (`0..10_000`), missing `lostReason`, invalid date, or illegal stage transition (e.g. mutating a `"won"` opportunity or no-op same-stage move)
- `SalesOrderError` — empty lines, invalid quantity/price/discount/tax/date, expired quote confirmation, or zero/negative grand total
- `InvalidSalesOrderStateError` — illegal order lifecycle transition (e.g. confirming a cancelled/invoiced order, cancelling a confirmed/invoiced order, staging a non-draft/sent order, or converting an unconfirmed/already-invoiced order)

### 2.2 Types
- `Party`, `PartyKind`, `PartyError` — imported from `@ozeno/kernel` (Layer 0 unified party + cycle-free hierarchy)
- `PipelineStageCategory`: `"open" | "won" | "lost"`
- `ProbabilitySource`: `"stage_default" | "manual" | "ai_predicted"`
- `PipelineStageDefinition`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly name: string; readonly sequence: number; readonly category: PipelineStageCategory; readonly defaultProbabilityBps: number }`
- `Opportunity`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly partyId: string; readonly ownerId: string; readonly title: string; readonly stageId: string; readonly expectedRevenue: Money; readonly probabilityBps: number; readonly probabilitySource: ProbabilitySource; readonly expectedCloseDate?: string; readonly lostReason?: string }`
- `AdvanceStageOptions`: `{ readonly probabilityBps?: number; readonly probabilitySource?: ProbabilitySource; readonly lostReason?: string; readonly occurredAt?: string }`
- `StageTransitionEvent`: `{ readonly eventType: "crm.opportunity.stage_changed"; readonly tenantId: string; readonly companyId: string; readonly opportunityId: string; readonly partyId: string; readonly fromStageId: string; readonly toStageId: string; readonly fromCategory: PipelineStageCategory; readonly toCategory: PipelineStageCategory; readonly occurredAt: string }`
- `WeightedPipelineSummary`: `{ readonly currency: CurrencyCode; readonly scale: number; readonly totalExpected: Money; readonly totalWeighted: Money; readonly openCount: number; readonly wonTotal: Money }`
- `SalesOrderStatus`: `"draft" | "sent" | "confirmed" | "invoiced" | "cancelled"`
- `SalesOrderLine`: `{ readonly description: string; readonly quantity: string; readonly unitPrice: Money; readonly discountBps: number; readonly taxRateBps: number; readonly revenueAccountId: string }`
- `SalesOrder`: `{ readonly id: string; readonly tenantId: string; readonly companyId: string; readonly partyId: string; readonly opportunityId?: string; readonly currency: CurrencyCode; readonly scale: number; readonly orderDate: string; readonly validUntil?: string; readonly lines: readonly SalesOrderLine[]; readonly status: SalesOrderStatus; readonly invoiceId?: string }`
- `SalesOrderTotals`: `{ readonly grossSubtotal: Money; readonly discountTotal: Money; readonly netSubtotal: Money; readonly taxTotal: Money; readonly grandTotal: Money; readonly lineNetSubtotals: readonly Money[]; readonly lineDiscounts: readonly Money[]; readonly lineTaxes: readonly Money[] }`
- `SalesOrderProposalState`: `{ readonly orderId: string; readonly status: SalesOrderStatus; readonly grandTotalMinor: string; readonly summary: string }`

### 2.3 Functions & Invariants
- **Kernel `Party` Composition — I-CRM-01:** CRM references `@ozeno/kernel` `Party` (`registerParty`, `resolvePartyHierarchy`) by `partyId` so contacts/organizations/hierarchies are shared seamlessly with `@ozeno/accounting` (`Invoice.partyId`) and future Zenblocks.
- **`createDefaultPipelineStages(tenantId, companyId)` / `registerPipelineStage(stages, stage)` — I-CRM-02:** provides 6 default stages (`lead`, `qualified`, `proposal`, `negotiation`, `won`, `lost`) and allows registering custom tenant/company stages sorted by `(sequence, id)`. Enforces `won => defaultProbabilityBps === 10_000`, `lost => defaultProbabilityBps === 0`, unique `id` per `(tenantId, companyId)`.
- **`advanceOpportunityStage(opportunity, targetStageId, stages, options?)` — I-CRM-02:** resolves `currentStage` and `targetStage` strictly within exact `(tenantId, companyId)`; rejects mutating `"won"` opportunities and no-op same-stage moves (`OpportunityError`). Applies category rules (`"won"` → `10_000` / `"stage_default"`, `"lost"` → mandatory `lostReason` + `0` / `"stage_default"`, `"open"` → optional `probabilityBps` + `probabilitySource` or stage default, clearing `lostReason`). Returns frozen `{ opportunity, event }` with `event.eventType === "crm.opportunity.stage_changed"`.
- **`computeWeightedPipeline(opportunities, stages)` — I-CRM-02:** rejects empty input (`OpportunityError`), enforces uniform `(currency, scale)` (`CurrencyMismatchError`), resolves each opportunity's stage within exact `(tenantId, companyId)`, computes `weighted = roundHalfUp(expectedRevenue * probabilityBps / 10_000)` using high-precision `decimal.js`, aggregates `"open"` pipeline and `"won"` `wonTotal`, excluding `"lost"`.
- **`computeSalesOrderTotals(lines, currency, scale)` — I-CRM-03:** rejects empty lines, non-positive quantities, negative `unitPrice`, currency/scale mismatch (`CurrencyMismatchError`), and out-of-range `discountBps`/`taxRateBps` (`0..10_000`). Enforces `grossSubtotal - discountTotal === netSubtotal` and `netSubtotal + taxTotal === grandTotal` with zero floating-point math.
- **`sendSalesOrder(order)` / `confirmSalesOrder(order, confirmedDate)` / `cancelSalesOrder(order)` — I-CRM-03:** enforces strict state transitions (`draft → sent`, `draft|sent → confirmed`, `draft|sent → cancelled`); rejects confirming an expired quote (`confirmedDate > validUntil`), pre-order confirmation (`confirmedDate < orderDate`), or zero-total order; rejects cancelling `"confirmed"`, `"invoiced"`, or already-`"cancelled"` orders (`InvalidSalesOrderStateError`).
- **`convertOrderToDraftInvoice(order, invoiceId, issueDate)` — I-CRM-04:** requires `order.status === "confirmed"` (`InvalidSalesOrderStateError`), valid ISO calendar `issueDate`, and non-empty `invoiceId`. Emits a `@ozeno/accounting` draft `Invoice` (`direction: "customer_invoice"`, `partyId: order.partyId`) whose `computeInvoiceTotals(invoice.lines)` matches `computeSalesOrderTotals(order.lines)` (`subtotal === netSubtotal`, `taxTotal === taxTotal`, `grandTotal === grandTotal`) down to the exact minor unit, and returns `{ order: invoicedOrder, draftInvoice }`.
- **`stageSalesOrderProposal(order, mode, actorId, summary)` — I-CRM-05:** wraps `@ozeno/kernel`'s `runInSavepointSandbox`: `"shadow"`/`"copilot"` roll back (`rolledBack: true`, `pending` / `zenith_indigo`), `"autopilot"` commits (`rolledBack: false`, `committed` / `ozeno_jade`). **Replaced (2027-01-02, [hardening](./hardening.spec.md) section 8):** `stageSalesOrderProposal` was removed.
- **Declarative `Zenblock` — I-CRM-06:** exports `CRM_SALES_ZENBLOCK` (`crm_sales.{query,simulate,propose,audit}`).

---

## 3. Acceptance Criteria

1. `pnpm run typecheck` passes with `strict: true`, zero `any` across `@ozeno/kernel`, `@ozeno/accounting`, and `@ozeno/crm`.
2. All `Vitest` + `fast-check` invariant tests (`I-PTY-*`, `I-CRM-01` through `I-CRM-06`) pass with `>= 1,000` randomized iterations per property, alongside zero regressions in `@ozeno/kernel` (`20/20` + `7/7` PG) and `@ozeno/accounting` (`26/26`).
3. Dual-license boundary guard confirms zero imports from `enterprise/` into `packages/kernel/` or `modules/crm/`.
