/**
 * @ozeno/kernel — P0 Deterministic Root Kernel (AGPLv3)
 *
 * Contract source of truth: specs/kernel.spec.md
 * Invariants: Zero floating-point financial math, strict TS (zero `any`),
 * fail-closed ACL/RLS, SAVEPOINT dry-run staging, tamper-evident audit chain.
 */

import { createHash, randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import type { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Internal Helpers                                                           */
/* -------------------------------------------------------------------------- */

const ISO_4217_REGEX = /^[A-Z]{3}$/;
const DECIMAL_STRING_REGEX = /^-?\d+(?:\.\d{1,6})?$/;

function canonicalJson(value: unknown): string {
  if (typeof value === "bigint") {
    return `{"$bigint":${JSON.stringify(value.toString())}}`;
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? "null" : canonicalJson(item)))
      .join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, val]) => `${JSON.stringify(key)}:${canonicalJson(val)}`)
    .join(",")}}`;
}

function sha256(input: string): string {
  return `sha256:${createHash("sha256").update(input).digest("hex")}`;
}

function assertSameCurrencyAndScale(a: Money, b: Money): void {
  if (a.currency !== b.currency || a.scale !== b.scale) {
    throw new CurrencyMismatchError(
      `Expected ${a.currency} (scale ${a.scale}), got ${b.currency} (scale ${b.scale})`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* 2.1 Financial Primitives (Money & Decimal)                                 */
/* -------------------------------------------------------------------------- */

export type CurrencyCode = string & { readonly __brand: "CurrencyCode" };

export type DecimalString = string & { readonly __brand: "DecimalString" };

export interface Money {
  readonly minorUnits: bigint;
  readonly currency: CurrencyCode;
  readonly scale: number;
}

export class InvalidMoneyError extends Error {
  constructor(message = "Invalid money or decimal value") {
    super(message);
    this.name = "InvalidMoneyError";
  }
}

export class CurrencyMismatchError extends Error {
  constructor(message = "Currency or scale mismatch") {
    super(message);
    this.name = "CurrencyMismatchError";
  }
}

function assertValidCurrency(currency: string): CurrencyCode {
  if (!ISO_4217_REGEX.test(currency)) {
    throw new InvalidMoneyError(`Invalid ISO-4217 currency code: "${currency}"`);
  }
  return currency as CurrencyCode;
}

function assertValidScale(scale: number): number {
  if (!Number.isInteger(scale) || scale < 0 || scale > 6) {
    throw new InvalidMoneyError(`Scale must be an integer between 0 and 6, got ${scale}`);
  }
  return scale;
}

const RATE_STRING_REGEX = /^\d+(?:\.\d{1,12})?$/;

/**
 * Positive exchange rate for NUMERIC(30,12): at most 18 integer digits and 12 decimals.
 * Returns the canonical form with trailing fractional zeros removed, so stored and loaded rates compare equal.
 */
/** Removes trailing fractional zeros and a bare point, in linear time (no backtracking regex). */
export function trimDecimalZeros(text: string): string {
  if (!text.includes(".")) {
    return text;
  }
  let end = text.length;
  while (text[end - 1] === "0") end -= 1;
  return text.slice(0, text[end - 1] === "." ? end - 1 : end);
}

export function toRateString(input: string): DecimalString {
  if (typeof input !== "string" || !RATE_STRING_REGEX.test(input)) {
    throw new InvalidMoneyError(
      `Invalid exchange rate "${input}" (positive, max 12 fractional digits, no scientific notation)`,
    );
  }
  const [whole = "0", fraction = ""] = input.split(".");
  if (!/[1-9]/.test(whole + fraction)) {
    throw new InvalidMoneyError(`Exchange rate must be strictly positive, got "${input}"`);
  }
  if (whole.replace(/^0+/, "").length > 18) {
    throw new InvalidMoneyError(`Exchange rate "${input}" exceeds NUMERIC(30, 12) (max 18 integer digits)`);
  }
  const canonicalWhole = whole.replace(/^0+(?=\d)/, "");
  const canonicalFraction = trimDecimalZeros(`.${fraction}`).slice(1);
  return (canonicalFraction === "" ? canonicalWhole : `${canonicalWhole}.${canonicalFraction}`) as DecimalString;
}

export function toDecimalString(input: string): DecimalString {
  if (typeof input !== "string" || !DECIMAL_STRING_REGEX.test(input)) {
    throw new InvalidMoneyError(
      `Invalid decimal string "${input}" (max 6 fractional digits, no scientific notation)`,
    );
  }
  const parsed = new Decimal(input);
  if (!parsed.isFinite()) {
    throw new InvalidMoneyError(`Non-finite decimal string "${input}"`);
  }
  const unsigned = input.startsWith("-") ? input.slice(1) : input;
  const intDigits = (unsigned.split(".")[0] ?? "").replace(/^0+/, "");
  if (intDigits.length > 14) {
    throw new InvalidMoneyError(
      `Decimal string "${input}" exceeds PostgreSQL NUMERIC(20, 6) limit (max 14 integer digits)`,
    );
  }
  return input as DecimalString;
}

export function createMoney(
  minorUnits: bigint,
  currency: string,
  scale = 2,
): Money {
  if (typeof minorUnits !== "bigint") {
    throw new InvalidMoneyError("minorUnits must be a bigint");
  }
  const validCurrency = assertValidCurrency(currency);
  const validScale = assertValidScale(scale);
  return Object.freeze({
    minorUnits,
    currency: validCurrency,
    scale: validScale,
  });
}

export function addMoney(a: Money, b: Money): Money {
  assertSameCurrencyAndScale(a, b);
  return createMoney(a.minorUnits + b.minorUnits, a.currency, a.scale);
}

export function subtractMoney(a: Money, b: Money): Money {
  assertSameCurrencyAndScale(a, b);
  return createMoney(a.minorUnits - b.minorUnits, a.currency, a.scale);
}

export function allocateMoney(
  total: Money,
  weights: readonly bigint[],
): readonly Money[] {
  if (weights.length === 0) {
    throw new InvalidMoneyError("Allocation weights must be non-empty");
  }
  let weightSum = 0n;
  for (const w of weights) {
    if (w <= 0n) {
      throw new InvalidMoneyError("Allocation weights must be strictly positive");
    }
    weightSum += w;
  }

  const shares: bigint[] = [];
  let allocated = 0n;
  for (const w of weights) {
    const share = (total.minorUnits * w) / weightSum;
    shares.push(share);
    allocated += share;
  }

  let remainder = total.minorUnits - allocated;
  const step = remainder >= 0n ? 1n : -1n;
  let idx = 0;
  while (remainder !== 0n) {
    shares[idx] = (shares[idx] ?? 0n) + step;
    remainder -= step;
    idx = (idx + 1) % shares.length;
  }

  return shares.map((minorUnits) => createMoney(minorUnits, total.currency, total.scale));
}

export function formatMoney(money: Money): string {
  const isNegative = money.minorUnits < 0n;
  const abs = isNegative ? -money.minorUnits : money.minorUnits;
  const raw = abs.toString();

  if (money.scale === 0) {
    return isNegative ? `-${raw}` : raw;
  }

  const padded = raw.padStart(money.scale + 1, "0");
  const intPart = padded.slice(0, padded.length - money.scale);
  const fracPart = padded.slice(padded.length - money.scale);
  const formatted = `${intPart}.${fracPart}`;
  return isNegative ? `-${formatted}` : formatted;
}

export function parseMoney(
  serialized: string,
  currency: string,
  scale = 2,
): Money {
  const validCurrency = assertValidCurrency(currency);
  const validScale = assertValidScale(scale);
  const pattern =
    validScale === 0 ? /^-?\d+$/ : new RegExp(`^-?\\d+(?:\\.\\d{1,${validScale}})?$`);

  if (!pattern.test(serialized)) {
    throw new InvalidMoneyError(
      `Invalid money string "${serialized}" for scale ${validScale}`,
    );
  }

  const isNegative = serialized.startsWith("-");
  const unsigned = isNegative ? serialized.slice(1) : serialized;
  const [intPart = "0", fracPart = ""] = unsigned.split(".");
  const normalizedFrac = fracPart.padEnd(validScale, "0");
  const magnitude = BigInt(`${intPart}${normalizedFrac}`);
  const minorUnits = isNegative ? -magnitude : magnitude;

  return createMoney(minorUnits, validCurrency, validScale);
}

/* -------------------------------------------------------------------------- */
/* 2.2 Double-Entry Ledger Engine                                             */
/* -------------------------------------------------------------------------- */

export interface LedgerLine {
  readonly accountId: string;
  readonly debit: Money;
  readonly credit: Money;
  readonly memo?: string;
}

export interface JournalEntry {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly currency: CurrencyCode;
  readonly lines: readonly LedgerLine[];
  /** Business/ledger date (`YYYY-MM-DD` calendar date) the entry is posted into. */
  readonly entryDate: string;
  readonly postedAt: string;
  readonly status: "posted" | "reversed";
  readonly reversalOfId?: string;
}

export class UnbalancedEntryError extends Error {
  constructor(message = "Journal entry debits must equal credits") {
    super(message);
    this.name = "UnbalancedEntryError";
  }
}

export class InvalidLedgerLineError extends Error {
  constructor(message = "Invalid ledger line") {
    super(message);
    this.name = "InvalidLedgerLineError";
  }
}

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/**
 * Strict linear ISO-8601 calendar date check (`YYYY-MM-DD`).
 * Rejects impossible dates (e.g. `2026-02-30`, `2026-04-31`) while accepting
 * valid leap days (e.g. `2024-02-29`).
 */
export function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_REGEX.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const maxDay = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1]!;
  return day <= maxDay;
}

export function validateAndPostEntry(
  input: Omit<JournalEntry, "status" | "postedAt">,
): JournalEntry {
  if (
    input.id.trim().length === 0 ||
    input.tenantId.trim().length === 0 ||
    input.companyId.trim().length === 0
  ) {
    throw new InvalidLedgerLineError(
      "Journal entry id, tenantId, and companyId must be non-empty",
    );
  }
  assertValidCurrency(input.currency);

  if (!isValidIsoCalendarDate(input.entryDate)) {
    throw new InvalidLedgerLineError(
      `Journal entryDate must be a valid ISO calendar date (YYYY-MM-DD), got "${input.entryDate}"`,
    );
  }

  if (input.lines.length < 2) {
    throw new InvalidLedgerLineError("Journal entry must contain at least 2 lines");
  }

  const expectedScale = input.lines[0]!.debit.scale;
  let debitTotal = 0n;
  let creditTotal = 0n;

  for (const line of input.lines) {
    if (line.accountId.trim().length === 0) {
      throw new InvalidLedgerLineError("Ledger line accountId must be non-empty");
    }
    if (line.debit.currency !== input.currency || line.credit.currency !== input.currency) {
      throw new CurrencyMismatchError(
        `Line currency must match entry currency ${input.currency}`,
      );
    }
    if (line.debit.scale !== expectedScale || line.credit.scale !== expectedScale) {
      throw new CurrencyMismatchError(
        `All ledger lines must share scale ${expectedScale}`,
      );
    }
    if (line.debit.minorUnits < 0n || line.credit.minorUnits < 0n) {
      throw new InvalidLedgerLineError("Ledger line debit and credit must be non-negative");
    }
    const hasDebit = line.debit.minorUnits > 0n;
    const hasCredit = line.credit.minorUnits > 0n;
    if (hasDebit === hasCredit) {
      throw new InvalidLedgerLineError(
        "Each ledger line must have strictly one of debit > 0 or credit > 0",
      );
    }

    debitTotal += line.debit.minorUnits;
    creditTotal += line.credit.minorUnits;
  }

  if (debitTotal !== creditTotal) {
    throw new UnbalancedEntryError(
      `Debits (${debitTotal}) do not equal credits (${creditTotal})`,
    );
  }

  return Object.freeze({
    ...input,
    lines: Object.freeze(input.lines.map((line) => Object.freeze({ ...line }))),
    postedAt: new Date().toISOString(),
    status: "posted" as const,
  });
}

export function reverseJournalEntry(
  entry: JournalEntry,
  reversalId: string,
  reversalDate: string,
): JournalEntry {
  if (entry.status === "reversed") {
    throw new InvalidLedgerLineError("Cannot reverse an already-reversed journal entry");
  }
  if (reversalId.trim().length === 0) {
    throw new InvalidLedgerLineError("Reversal journal entry id must be non-empty");
  }
  if (!isValidIsoCalendarDate(reversalDate)) {
    throw new InvalidLedgerLineError(
      `Reversal date must be a valid ISO calendar date (YYYY-MM-DD), got "${reversalDate}"`,
    );
  }

  const reversedLines = entry.lines.map((line) =>
    Object.freeze({
      ...line,
      debit: line.credit,
      credit: line.debit,
    }),
  );

  return validateAndPostEntry({
    id: reversalId,
    tenantId: entry.tenantId,
    companyId: entry.companyId,
    currency: entry.currency,
    lines: reversedLines,
    entryDate: reversalDate,
    reversalOfId: entry.id,
  });
}

/* -------------------------------------------------------------------------- */
/* 2.3 Layer 0 ACL / RLS & agent_principal                                    */
/* -------------------------------------------------------------------------- */

export type PermissionAction =
  | "read"
  | "create"
  | "update"
  | "delete"
  | "approve"
  | "simulate"
  | "propose"
  | "audit";

export interface SecurityContext {
  readonly tenantId: string;
  readonly companyId: string;
  /** `system` is the seed and the admin tool: no person signed in. */
  readonly actorType: "human" | "agent" | "system";
  readonly actorId: string;
  /** The agent behind the action, when there is one. */
  readonly agentId?: string;
  readonly grantedPermissions: ReadonlyMap<string, ReadonlySet<PermissionAction>>;
}

export interface AgentManifest {
  readonly agentId: string;
  readonly allowedPermissions: ReadonlyMap<string, ReadonlySet<PermissionAction>>;
}

export class TenantIsolationError extends Error {
  constructor(message = "Cross-tenant or cross-company access denied") {
    super(message);
    this.name = "TenantIsolationError";
  }
}

export class PermissionDeniedError extends Error {
  constructor(message = "Permission denied") {
    super(message);
    this.name = "PermissionDeniedError";
  }
}

export function deriveAgentContext(
  human: SecurityContext,
  manifest: AgentManifest,
): SecurityContext {
  const intersected = new Map<string, ReadonlySet<PermissionAction>>();

  for (const [resource, agentActions] of manifest.allowedPermissions.entries()) {
    const humanActions = human.grantedPermissions.get(resource);
    if (!humanActions) {
      continue;
    }
    const allowed = new Set<PermissionAction>();
    for (const action of agentActions) {
      if (humanActions.has(action)) {
        allowed.add(action);
      }
    }
    if (allowed.size > 0) {
      intersected.set(resource, allowed);
    }
  }

  return Object.freeze({
    tenantId: human.tenantId,
    companyId: human.companyId,
    actorType: "agent" as const,
    actorId: manifest.agentId,
    grantedPermissions: intersected,
  });
}

export function hasPermission(
  ctx: SecurityContext,
  resource: string,
  action: PermissionAction,
): boolean {
  const actions = ctx.grantedPermissions.get(resource);
  return actions ? actions.has(action) : false;
}

export function assertTenantScope(
  ctx: SecurityContext,
  record: { readonly tenantId: string; readonly companyId: string },
): void {
  if (
    ctx.tenantId.trim().length === 0 ||
    ctx.companyId.trim().length === 0 ||
    record.tenantId.trim().length === 0 ||
    record.companyId.trim().length === 0
  ) {
    throw new TenantIsolationError(
      "Tenant and company identifiers must be non-empty",
    );
  }
  if (record.tenantId !== ctx.tenantId || record.companyId !== ctx.companyId) {
    throw new TenantIsolationError(
      `Access denied for actor ${ctx.actorId} (${ctx.tenantId}/${ctx.companyId}) to record (${record.tenantId}/${record.companyId})`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* 2.4 Postgres SAVEPOINT Diff & AgentProposal Sandbox                        */
/* -------------------------------------------------------------------------- */

export type ExecutionMode = "shadow" | "copilot" | "autopilot";

export interface AgentProposal<T = Record<string, unknown>> {
  readonly id: string;
  readonly mode: ExecutionMode;
  readonly status: "pending" | "committed" | "rejected";
  readonly epistemicState: "zenith_indigo" | "ozeno_jade";
  readonly before: T;
  readonly after: T;
  readonly expectedVersionHash: string;
  readonly actorId: string;
}

export class OptimisticLockError extends Error {
  constructor(message = "Record version hash mismatch") {
    super(message);
    this.name = "OptimisticLockError";
  }
}

export class ProposalStateError extends Error {
  constructor(message = "Proposal cannot transition from its current state") {
    super(message);
    this.name = "ProposalStateError";
  }
}

export interface SandboxResult<T> {
  readonly state: T;
  readonly proposal: AgentProposal<T>;
  readonly rolledBack: boolean;
}

export function computeVersionHash(state: Record<string, unknown>): string {
  return sha256(canonicalJson(state));
}

export function runInSavepointSandbox<T extends Record<string, unknown>>(
  currentState: T,
  mode: ExecutionMode,
  actorId: string,
  mutate: (draft: T) => T,
): SandboxResult<T> {
  const before = structuredClone(currentState);
  const expectedVersionHash = computeVersionHash(before);
  const draft = structuredClone(currentState);

  // If mutate throws, original currentState remains completely untouched (SAVEPOINT rollback).
  const after = structuredClone(mutate(draft));

  const isAutopilot = mode === "autopilot";
  const proposal: AgentProposal<T> = Object.freeze({
    id: randomUUID(),
    mode,
    status: isAutopilot ? "committed" : "pending",
    epistemicState: isAutopilot ? "ozeno_jade" : "zenith_indigo",
    before,
    after,
    expectedVersionHash,
    actorId,
  });

  return Object.freeze({
    state: isAutopilot ? after : before,
    proposal,
    rolledBack: !isAutopilot,
  });
}

export function approveProposal<T extends Record<string, unknown>>(
  currentState: T,
  proposal: AgentProposal<T>,
): { readonly state: T; readonly proposal: AgentProposal<T> } {
  if (proposal.status !== "pending") {
    throw new ProposalStateError(
      `Cannot approve proposal in status "${proposal.status}"`,
    );
  }

  const currentHash = computeVersionHash(currentState);
  if (currentHash !== proposal.expectedVersionHash) {
    throw new OptimisticLockError(
      `Expected version hash ${proposal.expectedVersionHash}, got ${currentHash}`,
    );
  }

  return Object.freeze({
    state: structuredClone(proposal.after),
    proposal: Object.freeze({
      ...proposal,
      status: "committed" as const,
      epistemicState: "ozeno_jade" as const,
    }),
  });
}

/* -------------------------------------------------------------------------- */
/* 2.5 Declarative Zenblock Registry & MCP Tool Compiler                      */
/* -------------------------------------------------------------------------- */

export interface ZenblockDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  readonly name: string;
  readonly version: string;
  readonly schema: z.ZodObject<S>;
  readonly permissions: readonly PermissionAction[];
}

export interface CompiledMcpTool {
  readonly name: string;
  readonly resource: string;
  readonly requiredAction: PermissionAction;
  readonly inputSchema: z.ZodType<unknown>;
}

const MCP_ACTION_MAP: ReadonlyArray<{
  readonly suffix: string;
  readonly action: PermissionAction;
}> = [
  { suffix: "query", action: "read" },
  { suffix: "simulate", action: "simulate" },
  { suffix: "propose", action: "propose" },
  { suffix: "audit", action: "audit" },
];

export function compileZenblockMcpTools(
  block: ZenblockDefinition,
): readonly CompiledMcpTool[] {
  const allowed = new Set(block.permissions);
  const tools: CompiledMcpTool[] = [];

  for (const mapping of MCP_ACTION_MAP) {
    if (allowed.has(mapping.action)) {
      tools.push(
        Object.freeze({
          name: `${block.name}.${mapping.suffix}`,
          resource: block.name,
          requiredAction: mapping.action,
          inputSchema: block.schema,
        }),
      );
    }
  }

  return Object.freeze(tools);
}

export function invokeMcpTool<TOutput>(
  ctx: SecurityContext,
  tool: CompiledMcpTool,
  input: unknown,
  execute: (parsed: unknown) => TOutput,
): TOutput {
  if (!hasPermission(ctx, tool.resource, tool.requiredAction)) {
    throw new PermissionDeniedError(
      `Actor ${ctx.actorId} lacks "${tool.requiredAction}" permission on "${tool.resource}"`,
    );
  }
  const parsed = tool.inputSchema.parse(input);
  return execute(parsed);
}

/* -------------------------------------------------------------------------- */
/* 2.6 Omnichannel Record Timeline & Audit Hash Chain                         */
/* -------------------------------------------------------------------------- */

export type MessageVisibility = "public_reply" | "internal_note";

export interface RecordMessage {
  readonly id: string;
  readonly recordId: string;
  readonly visibility: MessageVisibility;
  readonly body: string;
  readonly createdAt: string;
}

export interface AuditEvent {
  readonly seq: number;
  readonly entity: string;
  readonly recordId: string;
  readonly actorId: string;
  readonly action: string;
  readonly payloadHash: string;
  readonly prevHash: string;
  readonly hash: string;
  readonly createdAt: string;
  /** Absent or 1: an event from before payloads were stored. New events are always 2. */
  readonly format?: 1 | 2;
  /** The company the event belongs to. Format 2 only, like the fields below. */
  readonly tenantId?: string;
  readonly companyId?: string;
  readonly actorType?: AuditActorType;
  readonly agentId?: string;
  /** Canonical JSON text; `payloadHash` is its hash. */
  readonly payload?: string;
}

export type AuditActorType = "person" | "agent" | "system";

export interface AuditEventInput {
  readonly tenantId: string;
  readonly companyId: string;
  readonly entity: string;
  readonly recordId: string;
  readonly actorType: AuditActorType;
  readonly actorId: string;
  readonly agentId?: string;
  readonly action: string;
  readonly payload: unknown;
  readonly createdAt: string;
}

const GENESIS_HASH = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

function computeAuditEventHash(
  event: Omit<AuditEvent, "hash">,
): string {
  return sha256(
    canonicalJson({
      // Format 1 is hashed without these, so its hashes stay as they were.
      ...(event.format === 2
        ? {
            format: 2,
            tenantId: event.tenantId,
            companyId: event.companyId,
            actorType: event.actorType,
            agentId: event.agentId ?? null,
          }
        : {}),
      seq: event.seq,
      entity: event.entity,
      recordId: event.recordId,
      actorId: event.actorId,
      action: event.action,
      payloadHash: event.payloadHash,
      prevHash: event.prevHash,
      createdAt: event.createdAt,
    }),
  );
}

export function filterMessagesForAudience(
  messages: readonly RecordMessage[],
  audience: "internal" | "external_portal",
): readonly RecordMessage[] {
  if (audience === "internal") {
    return Object.freeze([...messages]);
  }
  return Object.freeze(messages.filter((m) => m.visibility === "public_reply"));
}

export function appendAuditEvent(
  chain: readonly AuditEvent[],
  input: AuditEventInput,
): readonly AuditEvent[] {
  const prev = chain[chain.length - 1];
  const seq = prev ? prev.seq + 1 : 1;
  const prevHash = prev ? prev.hash : GENESIS_HASH;
  const payload = canonicalJson(input.payload ?? null);
  const unsigned = { ...input, payload, payloadHash: sha256(payload), format: 2 as const, seq, prevHash };
  const hash = computeAuditEventHash(unsigned);
  return Object.freeze([...chain, Object.freeze({ ...unsigned, hash })]);
}

/** Format 1 has none of the later fields; format 2 has a payload that matches its hash. */
function hasConsistentFormat(event: AuditEvent): boolean {
  if (event.format === 2) {
    return (
      event.tenantId !== undefined &&
      event.companyId !== undefined &&
      event.actorType !== undefined &&
      event.payload !== undefined &&
      sha256(event.payload) === event.payloadHash
    );
  }
  return (
    (event.format === undefined || event.format === 1) &&
    event.tenantId === undefined &&
    event.companyId === undefined &&
    event.actorType === undefined &&
    event.agentId === undefined &&
    event.payload === undefined
  );
}

export function verifyAuditChain(chain: readonly AuditEvent[]): boolean {
  let expectedPrevHash = GENESIS_HASH;
  for (let i = 0; i < chain.length; i++) {
    const event = chain[i];
    if (!event) {
      return false;
    }
    if (event.seq !== i + 1 || event.prevHash !== expectedPrevHash) {
      return false;
    }
    if (!hasConsistentFormat(event)) {
      return false;
    }
    const { hash, ...unsigned } = event;
    if (computeAuditEventHash(unsigned) !== hash) {
      return false;
    }
    expectedPrevHash = hash;
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* 2.7 Unified Party & Hierarchy Primitive                                    */
/* -------------------------------------------------------------------------- */

export type PartyKind = "person" | "organization";

export interface Party {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly kind: PartyKind;
  readonly name: string;
  readonly email?: string;
  readonly phone?: string;
  readonly parentPartyId?: string;
  readonly isActive: boolean;
}

export class PartyError extends Error {
  constructor(message = "Invalid party or hierarchy relation") {
    super(message);
    this.name = "PartyError";
  }
}

const MAX_EMAIL_LENGTH = 254;
const MAX_PARTY_HIERARCHY_DEPTH = 64;

function isValidEmail(value: string): boolean {
  if (value.length === 0 || value.length > MAX_EMAIL_LENGTH) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) {
      return false;
    }
  }
  const atIndex = value.indexOf("@");
  if (atIndex <= 0 || atIndex !== value.lastIndexOf("@")) {
    return false;
  }
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  if (local.length > 64 || domain.length < 3) {
    return false;
  }
  const dotIndex = domain.indexOf(".");
  return dotIndex > 0 && !domain.endsWith(".") && !domain.includes("..");
}

export function registerParty(
  parties: readonly Party[],
  party: Party,
): readonly Party[] {
  if (
    party.id.trim().length === 0 ||
    party.tenantId.trim().length === 0 ||
    party.companyId.trim().length === 0 ||
    party.name.trim().length === 0
  ) {
    throw new PartyError(
      "Party id, tenantId, companyId, and name must be non-empty",
    );
  }

  const scoped = parties.filter(
    (p) => p.tenantId === party.tenantId && p.companyId === party.companyId,
  );

  if (scoped.some((p) => p.id === party.id)) {
    throw new PartyError(
      `Party id "${party.id}" already exists for ${party.tenantId}/${party.companyId}`,
    );
  }

  let normalizedEmail: string | undefined;
  if (party.email !== undefined) {
    const trimmedEmail = party.email.trim();
    if (!isValidEmail(trimmedEmail)) {
      throw new PartyError(`Invalid party email "${party.email}"`);
    }
    const lowerEmail = trimmedEmail.toLowerCase();
    if (
      scoped.some(
        (p) => p.email !== undefined && p.email.trim().toLowerCase() === lowerEmail,
      )
    ) {
      throw new PartyError(
        `Party email "${trimmedEmail}" already exists for ${party.tenantId}/${party.companyId}`,
      );
    }
    normalizedEmail = trimmedEmail;
  }

  let normalizedPhone: string | undefined;
  if (party.phone !== undefined) {
    const trimmedPhone = party.phone.trim();
    if (trimmedPhone.length === 0) {
      throw new PartyError("Party phone must be non-empty when provided");
    }
    normalizedPhone = trimmedPhone;
  }

  if (party.parentPartyId !== undefined) {
    if (party.parentPartyId.trim().length === 0) {
      throw new PartyError("parentPartyId must be non-empty when provided");
    }
    if (party.parentPartyId === party.id) {
      throw new PartyError(`Party "${party.id}" cannot be its own parent`);
    }
    const parent = scoped.find((p) => p.id === party.parentPartyId);
    if (!parent) {
      throw new PartyError(
        `Parent party "${party.parentPartyId}" not found in ${party.tenantId}/${party.companyId}`,
      );
    }
    // Walk ancestors to guarantee cycle-free hierarchy and depth limit including this child
    const parentChain = resolvePartyHierarchy(scoped, party.tenantId, party.companyId, parent.id);
    if (parentChain.length >= MAX_PARTY_HIERARCHY_DEPTH) {
      throw new PartyError(
        `Party hierarchy exceeds maximum depth of ${MAX_PARTY_HIERARCHY_DEPTH}`,
      );
    }
  }

  const normalized: Party = {
    id: party.id,
    tenantId: party.tenantId,
    companyId: party.companyId,
    kind: party.kind,
    name: party.name.trim(),
    isActive: party.isActive,
    ...(normalizedEmail !== undefined ? { email: normalizedEmail } : {}),
    ...(normalizedPhone !== undefined ? { phone: normalizedPhone } : {}),
    ...(party.parentPartyId !== undefined ? { parentPartyId: party.parentPartyId } : {}),
  };

  return Object.freeze([...parties, Object.freeze(normalized)]);
}

export function resolvePartyHierarchy(
  parties: readonly Party[],
  tenantId: string,
  companyId: string,
  partyId: string,
): readonly Party[] {
  if (
    tenantId.trim().length === 0 ||
    companyId.trim().length === 0 ||
    partyId.trim().length === 0
  ) {
    throw new PartyError("tenantId, companyId, and partyId must be non-empty");
  }

  const byId = new Map<string, Party>();
  for (const p of parties) {
    if (p.tenantId === tenantId && p.companyId === companyId) {
      byId.set(p.id, p);
    }
  }

  const chain: Party[] = [];
  const visited = new Set<string>();
  let currentId: string | undefined = partyId;

  while (currentId !== undefined) {
    if (visited.has(currentId)) {
      throw new PartyError(`Cycle detected in party hierarchy at "${currentId}"`);
    }
    if (chain.length >= MAX_PARTY_HIERARCHY_DEPTH) {
      throw new PartyError(
        `Party hierarchy exceeds maximum depth of ${MAX_PARTY_HIERARCHY_DEPTH}`,
      );
    }
    const node = byId.get(currentId);
    if (!node) {
      throw new PartyError(
        `Party "${currentId}" not found in ${tenantId}/${companyId}`,
      );
    }
    visited.add(currentId);
    chain.push(node);
    currentId = node.parentPartyId;
  }

  return Object.freeze(chain);
}
