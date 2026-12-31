/**
 * @ozeno/kernel/pg — PostgreSQL 17 RLS, SAVEPOINT Sandbox & Ledger Persistence (AGPLv3)
 *
 * Contract source of truth: specs/kernel.spec.md
 * Invariants:
 * - Always executes tenant queries under non-superuser role `ozeno_app` (NOBYPASSRLS)
 *   via `SET LOCAL ROLE ozeno_app` + `FORCE ROW LEVEL SECURITY`.
 * - Every dry-run AI mutation executes inside `BEGIN + SAVEPOINT dry_run`,
 *   rolling back cleanly for `shadow` / `copilot` modes while persisting `AgentProposal`.
 * - Financial columns use PostgreSQL `NUMERIC(20, 6)` with exact string serialization.
 */

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  assertTenantScope,
  computeVersionHash,
  formatMoney,
  OptimisticLockError,
  ProposalStateError,
  TenantIsolationError,
  UnbalancedEntryError,
  validateAndPostEntry,
  type AgentProposal,
  type ExecutionMode,
  type JournalEntry,
  type SandboxResult,
  type SecurityContext,
} from "./index.js";

const RLS_TABLES = [
  "kernel_records",
  "kernel_agent_proposals",
  "kernel_journal_entries",
  "kernel_journal_lines",
] as const;

export interface PgRecordState extends Record<string, unknown> {
  readonly id: string;
  readonly payload: Record<string, unknown>;
  readonly amount: string;
}

export interface PgSavepointParams {
  readonly recordId: string;
  readonly mode: ExecutionMode;
  readonly mutate: (client: PoolClient) => Promise<void>;
}

interface RawRecordRow {
  readonly id: string;
  readonly payload: Record<string, unknown>;
  readonly amount: string;
}

interface RawProposalRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly company_id: string;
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

function toRecordState(row: RawRecordRow): PgRecordState {
  return {
    id: row.id,
    payload: row.payload,
    amount: row.amount,
  };
}

function toAgentProposal(row: RawProposalRow): AgentProposal<PgRecordState> {
  return Object.freeze({
    id: row.id,
    mode: row.mode,
    status: row.status,
    epistemicState: row.epistemic_state,
    before: row.before_state,
    after: row.after_state,
    expectedVersionHash: row.expected_version_hash,
    actorId: row.actor_id,
  });
}

function assertNonEmptyTenant(ctx: SecurityContext): void {
  if (ctx.tenantId.trim().length === 0 || ctx.companyId.trim().length === 0) {
    throw new TenantIsolationError(
      "Tenant and company identifiers must be non-empty",
    );
  }
}

/**
 * Idempotently creates the `ozeno_app` role (NOBYPASSRLS), P0 kernel tables,
 * `FORCE ROW LEVEL SECURITY` policies, and exact grants.
 */
