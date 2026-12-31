/**
 * @ozeno/server/store — WorkspaceStore Port, Lossless BigInt Codec & PostgreSQL 17 RLS Adapter (AGPLv3)
 *
 * Contract source of truth: specs/persistence.spec.md
 * Invariants:
 * - Every PostgreSQL query runs under non-superuser `ozeno_app` (`FORCE ROW LEVEL SECURITY`)
 *   via `@ozeno/kernel/pg` `withTenantTransaction`.
 * - Every posted `JournalEntry` is mirrored into `kernel_journal_entries` + `kernel_journal_lines`
 *   (`NUMERIC(20, 6)`) with in-database `SUM(debit) = SUM(credit)` verification before `COMMIT`.
 * - Every AI proposal executes a real PostgreSQL `BEGIN + SAVEPOINT dry_run` / `ROLLBACK TO SAVEPOINT`
 *   against `kernel_records` + `kernel_agent_proposals` with optimistic version hash locking.
 * - Lossless `BigInt` JSON codec preserves every signed `BigInt` without IEEE 754 float conversion.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  appendAuditEvent,
  approveProposal as approveMemoryProposal,
  assertTenantScope,
  computeVersionHash,
  CurrencyMismatchError,
  formatMoney,
  initKernelPgSchema,
  InvalidLedgerLineError,
  isValidIsoCalendarDate,
  OptimisticLockError,
  ProposalStateError,
  runInSavepointSandbox,
  TenantIsolationError,
  UnbalancedEntryError,
  verifyAuditChain,
  withTenantTransaction,
  type AgentProposal,
  type AuditEvent,
  type ExecutionMode,
  type JournalEntry,
  type PgRecordState,
  type SecurityContext,
} from "@ozeno/kernel";
import type { StoredProposal, WorkspaceState } from "./index.js";

/* -------------------------------------------------------------------------- */
/* Lossless BigInt JSON Codec                                                 */
/* -------------------------------------------------------------------------- */

const BIGINT_ENVELOPE_KEY = "__oz_bigint__";
const SIGNED_INT_REGEX = /^-?\d+$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CODEC_DEPTH = 64;

export class CodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodecError";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function encodeJsonWithBigInt(value: unknown, depth = 0): unknown {
  if (depth > MAX_CODEC_DEPTH) {
    throw new CodecError(`Maximum codec nesting depth (${MAX_CODEC_DEPTH}) exceeded`);
  }
  if (typeof value === "bigint") {
    return { [BIGINT_ENVELOPE_KEY]: value.toString() };
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new CodecError("Non-finite numbers (NaN/Infinity) are not allowed in workspace codec");
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => encodeJsonWithBigInt(item, depth + 1));
  }
  if (isPlainRecord(value)) {
    if (Object.prototype.hasOwnProperty.call(value, BIGINT_ENVELOPE_KEY)) {
      throw new CodecError(
        `Reserved codec key "${BIGINT_ENVELOPE_KEY}" is not allowed in plain objects`,
      );
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k) || v === undefined) {
        continue;
      }
      out[k] = encodeJsonWithBigInt(v, depth + 1);
    }
    return out;
  }
  throw new CodecError(`Unsupported value type in workspace codec: ${typeof value}`);
}

export function decodeJsonWithBigInt(value: unknown, depth = 0): unknown {
  if (depth > MAX_CODEC_DEPTH) {
    throw new CodecError(`Maximum codec nesting depth (${MAX_CODEC_DEPTH}) exceeded`);
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new CodecError("Non-finite numbers (NaN/Infinity) are not allowed in workspace codec");
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => decodeJsonWithBigInt(item, depth + 1));
  }
  if (isPlainRecord(value)) {
    if (Object.prototype.hasOwnProperty.call(value, BIGINT_ENVELOPE_KEY)) {
      const keys = Object.keys(value);
      const raw = value[BIGINT_ENVELOPE_KEY];
      if (keys.length !== 1 || typeof raw !== "string" || !SIGNED_INT_REGEX.test(raw)) {
        throw new CodecError("Malformed __oz_bigint__ envelope");
      }
      return BigInt(raw);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) {
        continue;
      }
      out[k] = decodeJsonWithBigInt(v, depth + 1);
    }
    return out;
  }
  throw new CodecError(`Unsupported value type during decode: ${typeof value}`);
}

