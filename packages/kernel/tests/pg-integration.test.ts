import { randomUUID } from "node:crypto";
import { env } from "node:process";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  approvePgProposal,
  createMoney,
  initKernelPgSchema,
  OptimisticLockError,
  postPgJournalEntry,
  ProposalStateError,
  runPgSavepointSandbox,
  withTenantTransaction,
  type SecurityContext,
} from "../src/index.js";

const tenantACo1: SecurityContext = {
  tenantId: "tenant-a",
  companyId: "co-1",
  actorType: "human",
  actorId: "user-a1",
  grantedPermissions: new Map(),
};

const tenantACo2: SecurityContext = {
  tenantId: "tenant-a",
  companyId: "co-2",
  actorType: "human",
  actorId: "user-a2",
  grantedPermissions: new Map(),
};

const tenantBCo1: SecurityContext = {
  tenantId: "tenant-b",
  companyId: "co-1",
  actorType: "human",
  actorId: "user-b1",
  grantedPermissions: new Map(),
};

describe("PostgreSQL 17 RLS, SAVEPOINT & Ledger Integration", () => {
  let pool: Pool;

  beforeAll(async () => {
    const databaseUrl = env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required for pg-integration tests (run `docker compose -f docker-compose.dev.yml up -d`).",
      );
    }
    pool = new Pool({ connectionString: databaseUrl });
    await initKernelPgSchema(pool);
  });

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE kernel_journal_lines, kernel_journal_entries, kernel_agent_proposals, kernel_records RESTART IDENTITY CASCADE",
    );
  });

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
  });

  async function seedRecord(
    ctx: SecurityContext,
    id: string,
    amount: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await withTenantTransaction(pool, ctx, async (client) => {
      await client.query(
        `
          INSERT INTO kernel_records (id, tenant_id, company_id, payload, amount)
          VALUES ($1, $2, $3, $4::jsonb, $5::numeric(20,6))
        `,
        [id, ctx.tenantId, ctx.companyId, JSON.stringify(payload), amount],
      );
    });
  }

  it("enforces RLS cross-tenant and cross-company isolation", async () => {
    await seedRecord(tenantACo1, "inv-1", "100.000000", { status: "draft" });

    for (const otherCtx of [tenantBCo1, tenantACo2]) {
      await withTenantTransaction(pool, otherCtx, async (client) => {
        const selectRes = await client.query("SELECT id FROM kernel_records");
        expect(selectRes.rowCount).toBe(0);

        const updateRes = await client.query(
          "UPDATE kernel_records SET amount = '999.000000' WHERE id = 'inv-1'",
        );
        expect(updateRes.rowCount).toBe(0);
      });

      await expect(
        withTenantTransaction(pool, otherCtx, async (client) => {
          await client.query(
            `
              INSERT INTO kernel_records (id, tenant_id, company_id, payload, amount)
              VALUES ('inv-spoof', $1, $2, '{}'::jsonb, '1.000000')
            `,
            [tenantACo1.tenantId, tenantACo1.companyId],
          );
        }),
      ).rejects.toThrow(/row-level security policy/i);
    }
  });

  it("fails closed under ozeno_app when session tenant/company context is unset", async () => {
    await seedRecord(tenantACo1, "inv-1", "50.000000", { status: "draft" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ozeno_app");

      const selectRes = await client.query("SELECT id FROM kernel_records");
      expect(selectRes.rowCount).toBe(0);

      await expect(
        client.query(
          `
            INSERT INTO kernel_records (id, tenant_id, company_id, payload, amount)
            VALUES ('inv-no-ctx', 'tenant-a', 'co-1', '{}'::jsonb, '10.000000')
          `,
        ),
      ).rejects.toThrow(/row-level security policy/i);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("rolls back SAVEPOINT dry_run for shadow and copilot while persisting proposal", async () => {
    await seedRecord(tenantACo1, "inv-1", "100.000000", { status: "draft" });

    for (const mode of ["shadow", "copilot"] as const) {
      const result = await runPgSavepointSandbox(pool, tenantACo1, {
        recordId: "inv-1",
        mode,
        mutate: async (client) => {
          await client.query(
            `
              UPDATE kernel_records
              SET amount = '250.000000', payload = '{"status":"proposed"}'::jsonb
              WHERE id = 'inv-1'
            `,
          );
        },
      });

      expect(result.rolledBack).toBe(true);
      expect(result.state.amount).toBe("100.000000");
      expect(result.proposal.status).toBe("pending");
      expect(result.proposal.epistemicState).toBe("zenith_indigo");
      expect(result.proposal.before.amount).toBe("100.000000");
      expect(result.proposal.after.amount).toBe("250.000000");

      await withTenantTransaction(pool, tenantACo1, async (client) => {
        const rec = await client.query<{ amount: string; payload: { status: string } }>(
          "SELECT amount, payload FROM kernel_records WHERE id = 'inv-1'",
        );
        expect(rec.rows[0]?.amount).toBe("100.000000");
        expect(rec.rows[0]?.payload.status).toBe("draft");
      });
    }

    await withTenantTransaction(pool, tenantACo1, async (client) => {
      const props = await client.query("SELECT id FROM kernel_agent_proposals");
      expect(props.rowCount).toBe(2);
    });
  });

  it("rejects stale approval with OptimisticLockError on concurrent mutation", async () => {
    await seedRecord(tenantACo1, "inv-1", "100.000000", { status: "draft" });

    const staged = await runPgSavepointSandbox(pool, tenantACo1, {
      recordId: "inv-1",
      mode: "copilot",
      mutate: async (client) => {
        await client.query(
          "UPDATE kernel_records SET amount = '120.000000' WHERE id = 'inv-1'",
        );
      },
    });

    await withTenantTransaction(pool, tenantACo1, async (client) => {
      await client.query(
        "UPDATE kernel_records SET amount = '180.000000' WHERE id = 'inv-1'",
      );
    });

    await expect(
      approvePgProposal(pool, tenantACo1, staged.proposal.id, async (client, after) => {
        await client.query(
          "UPDATE kernel_records SET amount = $1::numeric(20,6) WHERE id = 'inv-1'",
          [after.amount],
        );
      }),
    ).rejects.toThrow(OptimisticLockError);

    await withTenantTransaction(pool, tenantACo1, async (client) => {
      const rec = await client.query<{ amount: string }>(
        "SELECT amount FROM kernel_records WHERE id = 'inv-1'",
      );
      expect(rec.rows[0]?.amount).toBe("180.000000");

      const prop = await client.query<{ status: string }>(
        "SELECT status FROM kernel_agent_proposals WHERE id = $1",
        [staged.proposal.id],
      );
      expect(prop.rows[0]?.status).toBe("pending");
    });
  });

  it("commits approved copilot proposal atomically and blocks double approval", async () => {
    await seedRecord(tenantACo1, "inv-1", "100.000000", { status: "draft" });

    const staged = await runPgSavepointSandbox(pool, tenantACo1, {
      recordId: "inv-1",
      mode: "copilot",
      mutate: async (client) => {
        await client.query(
          "UPDATE kernel_records SET amount = '225.500000', payload = '{\"status\":\"approved\"}'::jsonb WHERE id = 'inv-1'",
        );
      },
    });

    const approved = await approvePgProposal(
      pool,
      tenantACo1,
      staged.proposal.id,
      async (client, after) => {
        await client.query(
          `
            UPDATE kernel_records
            SET amount = $1::numeric(20,6), payload = $2::jsonb
            WHERE id = 'inv-1'
          `,
          [after.amount, JSON.stringify(after.payload)],
        );
      },
    );

    expect(approved.state.amount).toBe("225.500000");
    expect(approved.proposal.status).toBe("committed");
    expect(approved.proposal.epistemicState).toBe("ozeno_jade");

    await expect(
      approvePgProposal(pool, tenantACo1, staged.proposal.id, async () => {
        // Should never run
      }),
    ).rejects.toThrow(ProposalStateError);
  });

  it("commits autopilot directly and leaves zero proposal rows on thrown shadow error", async () => {
    await seedRecord(tenantACo1, "inv-1", "100.000000", { status: "draft" });

    const auto = await runPgSavepointSandbox(pool, tenantACo1, {
      recordId: "inv-1",
      mode: "autopilot",
      mutate: async (client) => {
        await client.query(
          "UPDATE kernel_records SET amount = '300.000000' WHERE id = 'inv-1'",
        );
      },
    });

    expect(auto.rolledBack).toBe(false);
    expect(auto.state.amount).toBe("300.000000");
    expect(auto.proposal.status).toBe("committed");
    expect(auto.proposal.epistemicState).toBe("ozeno_jade");

    await expect(
      runPgSavepointSandbox(pool, tenantACo1, {
        recordId: "inv-1",
        mode: "shadow",
        mutate: async (client) => {
          await client.query(
            "UPDATE kernel_records SET amount = '999.000000' WHERE id = 'inv-1'",
          );
          throw new Error("simulated mutation failure");
        },
      }),
    ).rejects.toThrow("simulated mutation failure");

    await withTenantTransaction(pool, tenantACo1, async (client) => {
      const rec = await client.query<{ amount: string }>(
        "SELECT amount FROM kernel_records WHERE id = 'inv-1'",
      );
      expect(rec.rows[0]?.amount).toBe("300.000000");

      const props = await client.query("SELECT id FROM kernel_agent_proposals");
      expect(props.rowCount).toBe(1);
    });
  });

  it("persists NUMERIC(20,6) balanced ledger entries and enforces DB CHECK constraints", async () => {
    const zero = createMoney(0n, "USD", 6);
    const exactAmount = createMoney(123456789012n, "USD", 6); // 123456.789012

    const posted = await postPgJournalEntry(pool, tenantACo1, {
      id: "je-1",
      tenantId: tenantACo1.tenantId,
      companyId: tenantACo1.companyId,
      currency: zero.currency,
      entryDate: "2026-04-15",
      lines: [
        { accountId: "ar:main", debit: exactAmount, credit: zero, memo: "Invoice" },
        { accountId: "rev:sales", debit: zero, credit: exactAmount, memo: "Sales" },
      ],
    });
    expect(posted.status).toBe("posted");

    await withTenantTransaction(pool, tenantACo1, async (client) => {
      const lines = await client.query<{ debit: string; credit: string; account_id: string }>(
        "SELECT account_id, debit, credit FROM kernel_journal_lines WHERE entry_id = 'je-1' ORDER BY id",
      );
      expect(lines.rows).toEqual([
        { account_id: "ar:main", debit: "123456.789012", credit: "0.000000" },
        { account_id: "rev:sales", debit: "0.000000", credit: "123456.789012" },
      ]);
    });

    // Direct two-sided line insert must be rejected by chk_one_sided_line
    await expect(
      withTenantTransaction(pool, tenantACo1, async (client) => {
        await client.query(
          `
            INSERT INTO kernel_journal_lines (entry_id, tenant_id, company_id, account_id, debit, credit)
            VALUES ('je-1', 'tenant-a', 'co-1', 'bad:both', 10.000000, 10.000000)
          `,
        );
      }),
    ).rejects.toThrow(/chk_one_sided_line/i);

    // Direct negative line insert must be rejected by CHECK (debit >= 0)
    await expect(
      withTenantTransaction(pool, tenantACo1, async (client) => {
        await client.query(
          `
            INSERT INTO kernel_journal_lines (entry_id, tenant_id, company_id, account_id, debit, credit)
            VALUES ('je-1', 'tenant-a', 'co-1', 'bad:neg', -5.000000, 0.000000)
          `,
        );
      }),
    ).rejects.toThrow(/check constraint/i);
  });

  it("I-PULSE-00: round-trips entry_date DATE independently of posted_at", async () => {
    const zero = createMoney(0n, "USD", 2);
    const amount = createMoney(100n, "USD", 2);

    const posted = await postPgJournalEntry(pool, tenantACo1, {
      id: "je-entry-date",
      tenantId: tenantACo1.tenantId,
      companyId: tenantACo1.companyId,
      currency: zero.currency,
      entryDate: "2024-02-29",
      lines: [
        { accountId: "ar:main", debit: amount, credit: zero },
        { accountId: "rev:sales", debit: zero, credit: amount },
      ],
    });
    expect(posted.entryDate).toBe("2024-02-29");

    const res = await pool.query<{ entry_date: string; posted_at: string }>(
      `
        SELECT entry_date::text AS entry_date, posted_at::text AS posted_at
        FROM kernel_journal_entries
        WHERE id = 'je-entry-date'
      `,
    );
    expect(res.rows[0]?.entry_date).toBe("2024-02-29");
    // posted_at remains the wall-clock audit timestamp, distinct from entry_date
    expect(res.rows[0]?.posted_at).not.toBe("2024-02-29");
  });

  it("I-PULSE-00: migrates a legacy kernel_journal_entries table lacking entry_date under FORCE RLS", async () => {
    const databaseUrl = env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for pg-integration tests");
    }

    // Repeatable clean slate: isolated schema owned by a non-superuser role
    await pool.query("DROP SCHEMA IF EXISTS pulse_legacy CASCADE");
    await pool.query("DROP ROLE IF EXISTS pulse_legacy_owner");
    const ownerPassword = randomUUID();
    await pool.query(`CREATE ROLE pulse_legacy_owner LOGIN PASSWORD '${ownerPassword}'`);
    await pool.query("CREATE SCHEMA pulse_legacy AUTHORIZATION pulse_legacy_owner");

    const ownerUrl = new URL(databaseUrl);
    ownerUrl.username = "pulse_legacy_owner";
    ownerUrl.password = ownerPassword;
    const ownerPool = new Pool({
      connectionString: ownerUrl.toString(),
      options: "-c search_path=pulse_legacy",
    });

    try {
      // First init as the non-superuser owner creates the schema (with entry_date + FORCE RLS)
      await initKernelPgSchema(ownerPool);

      // Regress kernel_journal_entries to its pre-Pulse-0 shape and seed a legacy row
      await pool.query(
        "ALTER TABLE pulse_legacy.kernel_journal_entries DROP COLUMN entry_date",
      );
      await pool.query(`
        INSERT INTO pulse_legacy.kernel_journal_entries (
          id, tenant_id, company_id, currency, scale, status, posted_at
        ) VALUES (
          'je-legacy', 'tenant-a', 'co-1', 'USD', 2, 'posted', '2026-04-15T12:34:56.789Z'
        )
      `);

      // Migration must succeed for the non-superuser table owner despite FORCE RLS
      await initKernelPgSchema(ownerPool);

      const backfilled = await pool.query<{ entry_date: string }>(
        `
          SELECT entry_date::text AS entry_date
          FROM pulse_legacy.kernel_journal_entries
          WHERE id = 'je-legacy'
        `,
      );
      expect(backfilled.rows[0]?.entry_date).toBe("2026-04-15");

      const col = await pool.query<{ is_nullable: string }>(
        `
          SELECT is_nullable
          FROM information_schema.columns
          WHERE table_schema = 'pulse_legacy'
            AND table_name = 'kernel_journal_entries'
            AND column_name = 'entry_date'
        `,
      );
      expect(col.rows[0]?.is_nullable).toBe("NO");

      // RLS is re-armed after migration
      const rls = await pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `
          SELECT relrowsecurity, relforcerowsecurity
          FROM pg_class
          WHERE relname = 'kernel_journal_entries'
            AND relnamespace = 'pulse_legacy'::regnamespace
        `,
      );
      expect(rls.rows[0]?.relrowsecurity).toBe(true);
      expect(rls.rows[0]?.relforcerowsecurity).toBe(true);

      // Idempotent: a third init is a clean no-op
      await initKernelPgSchema(ownerPool);
    } finally {
      await ownerPool.end();
      await pool.query("DROP SCHEMA IF EXISTS pulse_legacy CASCADE");
      await pool.query("DROP ROLE IF EXISTS pulse_legacy_owner");
    }
  });
});