export async function initKernelPgSchema(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ozeno_app') THEN
          CREATE ROLE ozeno_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
      END
      $$;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS kernel_records (
        id TEXT NOT NULL,
        tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
        company_id TEXT NOT NULL CHECK (btrim(company_id) <> ''),
        payload JSONB NOT NULL,
        amount NUMERIC(20, 6) NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, company_id, id)
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS kernel_agent_proposals (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
        company_id TEXT NOT NULL CHECK (btrim(company_id) <> ''),
        record_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('shadow', 'copilot', 'autopilot')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'rejected')),
        epistemic_state TEXT NOT NULL CHECK (epistemic_state IN ('zenith_indigo', 'ozeno_jade')),
        before_state JSONB NOT NULL,
        after_state JSONB NOT NULL,
        expected_version_hash TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS kernel_journal_entries (
        id TEXT NOT NULL,
        tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
        company_id TEXT NOT NULL CHECK (btrim(company_id) <> ''),
        currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
        scale SMALLINT NOT NULL CHECK (scale BETWEEN 0 AND 6),
        status TEXT NOT NULL CHECK (status IN ('posted', 'reversed')),
        reversal_of_id TEXT,
        entry_date DATE NOT NULL,
        posted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, company_id, id)
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS kernel_journal_lines (
        id BIGSERIAL PRIMARY KEY,
        entry_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL CHECK (btrim(tenant_id) <> ''),
        company_id TEXT NOT NULL CHECK (btrim(company_id) <> ''),
        account_id TEXT NOT NULL CHECK (btrim(account_id) <> ''),
        debit NUMERIC(20, 6) NOT NULL CHECK (debit >= 0),
        credit NUMERIC(20, 6) NOT NULL CHECK (credit >= 0),
        memo TEXT,
        CONSTRAINT chk_one_sided_line CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)),
        FOREIGN KEY (tenant_id, company_id, entry_id)
          REFERENCES kernel_journal_entries (tenant_id, company_id, id)
          ON DELETE RESTRICT
      );
    `);

    // Idempotent migration for legacy kernel_journal_entries tables lacking
    // entry_date: backfill from posted_at (UTC date) before RLS is (re)enabled,
    // since FORCE ROW LEVEL SECURITY would otherwise hide rows from the owner.
    const entryDateCol = await client.query<{ is_nullable: string }>(
      `
        SELECT is_nullable
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'kernel_journal_entries'
          AND column_name = 'entry_date'
      `,
    );
    const col = entryDateCol.rows[0];
    if (col === undefined || col.is_nullable === "YES") {
      await client.query(
        "ALTER TABLE kernel_journal_entries NO FORCE ROW LEVEL SECURITY;",
      );
      await client.query(
        "ALTER TABLE kernel_journal_entries DISABLE ROW LEVEL SECURITY;",
      );
      await client.query(
        "ALTER TABLE kernel_journal_entries ADD COLUMN IF NOT EXISTS entry_date DATE;",
      );
      await client.query(
        `
          UPDATE kernel_journal_entries
          SET entry_date = (posted_at AT TIME ZONE 'UTC')::date
          WHERE entry_date IS NULL
        `,
      );
      await client.query(
        "ALTER TABLE kernel_journal_entries ALTER COLUMN entry_date SET NOT NULL;",
      );
    }

    for (const table of RLS_TABLES) {
      await client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      await client.query(`DROP POLICY IF EXISTS tenant_isolation_policy ON ${table};`);
      await client.query(`
        CREATE POLICY tenant_isolation_policy ON ${table}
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
        `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${table} TO ozeno_app;`,
      );
    }

    await client.query(
      "GRANT USAGE, SELECT ON SEQUENCE kernel_journal_lines_id_seq TO ozeno_app;",
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Executes `fn` inside a PostgreSQL transaction scoped to `ozeno_app` (NOBYPASSRLS)
 * with transaction-local `app.tenant_id` and `app.company_id` settings.
 */
export async function withTenantTransaction<T>(
  pool: Pool,
  ctx: SecurityContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  assertNonEmptyTenant(ctx);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE ozeno_app");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)",
      [ctx.tenantId, ctx.companyId],
    );
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Runs a mutation inside `BEGIN + SAVEPOINT dry_run`.
 * - `shadow` / `copilot`: executes `ROLLBACK TO SAVEPOINT dry_run` and persists a
 *   `pending` / `zenith_indigo` proposal in `kernel_agent_proposals`.
 * - `autopilot`: releases the savepoint, commits the mutation, and persists a
 *   `committed` / `ozeno_jade` proposal record.
 * - Thrown errors roll back both the savepoint and outer transaction.
 */
export async function runPgSavepointSandbox(
  pool: Pool,
  ctx: SecurityContext,
  params: PgSavepointParams,
): Promise<SandboxResult<PgRecordState>> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const beforeRes = await client.query<RawRecordRow>(
      "SELECT id, payload, amount FROM kernel_records WHERE id = $1 FOR UPDATE",
      [params.recordId],
    );
    const beforeRow = beforeRes.rows[0];
    if (!beforeRow) {
      throw new ProposalStateError(
        `Record "${params.recordId}" not found in current tenant/company scope`,
      );
    }

    const before = toRecordState(beforeRow);
    const expectedVersionHash = computeVersionHash(before);

    await client.query("SAVEPOINT dry_run");
    let after: PgRecordState;
    try {
      await params.mutate(client);
      const afterRes = await client.query<RawRecordRow>(
        "SELECT id, payload, amount FROM kernel_records WHERE id = $1",
        [params.recordId],
      );
      const afterRow = afterRes.rows[0];
      if (!afterRow) {
        throw new ProposalStateError(
          `Record "${params.recordId}" was deleted during sandbox mutation`,
        );
      }
      after = toRecordState(afterRow);
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT dry_run");
      throw error;
    }

    const isAutopilot = params.mode === "autopilot";
    if (isAutopilot) {
      await client.query("RELEASE SAVEPOINT dry_run");
    } else {
      await client.query("ROLLBACK TO SAVEPOINT dry_run");
      await client.query("RELEASE SAVEPOINT dry_run");
    }

    const proposalId = randomUUID();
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
        params.recordId,
        params.mode,
        status,
        epistemicState,
        JSON.stringify(before),
        JSON.stringify(after),
        expectedVersionHash,
        ctx.actorId,
      ],
    );

    const proposal: AgentProposal<PgRecordState> = Object.freeze({
      id: proposalId,
      mode: params.mode,
      status,
      epistemicState,
      before,
      after,
      expectedVersionHash,
      actorId: ctx.actorId,
    });

    return Object.freeze({
      state: isAutopilot ? after : before,
      proposal,
      rolledBack: !isAutopilot,
    });
  });
}