export function encodeWorkspaceState(state: WorkspaceState): Record<string, unknown> {
  const encoded = encodeJsonWithBigInt(state);
  if (!isPlainRecord(encoded)) {
    throw new CodecError("Encoded workspace state must be an object");
  }
  return encoded;
}

function backfillJournalEntryDate(entry: Record<string, unknown>): Record<string, unknown> {
  const existing = entry["entryDate"];
  if (existing !== undefined) {
    if (typeof existing !== "string" || !isValidIsoCalendarDate(existing)) {
      throw new CodecError(
        `Journal entry "${String(entry["id"] ?? "<unknown>")}" has an invalid entryDate`,
      );
    }
    return entry;
  }
  const postedAt = entry["postedAt"];
  if (typeof postedAt === "string") {
    const datePrefix = postedAt.slice(0, 10);
    if (isValidIsoCalendarDate(datePrefix)) {
      return { ...entry, entryDate: datePrefix };
    }
  }
  throw new CodecError(
    `Journal entry "${String(entry["id"] ?? "<unknown>")}" is missing entryDate and a valid postedAt date prefix`,
  );
}

export function decodeWorkspaceState(raw: unknown): WorkspaceState {
  const decoded = decodeJsonWithBigInt(raw);
  if (
    !isPlainRecord(decoded) ||
    typeof decoded["tenantId"] !== "string" ||
    typeof decoded["companyId"] !== "string" ||
    typeof decoded["currency"] !== "string" ||
    typeof decoded["scale"] !== "number" ||
    !Array.isArray(decoded["journalEntries"]) ||
    !Array.isArray(decoded["auditChain"])
  ) {
    throw new CodecError("Decoded payload is not a valid WorkspaceState");
  }
  const journalEntries = decoded["journalEntries"].map((entry) => {
    if (!isPlainRecord(entry)) {
      throw new CodecError("Journal entry in workspace snapshot must be an object");
    }
    return backfillJournalEntryDate(entry);
  });
  return { ...decoded, journalEntries } as unknown as WorkspaceState;
}

/* -------------------------------------------------------------------------- */
/* Store Port Contracts                                                       */
/* -------------------------------------------------------------------------- */

export interface WorkspaceMutationOutcome<TResult> {
  readonly nextState: WorkspaceState;
  readonly result: TResult;
  readonly newJournalEntries?: readonly JournalEntry[];
}

export interface StageProposalInput {
  readonly domain: StoredProposal["domain"];
  readonly title: string;
  readonly mode: ExecutionMode;
  readonly actorId: string;
  readonly before: Record<string, unknown>;
  readonly after: Record<string, unknown>;
}

export interface StageProposalOutcome {
  readonly stored: StoredProposal;
  readonly rolledBack: boolean;
  readonly auditChainValid: boolean;
}

export interface ApproveProposalOutcome {
  readonly proposal: AgentProposal<Record<string, unknown>>;
  readonly state: Record<string, unknown>;
  readonly auditChainValid: boolean;
}

export interface WorkspaceStore {
  readonly kind: "memory" | "postgres";
  read(ctx: SecurityContext): Promise<WorkspaceState | null>;
  seedIfMissing(
    ctx: SecurityContext,
    factory: (tenantId: string, companyId: string) => WorkspaceState,
  ): Promise<WorkspaceState>;
  transact<TResult>(
    ctx: SecurityContext,
    fn: (current: WorkspaceState) => WorkspaceMutationOutcome<TResult>,
  ): Promise<TResult>;
  stageProposal(
    ctx: SecurityContext,
    input: StageProposalInput,
  ): Promise<StageProposalOutcome>;
  approveProposal(
    ctx: SecurityContext,
    proposalId: string,
    approverId: string,
  ): Promise<ApproveProposalOutcome | null>;
}

/* -------------------------------------------------------------------------- */
/* Internal Helpers                                                           */
/* -------------------------------------------------------------------------- */

function toJsonSafeForHash(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonSafeForHash(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = toJsonSafeForHash(v);
    }
  }
  return out;
}

