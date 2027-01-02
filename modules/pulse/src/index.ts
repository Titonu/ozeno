/**
 * @ozeno/pulse — The daily brief and report queries (AGPLv3)
 *
 * Contract source of truth: specs/pulse.spec.md, amended by specs/pulse-slice2.spec.md
 * Invariants: pure read-only functions, fail-closed tenant scope, BigInt money grouped by
 * (currency, scale), no wall-clock reads, strict TS (zero `any`).
 */

export * from "./brief.js";
export * from "./pivot.js";
export { assertSourceScope, PulseError, type PulseSource } from "./source.js";
export * from "./totals.js";