/**
 * Atomically approves and commits a pending proposal if the target record's current
 * canonical hash still matches `expected_version_hash`.
 */
export async function approvePgProposal(
  pool: Pool,
  ctx: SecurityContext,
  proposalId: string,
  applyMutation: (client: PoolClient, afterState: PgRecordState) => Promise<void>,
): Promise<{
  readonly state: PgRecordState;
  readonly proposal: AgentProposal<PgRecordState>;
}> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const propRes = await client.query<RawProposalRow>(
      `
        SELECT
          id, tenant_id, company_id, record_id, mode, status, epistemic_state,
          before_state, after_state, expected_version_hash, actor_id
        FROM kernel_agent_proposals
        WHERE id = $1
        FOR UPDATE
      `,
      [proposalId],
    );
    const propRow = propRes.rows[0];
    if (!propRow) {
      throw new ProposalStateError(
        `Proposal "${proposalId}" not found in current tenant/company scope`,
      );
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
        `Record "${propRow.record_id}" not found for proposal "${proposalId}"`,
      );
    }

    const currentState = toRecordState(recRow);
    const currentHash = computeVersionHash(currentState);
    if (currentHash !== propRow.expected_version_hash) {
      throw new OptimisticLockError(
        `Expected version hash ${propRow.expected_version_hash}, got ${currentHash}`,
      );
    }

    await applyMutation(client, propRow.after_state);

    const updatedRecRes = await client.query<RawRecordRow>(
      "SELECT id, payload, amount FROM kernel_records WHERE id = $1",
      [propRow.record_id],
    );
    const updatedRecRow = updatedRecRes.rows[0];
    if (!updatedRecRow) {
      throw new ProposalStateError(
        `Record "${propRow.record_id}" missing after applying proposal "${proposalId}"`,
      );
    }

    const updatedPropRes = await client.query<RawProposalRow>(
      `
        UPDATE kernel_agent_proposals
        SET status = 'committed', epistemic_state = 'ozeno_jade'
        WHERE id = $1
        RETURNING
          id, tenant_id, company_id, record_id, mode, status, epistemic_state,
          before_state, after_state, expected_version_hash, actor_id
      `,
      [proposalId],
    );
    const updatedPropRow = updatedPropRes.rows[0];
    if (!updatedPropRow) {
      throw new ProposalStateError(`Failed to update proposal "${proposalId}"`);
    }

    return Object.freeze({
      state: toRecordState(updatedRecRow),
      proposal: toAgentProposal(updatedPropRow),
    });
  });
}

/**
 * Validates and posts a balanced double-entry journal entry into PostgreSQL using
 * exact `NUMERIC(20, 6)` strings, verifying balance inside PostgreSQL before `COMMIT`.
 */
export async function postPgJournalEntry(
  pool: Pool,
  ctx: SecurityContext,
  input: Omit<JournalEntry, "status" | "postedAt">,
): Promise<JournalEntry> {
  assertTenantScope(ctx, input);
  const posted = validateAndPostEntry(input);
  const scale = posted.lines[0]!.debit.scale;

  await withTenantTransaction(pool, ctx, async (client) => {
    await client.query(
      `
        INSERT INTO kernel_journal_entries (
          id, tenant_id, company_id, currency, scale, status, reversal_of_id, entry_date, posted_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9)
      `,
      [
        posted.id,
        posted.tenantId,
        posted.companyId,
        posted.currency,
        scale,
        posted.status,
        posted.reversalOfId ?? null,
        posted.entryDate,
        posted.postedAt,
      ],
    );

    for (const line of posted.lines) {
      await client.query(
        `
          INSERT INTO kernel_journal_lines (
            entry_id, tenant_id, company_id, account_id, debit, credit, memo
          ) VALUES ($1, $2, $3, $4, $5::numeric(20,6), $6::numeric(20,6), $7)
        `,
        [
          posted.id,
          posted.tenantId,
          posted.companyId,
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
      [posted.id],
    );
    const sums = sumRes.rows[0];
    if (!sums || sums.debit_sum === null || sums.debit_sum !== sums.credit_sum) {
      throw new UnbalancedEntryError(
        `PostgreSQL balance check failed: debit_sum=${sums?.debit_sum ?? "null"}, credit_sum=${sums?.credit_sum ?? "null"}`,
      );
    }
  });

  return posted;
}
