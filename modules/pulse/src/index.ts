/**
 * @ozeno/pulse — Deterministic BI, pivots & daily anomaly brief (AGPLv3)
 *
 * Contract source of truth: specs/pulse.spec.md
 * Invariants: pure read-only functions, fail-closed tenant scope, BigInt money grouped by
 * (currency, scale), no wall-clock reads, strict TS (zero `any`).
 */

export * from "./brief.js";
export * from "./kpis.js";
export * from "./pivot.js";
export { assertSourceScope, PulseError, type PulseProposalRef, type PulseSource } from "./source.js";