function appendAudit(
  chain: readonly AuditEvent[],
  entity: string,
  recordId: string,
  actorId: string,
  action: string,
  payload: unknown,
): readonly AuditEvent[] {
  const payloadHash = `sha256:${createHash("sha256")
    .update(JSON.stringify(toJsonSafeForHash(payload)))
    .digest("hex")}`;
  return appendAuditEvent(chain, {
    entity,
    recordId,
    actorId,
    action,
    payloadHash,
    createdAt: new Date().toISOString(),
  });
}

/* -------------------------------------------------------------------------- */
/* In-Memory WorkspaceStore (Default Zero-DB Store)                           */
/* -------------------------------------------------------------------------- */

export class MemoryWorkspaceStore implements WorkspaceStore {
  public readonly kind = "memory" as const;
  private state: WorkspaceState;

  constructor(initialState: WorkspaceState) {
    this.state = initialState;
  }

  public getState(): WorkspaceState {
    return this.state;
  }

  private assertScope(ctx: SecurityContext): void {
    assertTenantScope(ctx, {
      tenantId: this.state.tenantId,
      companyId: this.state.companyId,
    });
  }

  public async read(ctx: SecurityContext): Promise<WorkspaceState | null> {
    this.assertScope(ctx);
    return this.state;
  }

  public async seedIfMissing(
    ctx: SecurityContext,
    _factory: (tenantId: string, companyId: string) => WorkspaceState,
  ): Promise<WorkspaceState> {
    this.assertScope(ctx);
    return this.state;
  }

  public async transact<TResult>(
    ctx: SecurityContext,
    fn: (current: WorkspaceState) => WorkspaceMutationOutcome<TResult>,
  ): Promise<TResult> {
    this.assertScope(ctx);
    const { nextState, result } = fn(this.state);
    this.state = nextState;
    return result;
  }

  public async stageProposal(
    ctx: SecurityContext,
    input: StageProposalInput,
  ): Promise<StageProposalOutcome> {
    this.assertScope(ctx);
    // Validate payload codec constraints identically to PgWorkspaceStore
    encodeJsonWithBigInt(input.before);
    encodeJsonWithBigInt(input.after);
    const before = structuredClone(input.before);
    const sandbox = runInSavepointSandbox(before, input.mode, input.actorId, () =>
      structuredClone(input.after),
    );
    const stored: StoredProposal = {
      id: sandbox.proposal.id,
      domain: input.domain,
      title: input.title,
      currentState: sandbox.state,
      proposal: sandbox.proposal,
    };
    const nextAudit = appendAudit(
      this.state.auditChain,
      "agent_proposal",
      stored.id,
      input.actorId,
      `stage_${input.mode}`,
      {
        epistemicState: stored.proposal.epistemicState,
        rolledBack: sandbox.rolledBack,
      },
    );
    this.state = {
      ...this.state,
      proposals: [stored, ...this.state.proposals],
      auditChain: nextAudit,
    };
    return {
      stored,
      rolledBack: sandbox.rolledBack,
      auditChainValid: verifyAuditChain(this.state.auditChain),
    };
  }

  public async approveProposal(
    ctx: SecurityContext,
    proposalId: string,
    approverId: string,
  ): Promise<ApproveProposalOutcome | null> {
    this.assertScope(ctx);
    const idx = this.state.proposals.findIndex((p) => p.id === proposalId);
    if (idx === -1) {
      return null;
    }
    const stored = this.state.proposals[idx]!;
    const approved = approveMemoryProposal(stored.currentState, stored.proposal);
    const updatedStored: StoredProposal = {
      ...stored,
      currentState: approved.state,
      proposal: approved.proposal,
    };
    const nextProposals = this.state.proposals.map((p, i) =>
      i === idx ? updatedStored : p,
    );
    const nextAudit = appendAudit(
      this.state.auditChain,
      "agent_proposal",
      proposalId,
      approverId,
      "approve_proposal",
      { epistemicState: approved.proposal.epistemicState },
    );
    this.state = {
      ...this.state,
      proposals: nextProposals,
      auditChain: nextAudit,
    };
    return {
      proposal: approved.proposal,
      state: approved.state,
      auditChainValid: verifyAuditChain(this.state.auditChain),
    };
  }
}

/* -------------------------------------------------------------------------- */
/* PostgreSQL 17 Schema Initialization & RLS Adapter                          */
/* -------------------------------------------------------------------------- */

interface RawSnapshotRow {
  readonly version: string;
  readonly snapshot: unknown;
}

interface RawRecordRow {
  readonly id: string;
  readonly payload: Record<string, unknown>;
  readonly amount: string;
}

interface RawProposalRow {
  readonly id: string;
  readonly record_id: string;
  readonly mode: ExecutionMode;
  readonly status: "pending" | "committed" | "rejected";
  readonly epistemic_state: "zenith_indigo" | "ozeno_jade";
  readonly before_state: PgRecordState;
  readonly after_state: PgRecordState;
  readonly expected_version_hash: string;
  readonly actor_id: string;
}

interface RawSumRow {
  readonly debit_sum: string | null;
  readonly credit_sum: string | null;
}

/**
 * Idempotently initializes `@ozeno/kernel/pg` tables (`ozeno_app` role, `FORCE RLS`,
 * ledger + SAVEPOINT tables) plus the RLS-protected `workspace_snapshots` table.
 */
export async function initServerPgSchema(pool: Pool): Promise<void> {
  await initKernelPgSchema(pool);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(`
      CREATE TABLE IF NOT EXISTS workspace_snapshots (
        tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
        company_id TEXT NOT NULL CHECK (btrim(company_id) <> ''),
        version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
        snapshot JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, company_id)
      );
    `);

    await client.query("ALTER TABLE workspace_snapshots ENABLE ROW LEVEL SECURITY;");
    await client.query("ALTER TABLE workspace_snapshots FORCE ROW LEVEL SECURITY;");
    await client.query(
      "DROP POLICY IF EXISTS tenant_isolation_policy ON workspace_snapshots;",
    );
    await client.query(`
      CREATE POLICY tenant_isolation_policy ON workspace_snapshots
        FOR ALL
        TO ozeno_app
        USING (
          NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL
          AND NULLIF(current_setting('app.company_id', true), '') IS NOT NULL
          AND tenant_id = current_setting('app.tenant_id', true)
          AND company_id = current_setting('app.company_id', true)
        )
        WITH CHECK (
          NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL
          AND NULLIF(current_setting('app.company_id', true), '') IS NOT NULL
          AND tenant_id = current_setting('app.tenant_id', true)
          AND company_id = current_setting('app.company_id', true)
        );
    `);
    await client.query(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE workspace_snapshots TO ozeno_app;",
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function insertJournalEntryInTx(
  client: PoolClient,
  ctx: SecurityContext,
  entry: JournalEntry,
): Promise<void> {
  assertTenantScope(ctx, entry);
  if (entry.status !== "posted") {
    throw new InvalidLedgerLineError(
      `Only "posted" journal entries may be persisted (got "${entry.status}")`,
    );
  }
  if (entry.lines.length < 2) {
    throw new UnbalancedEntryError("Journal entry must contain at least two lines");
  }
  const firstLine = entry.lines[0]!;
  const scale = firstLine.debit.scale;
  for (const line of entry.lines) {
    if (line.debit.currency !== entry.currency || line.credit.currency !== entry.currency) {
      throw new CurrencyMismatchError(
        `Journal line currency must match entry currency "${entry.currency}"`,
      );
    }
    if (line.debit.scale !== scale || line.credit.scale !== scale) {
      throw new InvalidLedgerLineError(
        `Journal line scale must match entry scale (${scale})`,
      );
    }
  }

  await client.query(
    `
      INSERT INTO kernel_journal_entries (
        id, tenant_id, company_id, currency, scale, status, reversal_of_id, entry_date, posted_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9)
    `,
    [
      entry.id,
      entry.tenantId,
      entry.companyId,
      entry.currency,
      scale,
      entry.status,
      entry.reversalOfId ?? null,
      entry.entryDate,
      entry.postedAt,
    ],
  );

  for (const line of entry.lines) {
    await client.query(
      `
        INSERT INTO kernel_journal_lines (
          entry_id, tenant_id, company_id, account_id, debit, credit, memo
        ) VALUES ($1, $2, $3, $4, $5::numeric(20,6), $6::numeric(20,6), $7)
      `,
      [
        entry.id,
        entry.tenantId,
        entry.companyId,
        line.accountId,
        formatMoney(line.debit),
        formatMoney(line.credit),
        line.memo ?? null,
      ],
    );
  }

  const sumRes = await client.query<RawSumRow>(
    `
      SELECT SUM(debit)::text AS debit_sum, SUM(credit)::text AS credit_sum
      FROM kernel_journal_lines
      WHERE entry_id = $1
    `,
    [entry.id],
  );
  const sums = sumRes.rows[0];
  if (!sums || sums.debit_sum === null || sums.debit_sum !== sums.credit_sum) {
    throw new UnbalancedEntryError(
      `PostgreSQL balance check failed for entry "${entry.id}": debit_sum=${sums?.debit_sum ?? "null"}, credit_sum=${sums?.credit_sum ?? "null"}`,
    );
  }
}

async function runSavepointProposalInTx(
  client: PoolClient,
  ctx: SecurityContext,
  input: {
    readonly proposalId?: string;
    readonly domain: StoredProposal["domain"];
    readonly title: string;
    readonly mode: ExecutionMode;
    readonly actorId: string;
    readonly before: Record<string, unknown>;
    readonly after: Record<string, unknown>;
  },
): Promise<{ readonly stored: StoredProposal; readonly rolledBack: boolean }> {
  const proposalId = input.proposalId ?? randomUUID();
  const recordId = `prop-rec-${proposalId}`;
  const encodedBefore = encodeJsonWithBigInt(input.before);
  const encodedAfter = encodeJsonWithBigInt(input.after);

  await client.query(
    `
      INSERT INTO kernel_records (id, tenant_id, company_id, payload, amount)
      VALUES ($1, $2, $3, $4::jsonb, '0.000000'::numeric(20,6))
    `,
    [recordId, ctx.tenantId, ctx.companyId, JSON.stringify(encodedBefore)],
  );

  const beforeRes = await client.query<RawRecordRow>(
    "SELECT id, payload, amount FROM kernel_records WHERE id = $1 FOR UPDATE",
    [recordId],
  );
  const beforeRow = beforeRes.rows[0];
  if (!beforeRow) {
    throw new ProposalStateError(`Failed to lock kernel_record "${recordId}"`);
  }
  const beforeRecord: PgRecordState = {
    id: beforeRow.id,
    payload: beforeRow.payload,
    amount: beforeRow.amount,
  };
  const expectedVersionHash = computeVersionHash(beforeRecord);

  await client.query("SAVEPOINT dry_run");
  let afterRecord: PgRecordState;
  try {
    await client.query(
      "UPDATE kernel_records SET payload = $1::jsonb, updated_at = now() WHERE id = $2",
      [JSON.stringify(encodedAfter), recordId],
    );
    const afterRes = await client.query<RawRecordRow>(
      "SELECT id, payload, amount FROM kernel_records WHERE id = $1",
      [recordId],
    );
    const afterRow = afterRes.rows[0];
    if (!afterRow) {
      throw new ProposalStateError(`Record "${recordId}" disappeared inside SAVEPOINT`);
    }
    afterRecord = {
      id: afterRow.id,
      payload: afterRow.payload,
      amount: afterRow.amount,
    };
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT dry_run");
    throw err;
  }

  const isAutopilot = input.mode === "autopilot";
  if (isAutopilot) {
    await client.query("RELEASE SAVEPOINT dry_run");
  } else {
    await client.query("ROLLBACK TO SAVEPOINT dry_run");
    await client.query("RELEASE SAVEPOINT dry_run");
  }

  const status = isAutopilot ? "committed" : "pending";
  const epistemicState = isAutopilot ? "ozeno_jade" : "zenith_indigo";

  await client.query(
    `
      INSERT INTO kernel_agent_proposals (
        id, tenant_id, company_id, record_id, mode, status, epistemic_state,
        before_state, after_state, expected_version_hash, actor_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11)
    `,
    [
      proposalId,
      ctx.tenantId,
      ctx.companyId,
      recordId,
      input.mode,
      status,
      epistemicState,
      JSON.stringify(beforeRecord),
      JSON.stringify(afterRecord),
      expectedVersionHash,
      input.actorId,
    ],
  );

  const proposal: AgentProposal<Record<string, unknown>> = Object.freeze({
    id: proposalId,
    mode: input.mode,
    status,
    epistemicState,
    before: decodeJsonWithBigInt(beforeRecord.payload) as Record<string, unknown>,
    after: decodeJsonWithBigInt(afterRecord.payload) as Record<string, unknown>,
    expectedVersionHash,
    actorId: input.actorId,
  });

  const stored: StoredProposal = {
    id: proposalId,
    domain: input.domain,
    title: input.title,
    currentState: isAutopilot ? proposal.after : proposal.before,
    proposal,
  };

  return { stored, rolledBack: !isAutopilot };
}

export class PgWorkspaceStore implements WorkspaceStore {
  public readonly kind = "postgres" as const;
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  public async read(ctx: SecurityContext): Promise<WorkspaceState | null> {
    return withTenantTransaction(this.pool, ctx, async (client) => {
      const res = await client.query<RawSnapshotRow>(
        `
          SELECT version::text AS version, snapshot
          FROM workspace_snapshots
          WHERE tenant_id = $1 AND company_id = $2
        `,
        [ctx.tenantId, ctx.companyId],
      );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      const state = decodeWorkspaceState(row.snapshot);
      assertTenantScope(ctx, { tenantId: state.tenantId, companyId: state.companyId });
      return state;
    });
  }

  public async seedIfMissing(
    ctx: SecurityContext,
    factory: (tenantId: string, companyId: string) => WorkspaceState,
  ): Promise<WorkspaceState> {
    return withTenantTransaction(this.pool, ctx, async (client) => {
      // Serialize concurrent cold-start seeding for the same (tenant_id, company_id)
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
        [ctx.tenantId, ctx.companyId],
      );

      const existing = await client.query<RawSnapshotRow>(
        `
          SELECT version::text AS version, snapshot
          FROM workspace_snapshots
          WHERE tenant_id = $1 AND company_id = $2
          FOR UPDATE
        `,
        [ctx.tenantId, ctx.companyId],
      );
      if (existing.rows[0]) {
        const state = decodeWorkspaceState(existing.rows[0].snapshot);
        assertTenantScope(ctx, { tenantId: state.tenantId, companyId: state.companyId });
        return state;
      }

      const rawSeed = factory(ctx.tenantId, ctx.companyId);
      assertTenantScope(ctx, { tenantId: rawSeed.tenantId, companyId: rawSeed.companyId });

      // Mirror every opening GL entry into PostgreSQL NUMERIC(20, 6) ledger tables
      for (const entry of rawSeed.journalEntries) {
        await insertJournalEntryInTx(client, ctx, entry);
      }

      // Mirror every seeded AI proposal through real PostgreSQL SAVEPOINT dry_run
      const syncedProposals: StoredProposal[] = [];
      for (const seedProp of rawSeed.proposals) {
        const { stored } = await runSavepointProposalInTx(client, ctx, {
          proposalId: seedProp.id,
          domain: seedProp.domain,
          title: seedProp.title,
          mode: seedProp.proposal.mode,
          actorId: seedProp.proposal.actorId,
          before: seedProp.proposal.before,
          after: seedProp.proposal.after,
        });
        syncedProposals.push(stored);
      }

      const seeded: WorkspaceState = {
        ...rawSeed,
        proposals: syncedProposals,
      };

      await client.query(
        `
          INSERT INTO workspace_snapshots (tenant_id, company_id, version, snapshot)
          VALUES ($1, $2, 1, $3::jsonb)
        `,
        [ctx.tenantId, ctx.companyId, JSON.stringify(encodeWorkspaceState(seeded))],
      );

      return seeded;
    });
  }

  public async transact<TResult>(
    ctx: SecurityContext,
    fn: (current: WorkspaceState) => WorkspaceMutationOutcome<TResult>,
  ): Promise<TResult> {
    return withTenantTransaction(this.pool, ctx, async (client) => {
      const res = await client.query<RawSnapshotRow>(
        `
          SELECT version::text AS version, snapshot
          FROM workspace_snapshots
          WHERE tenant_id = $1 AND company_id = $2
          FOR UPDATE
        `,
        [ctx.tenantId, ctx.companyId],
      );
      const row = res.rows[0];
      if (!row) {
        throw new TenantIsolationError(
          `Workspace not found for tenant "${ctx.tenantId}" / company "${ctx.companyId}"`,
        );
      }

      const current = decodeWorkspaceState(row.snapshot);
      assertTenantScope(ctx, { tenantId: current.tenantId, companyId: current.companyId });
      const { nextState, result, newJournalEntries } = fn(current);

      // Avoid no-op UPDATE / version bumping on 404 or read-only outcomes
      if (nextState === current && (!newJournalEntries || newJournalEntries.length === 0)) {
        return result;
      }

      assertTenantScope(ctx, { tenantId: nextState.tenantId, companyId: nextState.companyId });

      if (newJournalEntries) {
        for (const entry of newJournalEntries) {
          await insertJournalEntryInTx(client, ctx, entry);
        }
      }

      const updateRes = await client.query(
        `
          UPDATE workspace_snapshots
          SET snapshot = $1::jsonb, version = version + 1, updated_at = now()
          WHERE tenant_id = $2 AND company_id = $3 AND version = $4::bigint
        `,
        [
          JSON.stringify(encodeWorkspaceState(nextState)),
          ctx.tenantId,
          ctx.companyId,
          row.version,
        ],
      );
      if (updateRes.rowCount !== 1) {
        throw new OptimisticLockError("Concurrent workspace update detected");
      }

      return result;
    });
  }

  public async stageProposal(
    ctx: SecurityContext,
    input: StageProposalInput,
  ): Promise<StageProposalOutcome> {
    return withTenantTransaction(this.pool, ctx, async (client) => {
      const res = await client.query<RawSnapshotRow>(
        `
          SELECT version::text AS version, snapshot
          FROM workspace_snapshots
          WHERE tenant_id = $1 AND company_id = $2
          FOR UPDATE
        `,
        [ctx.tenantId, ctx.companyId],
      );
      const row = res.rows[0];
      if (!row) {
        throw new TenantIsolationError(
          `Workspace not found for tenant "${ctx.tenantId}" / company "${ctx.companyId}"`,
        );
      }

      const current = decodeWorkspaceState(row.snapshot);
      assertTenantScope(ctx, { tenantId: current.tenantId, companyId: current.companyId });
      const { stored, rolledBack } = await runSavepointProposalInTx(client, ctx, input);

      const nextAudit = appendAudit(
        current.auditChain,
        "agent_proposal",
        stored.id,
        input.actorId,
        `stage_${input.mode}`,
        {
          epistemicState: stored.proposal.epistemicState,
          rolledBack,
        },
      );
      const nextState: WorkspaceState = {
        ...current,
        proposals: [stored, ...current.proposals],
        auditChain: nextAudit,
      };

      const updateRes = await client.query(
        `
          UPDATE workspace_snapshots
          SET snapshot = $1::jsonb, version = version + 1, updated_at = now()
          WHERE tenant_id = $2 AND company_id = $3 AND version = $4::bigint
        `,
        [
          JSON.stringify(encodeWorkspaceState(nextState)),
          ctx.tenantId,
          ctx.companyId,
          row.version,
        ],
      );
      if (updateRes.rowCount !== 1) {
        throw new OptimisticLockError("Concurrent workspace update detected");
      }

      return {
        stored,
        rolledBack,
        auditChainValid: verifyAuditChain(nextState.auditChain),
      };
    });
  }

  public async approveProposal(
    ctx: SecurityContext,
    proposalId: string,
    approverId: string,
  ): Promise<ApproveProposalOutcome | null> {
    return withTenantTransaction(this.pool, ctx, async (client) => {
      const snapRes = await client.query<RawSnapshotRow>(
        `
          SELECT version::text AS version, snapshot
          FROM workspace_snapshots
          WHERE tenant_id = $1 AND company_id = $2
          FOR UPDATE
        `,
        [ctx.tenantId, ctx.companyId],
      );
      const snapRow = snapRes.rows[0];
      if (!snapRow) {
        throw new TenantIsolationError(
          `Workspace not found for tenant "${ctx.tenantId}" / company "${ctx.companyId}"`,
        );
      }

      const current = decodeWorkspaceState(snapRow.snapshot);
      assertTenantScope(ctx, { tenantId: current.tenantId, companyId: current.companyId });
      if (!current.proposals.some((p) => p.id === proposalId)) {
        return null;
      }

      const propRes = await client.query<RawProposalRow>(
        `
          SELECT
            id, record_id, mode, status, epistemic_state,
            before_state, after_state, expected_version_hash, actor_id
          FROM kernel_agent_proposals
          WHERE id = $1
          FOR UPDATE
        `,
        [proposalId],
      );
      const propRow = propRes.rows[0];
      if (!propRow) {
        return null;
      }
      if (propRow.status !== "pending") {
        throw new ProposalStateError(
          `Cannot approve proposal "${proposalId}" in status "${propRow.status}"`,
        );
      }

      const recRes = await client.query<RawRecordRow>(
        "SELECT id, payload, amount FROM kernel_records WHERE id = $1 FOR UPDATE",
        [propRow.record_id],
      );
      const recRow = recRes.rows[0];
      if (!recRow) {
        throw new ProposalStateError(
          `Kernel record "${propRow.record_id}" not found for proposal "${proposalId}"`,
        );
      }

      const currentRecState: PgRecordState = {
        id: recRow.id,
        payload: recRow.payload,
        amount: recRow.amount,
      };
      const currentHash = computeVersionHash(currentRecState);
      if (currentHash !== propRow.expected_version_hash) {
        throw new OptimisticLockError(
          `Expected version hash ${propRow.expected_version_hash}, got ${currentHash}`,
        );
      }

      await client.query(
        "UPDATE kernel_records SET payload = $1::jsonb, amount = $2::numeric(20,6), updated_at = now() WHERE id = $3",
        [
          JSON.stringify(propRow.after_state.payload),
          propRow.after_state.amount,
          propRow.record_id,
        ],
      );

      await client.query(
        `
          UPDATE kernel_agent_proposals
          SET status = 'committed', epistemic_state = 'ozeno_jade'
          WHERE id = $1
        `,
        [proposalId],
      );

      const committedProposal: AgentProposal<Record<string, unknown>> = Object.freeze({
        id: propRow.id,
        mode: propRow.mode,
        status: "committed",
        epistemicState: "ozeno_jade",
        before: decodeJsonWithBigInt(propRow.before_state.payload) as Record<string, unknown>,
        after: decodeJsonWithBigInt(propRow.after_state.payload) as Record<string, unknown>,
        expectedVersionHash: propRow.expected_version_hash,
        actorId: propRow.actor_id,
      });

      const nextProposals = current.proposals.map((p) =>
        p.id === proposalId
          ? {
              ...p,
              currentState: committedProposal.after,
              proposal: committedProposal,
            }
          : p,
      );
      const nextAudit = appendAudit(
        current.auditChain,
        "agent_proposal",
        proposalId,
        approverId,
        "approve_proposal",
        { epistemicState: "ozeno_jade" },
      );
      const nextState: WorkspaceState = {
        ...current,
        proposals: nextProposals,
        auditChain: nextAudit,
      };

      const updateRes = await client.query(
        `
          UPDATE workspace_snapshots
          SET snapshot = $1::jsonb, version = version + 1, updated_at = now()
          WHERE tenant_id = $2 AND company_id = $3 AND version = $4::bigint
        `,
        [
          JSON.stringify(encodeWorkspaceState(nextState)),
          ctx.tenantId,
          ctx.companyId,
          snapRow.version,
        ],
      );
      if (updateRes.rowCount !== 1) {
        throw new OptimisticLockError("Concurrent workspace update detected");
      }

      return {
        proposal: committedProposal,
        state: committedProposal.after,
        auditChainValid: verifyAuditChain(nextState.auditChain),
      };
    });
  }
}
