import { randomBytes, randomUUID } from "node:crypto";
import { env } from "node:process";
import { sql } from "drizzle-orm";
import fc from "fast-check";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createMoney,
  CurrencyMismatchError,
  InvalidMoneyError,
  verifyAuditChain,
  type JournalEntry,
  type Money,
  type SecurityContext,
} from "../../src/index.js";
import {
  appendAuditRow,
  closeFiscalPeriod,
  createAccount,
  createCompany,
  createFiscalPeriod,
  createParty,
  loadAuditChain,
  loadJournalEntries,
  loadJournalLines,
  migrateDatabase,
  refreshStatistics,
  postEntry,
  reverseEntry,
  ScopeError,
  toDecimal,
  toMinorUnits,
  withCompanyTransaction,
  type PostedEntry,
} from "../../src/db/index.js";

type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

const databaseUrl = env["DATABASE_URL"];
if (databaseUrl === undefined) {
  throw new Error("DATABASE_URL is required for foundation tests (superuser URL for a scratch database)");
}

let admin: Pool;
let owner: Pool;
let app: Pool;
let dbName: string;
let appPassword: string;

function appContext(scope: Scope, actorId = "actor-test"): SecurityContext {
  return {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: "human",
    actorId,
  };
}

function newScope(): SecurityContext {
  const hex = randomBytes(6).toString("hex");
  return appContext({ tenantId: `t-${hex}`, companyId: `c-${hex}` }, `actor-${hex}`);
}

const usd = (minorUnits: bigint): Money => createMoney(minorUnits, "USD", 2);
const eur = (minorUnits: bigint): Money => createMoney(minorUnits, "EUR", 2);

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function minDate(a: string, b: string): string {
  return a <= b ? a : b;
}

function sortBigint(values: readonly bigint[]): bigint[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function normalizeDecimal(text: string): string {
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

// pool.end() resolves before the server backends exit; forcing the drop early kills live sockets.
async function dropDatabase(name: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const open = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name]);
    if (open.rowCount === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

async function provision(ctx: SecurityContext): Promise<void> {
  await withCompanyTransaction(app, ctx, async (db) => {
    await createCompany(db, ctx, { name: "Foundation Test Co", functionalCurrency: "USD", scale: 2 });
    await createAccount(db, ctx, { id: "cash", code: "1000", name: "Cash", type: "asset" });
    await createAccount(db, ctx, { id: "ar", code: "1100", name: "Receivables", type: "asset" });
    await createAccount(db, ctx, { id: "rev", code: "4000", name: "Revenue", type: "revenue" });
    await createFiscalPeriod(db, ctx, { id: "FY2026", startDate: "2026-01-01", endDate: "2026-12-31" });
  });
}

/** The company, three accounts and one fiscal period each leave an event. */
const SEEDED_EVENTS = 5;

async function seedCompany(): Promise<SecurityContext> {
  const ctx = newScope();
  await provision(ctx);
  return ctx;
}

async function postPair(ctx: SecurityContext, entryDate: string, amount: bigint): Promise<PostedEntry> {
  return withCompanyTransaction(app, ctx, (db) =>
    postEntry(db, ctx, {
      entryDate,
      sourceType: "test",
      sourceId: randomUUID(),
      lines: [
        { accountId: "cash", debit: usd(amount), credit: usd(0n) },
        { accountId: "rev", debit: usd(0n), credit: usd(amount) },
      ],
    }),
  );
}

async function reverse(ctx: SecurityContext, entryId: string, reversalDate: string): Promise<PostedEntry> {
  return withCompanyTransaction(app, ctx, (db) =>
    reverseEntry(db, ctx, entryId, { reversalDate, sourceType: "test", sourceId: randomUUID() }),
  );
}

/** Runs raw SQL as the application role inside a transaction scoped to `scope`. */
async function scoped<T>(scope: Scope, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await app.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)", [
      scope.tenantId,
      scope.companyId,
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function countVisible(scope: Scope, table: "journal_entries" | "journal_lines" | "audit_events"): Promise<number> {
  return scoped(scope, async (client) => {
    const result = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM ozeno.${table}`);
    return Number(result.rows[0]?.n);
  });
}

async function countOwner(scope: Scope, table: "journal_entries" | "journal_lines" | "audit_events"): Promise<number> {
  const result = await owner.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM ozeno.${table} WHERE tenant_id = $1 AND company_id = $2`,
    [scope.tenantId, scope.companyId],
  );
  return Number(result.rows[0]?.n);
}

async function insertEntry(
  client: PoolClient,
  scope: Scope,
  id: string,
  entryDate: string,
  reversalOfId: string | null = null,
  actorId = "actor-test",
): Promise<void> {
  await client.query(
    `INSERT INTO ozeno.journal_entries
       (tenant_id, company_id, id, number, entry_date, posted_at, posted_by, source_type, source_id, reversal_of_id, created_xid)
     VALUES ($1, $2, $3, 0, $4, now(), $5, 'raw', $3, $6, pg_current_xact_id())`,
    [scope.tenantId, scope.companyId, id, entryDate, actorId, reversalOfId],
  );
}

interface RawLine {
  readonly account: string;
  readonly debit?: string;
  readonly credit?: string;
  readonly currency?: string;
  readonly amountCurrency?: string;
  readonly fxRate?: string;
  readonly party?: string;
}

async function insertLine(client: PoolClient, scope: Scope, entryId: string, lineNo: number, line: RawLine): Promise<void> {
  const debit = line.debit ?? "0";
  const credit = line.credit ?? "0";
  const amountCurrency = line.amountCurrency ?? (debit !== "0" ? debit : `-${credit}`);
  await client.query(
    `INSERT INTO ozeno.journal_lines
       (tenant_id, company_id, entry_id, line_no, account_id, party_id, debit, credit, currency, amount_currency, fx_rate)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      scope.tenantId,
      scope.companyId,
      entryId,
      lineNo,
      line.account,
      line.party ?? null,
      debit,
      credit,
      line.currency ?? "USD",
      amountCurrency,
      line.fxRate ?? "1",
    ],
  );
}

async function insertBalancedPair(client: PoolClient, scope: Scope, id: string, entryDate: string, amount: string): Promise<void> {
  await insertEntry(client, scope, id, entryDate);
  await insertLine(client, scope, id, 1, { account: "cash", debit: amount });
  await insertLine(client, scope, id, 2, { account: "rev", credit: amount });
}

describe("I-FND-01 raw SQL as ozeno_app: the ledger rejects invalid writes", () => {
  it("rejects an unbalanced pair at commit and leaves no rows", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-unbalanced", "2026-03-10");
        await insertLine(c, ctx, "je-unbalanced", 1, { account: "cash", debit: "100" });
        await insertLine(c, ctx, "je-unbalanced", 2, { account: "rev", credit: "90" });
      }),
    ).rejects.toThrow(/is unbalanced/);
    expect(await countVisible(ctx, "journal_entries")).toBe(0);
    expect(await countVisible(ctx, "journal_lines")).toBe(0);
  });

  it("rejects a single-line entry at commit", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-one", "2026-03-10");
        await insertLine(c, ctx, "je-one", 1, { account: "cash", debit: "100" });
      }),
    ).rejects.toThrow(/is unbalanced/);
    expect(await countVisible(ctx, "journal_entries")).toBe(0);
  });

  it("rejects an entry without lines at commit", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-empty", "2026-03-10");
      }),
    ).rejects.toThrow(/is unbalanced/);
    expect(await countVisible(ctx, "journal_entries")).toBe(0);
  });

  it("rejects a line that references an unknown account", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-unknown", "2026-03-10");
        await insertLine(c, ctx, "je-unknown", 1, { account: "no-such-account", debit: "100" });
        await insertLine(c, ctx, "je-unknown", 2, { account: "rev", credit: "100" });
      }),
    ).rejects.toThrow(/foreign key/);
    expect(await countVisible(ctx, "journal_entries")).toBe(0);
  });

  it("rejects an entry dated in a closed fiscal period", async () => {
    const ctx = await seedCompany();
    await withCompanyTransaction(app, ctx, async (db) => {
      await createFiscalPeriod(db, ctx, { id: "Q1-2025", startDate: "2025-01-01", endDate: "2025-03-31" });
      await closeFiscalPeriod(db, ctx, "Q1-2025");
    });
    await expect(
      scoped(ctx, async (c) => {
        await insertBalancedPair(c, ctx, "je-closed", "2025-02-10", "100");
      }),
    ).rejects.toThrow(/No open fiscal period/);
    expect(await countVisible(ctx, "journal_entries")).toBe(0);
  });

  it("rejects an entry dated outside every fiscal period", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertBalancedPair(c, ctx, "je-outside", "2031-01-01", "100");
      }),
    ).rejects.toThrow(/No open fiscal period/);
    expect(await countVisible(ctx, "journal_entries")).toBe(0);
  });

  it("rejects a balanced pair added to an already-committed entry", async () => {
    const ctx = await seedCompany();
    await scoped(ctx, async (c) => {
      await insertBalancedPair(c, ctx, "je-committed", "2026-03-10", "100");
    });
    await expect(
      scoped(ctx, async (c) => {
        await insertLine(c, ctx, "je-committed", 3, { account: "cash", debit: "50" });
        await insertLine(c, ctx, "je-committed", 4, { account: "rev", credit: "50" });
      }),
    ).rejects.toThrow(/Lines can only be added by the transaction that created entry/);
    expect(await countVisible(ctx, "journal_lines")).toBe(2);
  });

  it("rejects an unbalanced line added after a balanced pair once constraints are forced immediate", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-immediate", "2026-03-10");
        await insertLine(c, ctx, "je-immediate", 1, { account: "cash", debit: "100" });
        await insertLine(c, ctx, "je-immediate", 2, { account: "rev", credit: "100" });
        await c.query("SET CONSTRAINTS ALL IMMEDIATE");
        await insertLine(c, ctx, "je-immediate", 3, { account: "cash", debit: "50" });
      }),
    ).rejects.toThrow(/is unbalanced/);
    expect(await countVisible(ctx, "journal_entries")).toBe(0);
  });

  it("denies UPDATE, DELETE and TRUNCATE on entries, lines and audit to ozeno_app", async () => {
    const ctx = await seedCompany();
    await postPair(ctx, "2026-03-10", 100n);
    await withCompanyTransaction(app, ctx, (db) => appendAuditRow(db, ctx, { entity: "t", recordId: "r", action: "seed", payload: {} }));
    const statements = [
      "UPDATE ozeno.journal_entries SET memo = 'x'",
      "DELETE FROM ozeno.journal_entries",
      "TRUNCATE ozeno.journal_entries",
      "UPDATE ozeno.journal_lines SET memo = 'x'",
      "DELETE FROM ozeno.journal_lines",
      "TRUNCATE ozeno.journal_lines",
      "UPDATE ozeno.audit_events SET action = 'x'",
      "DELETE FROM ozeno.audit_events",
      "TRUNCATE ozeno.audit_events",
    ];
    for (const sql of statements) {
      await expect(scoped(ctx, (c) => c.query(sql))).rejects.toThrow(/permission denied/);
    }
    expect(await countOwner(ctx, "journal_entries")).toBe(1);
    expect(await countOwner(ctx, "journal_lines")).toBe(2);
    expect(await countOwner(ctx, "audit_events")).toBe(SEEDED_EVENTS + 1);
  });

  it("keeps the owner from changing or deleting posted rows: triggers reject as well", async () => {
    const ctx = await seedCompany();
    await postPair(ctx, "2026-03-10", 100n);
    await withCompanyTransaction(app, ctx, (db) => appendAuditRow(db, ctx, { entity: "t", recordId: "r", action: "seed", payload: {} }));
    const statements = [
      "UPDATE ozeno.journal_entries SET memo = 'x' WHERE company_id = $1",
      "DELETE FROM ozeno.journal_entries WHERE company_id = $1",
      "UPDATE ozeno.journal_lines SET memo = 'x' WHERE company_id = $1",
      "DELETE FROM ozeno.journal_lines WHERE company_id = $1",
      "UPDATE ozeno.audit_events SET action = 'x' WHERE company_id = $1",
      "DELETE FROM ozeno.audit_events WHERE company_id = $1",
    ];
    for (const sql of statements) {
      await expect(owner.query(sql, [ctx.companyId])).rejects.toThrow(/is not allowed: rows are immutable/);
    }
    await expect(owner.query("TRUNCATE ozeno.journal_lines")).rejects.toThrow(/TRUNCATE on ozeno\.journal_lines is not allowed/);
    await expect(owner.query("TRUNCATE ozeno.audit_events")).rejects.toThrow(/TRUNCATE on ozeno\.audit_events is not allowed/);
    await expect(owner.query("TRUNCATE ozeno.journal_entries")).rejects.toThrow(
      /TRUNCATE on ozeno\.journal_entries is not allowed|cannot truncate a table referenced/,
    );
    expect(await countOwner(ctx, "journal_lines")).toBe(2);
    expect(await countOwner(ctx, "audit_events")).toBe(SEEDED_EVENTS + 1);
  });

  it("rejects a second reversal of the same entry", async () => {
    const ctx = await seedCompany();
    const original = await postPair(ctx, "2026-03-10", 100n);
    await reverse(ctx, original.id, "2026-03-11");
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-second-reversal", "2026-03-12", original.id);
        await insertLine(c, ctx, "je-second-reversal", 1, { account: "rev", debit: "100" });
        await insertLine(c, ctx, "je-second-reversal", 2, { account: "cash", credit: "100" });
      }),
    ).rejects.toThrow(/unique|duplicate/);
  });

  it("rejects a reversal of a reversal", async () => {
    const ctx = await seedCompany();
    const original = await postPair(ctx, "2026-03-10", 100n);
    const first = await reverse(ctx, original.id, "2026-03-11");
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-reversal-of-reversal", "2026-03-12", first.id);
        await insertLine(c, ctx, "je-reversal-of-reversal", 1, { account: "cash", debit: "100" });
        await insertLine(c, ctx, "je-reversal-of-reversal", 2, { account: "rev", credit: "100" });
      }),
    ).rejects.toThrow(/Invalid reversal/);
  });

  it("rejects a reversal dated before the original entry", async () => {
    const ctx = await seedCompany();
    const original = await postPair(ctx, "2026-03-10", 100n);
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-early-reversal", "2026-03-05", original.id);
        await insertLine(c, ctx, "je-early-reversal", 1, { account: "rev", debit: "100" });
        await insertLine(c, ctx, "je-early-reversal", 2, { account: "cash", credit: "100" });
      }),
    ).rejects.toThrow(/Invalid reversal/);
  });

  it("rejects a balanced reversal whose lines do not mirror the original", async () => {
    const ctx = await seedCompany();
    const original = await postPair(ctx, "2026-03-10", 100n);
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-non-mirror", "2026-03-11", original.id);
        await insertLine(c, ctx, "je-non-mirror", 1, { account: "rev", debit: "50" });
        await insertLine(c, ctx, "je-non-mirror", 2, { account: "cash", credit: "50" });
      }),
    ).rejects.toThrow(/does not mirror/);
  });

  it("rejects an amount with more precision than the company scale", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-scale", "2026-03-10");
        await insertLine(c, ctx, "je-scale", 1, { account: "cash", debit: "10.005" });
        await insertLine(c, ctx, "je-scale", 2, { account: "rev", credit: "10.005" });
      }),
    ).rejects.toThrow(/functional currency scale/);
  });

  it("rejects a functional line whose amount_currency is not debit minus credit", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-amount", "2026-03-10");
        await insertLine(c, ctx, "je-amount", 1, { account: "cash", debit: "100", amountCurrency: "99" });
        await insertLine(c, ctx, "je-amount", 2, { account: "rev", credit: "100" });
      }),
    ).rejects.toThrow(/amount_currency = debit - credit/);
  });

  it("rejects a functional line with a rate other than 1", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-rate", "2026-03-10");
        await insertLine(c, ctx, "je-rate", 1, { account: "cash", debit: "100", fxRate: "1.5" });
        await insertLine(c, ctx, "je-rate", 2, { account: "rev", credit: "100" });
      }),
    ).rejects.toThrow(/fx_rate 1/);
  });

  it("rejects a foreign line whose amount_currency sign contradicts its debit/credit", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await insertEntry(c, ctx, "je-sign", "2026-03-10");
        await insertLine(c, ctx, "je-sign", 1, { account: "cash", debit: "100", currency: "EUR", amountCurrency: "-5", fxRate: "1.1" });
        await insertLine(c, ctx, "je-sign", 2, { account: "rev", credit: "100" });
      }),
    ).rejects.toThrow(/sign contradicts/);
  });

  it("rejects overlapping fiscal periods in the same company", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, async (c) => {
        await c.query(
          `INSERT INTO ozeno.fiscal_periods (tenant_id, company_id, id, start_date, end_date, status)
           VALUES ($1, $2, 'Q2-2026', '2026-04-01', '2026-06-30', 'open')`,
          [ctx.tenantId, ctx.companyId],
        );
      }),
    ).rejects.toThrow(/exclusion/);
  });

  it("denies changing account type and company functional currency", async () => {
    const ctx = await seedCompany();
    await expect(scoped(ctx, (c) => c.query("UPDATE ozeno.accounts SET type = 'expense' WHERE id = 'cash'"))).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      scoped(ctx, (c) => c.query("UPDATE ozeno.companies SET functional_currency = 'EUR'")),
    ).rejects.toThrow(/permission denied/);
  });

  it("denies direct writes to number_counters", async () => {
    const ctx = await seedCompany();
    await expect(
      scoped(ctx, (c) =>
        c.query(
          "INSERT INTO ozeno.number_counters (tenant_id, company_id, series, last_value) VALUES ($1, $2, 'journal', 999)",
          [ctx.tenantId, ctx.companyId],
        ),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("rejects an audit event that skips a sequence number or carries the wrong prev_hash", async () => {
    const ctx = await seedCompany();
    await withCompanyTransaction(app, ctx, (db) => appendAuditRow(db, ctx, { entity: "t", recordId: "r", action: "seed", payload: {} }));
    const chain = await withCompanyTransaction(app, ctx, (db) => loadAuditChain(db, ctx));
    const head = chain[chain.length - 1]!;
    const insertAudit = (client: PoolClient, seq: number, prevHash: string): Promise<unknown> =>
      client.query(
        `INSERT INTO ozeno.audit_events
           (tenant_id, company_id, seq, format, entity, record_id, actor_type, actor_id, action, payload, payload_hash, prev_hash, hash, created_at)
         VALUES ($1, $2, $3, 2, 't', 'r', 'person', 'a', 'forged', '{}',
                 'sha256:' || encode(sha256('{}'), 'hex'), $4, 'sha256:y', now()::text)`,
        [ctx.tenantId, ctx.companyId, seq, prevHash],
      );
    await expect(scoped(ctx, (c) => insertAudit(c, head.seq + 2, head.hash))).rejects.toThrow(/does not extend the chain/);
    await expect(scoped(ctx, (c) => insertAudit(c, head.seq + 1, `sha256:${"1".repeat(64)}`))).rejects.toThrow(
      /does not extend the chain/,
    );
    expect(await countVisible(ctx, "audit_events")).toBe(SEEDED_EVENTS + 1);
  });
});

describe("I-FND-02 tenancy: unset scope, cross-tenant reads and writes, and role limits", () => {
  it("shows zero rows and refuses inserts without a scope", async () => {
    const ctx = await seedCompany();
    await postPair(ctx, "2026-03-10", 100n);
    const client = await app.connect();
    try {
      await client.query("BEGIN");
      expect((await client.query("SELECT count(*)::int AS n FROM ozeno.companies")).rows[0]).toEqual({ n: 0 });
      expect((await client.query("SELECT count(*)::int AS n FROM ozeno.journal_entries")).rows[0]).toEqual({ n: 0 });
      await expect(
        client.query(
          "INSERT INTO ozeno.companies (tenant_id, company_id, name, functional_currency, scale) VALUES ('t', 'c', 'x', 'USD', 2)",
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("refuses a blank tenant or company before touching the database", async () => {
    await expect(
      withCompanyTransaction(app, { tenantId: " ", companyId: "c" }, async () => undefined),
    ).rejects.toThrow(ScopeError);
  });

  it("hides tenant A's rows from tenant B", async () => {
    const a = await seedCompany();
    await withCompanyTransaction(app, a, (db) => createAccount(db, a, { id: "only-in-a", code: "9999", name: "A", type: "asset" }));
    await postPair(a, "2026-03-10", 100n);
    const b = await seedCompany();

    expect(await countVisible(b, "journal_entries")).toBe(0);
    expect(await countVisible(b, "journal_lines")).toBe(0);
    expect(await countVisible(b, "audit_events")).toBe(SEEDED_EVENTS);
    const bAccounts = await scoped(b, (c) => c.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno.accounts WHERE id = 'only-in-a'"));
    expect(bAccounts.rows[0]).toEqual({ n: 0 });
    const bEntries = await withCompanyTransaction(app, b, (db) => loadJournalEntries(db, b));
    expect(bEntries).toEqual([]);
  });

  it("cannot reference another company's account or party from its own entries", async () => {
    const a = await seedCompany();
    await withCompanyTransaction(app, a, async (db) => {
      await createAccount(db, a, { id: "only-in-a", code: "9998", name: "A", type: "asset" });
      await createParty(db, a, { id: "a-party", kind: "organization", name: "Party A" });
    });
    const b = await seedCompany();

    await expect(
      scoped(b, async (c) => {
        await insertEntry(c, b, "je-cross-account", "2026-03-10");
        await insertLine(c, b, "je-cross-account", 1, { account: "only-in-a", debit: "100" });
        await insertLine(c, b, "je-cross-account", 2, { account: "rev", credit: "100" });
      }),
    ).rejects.toThrow(/foreign key/);

    await expect(
      scoped(b, async (c) => {
        await insertEntry(c, b, "je-cross-party", "2026-03-10");
        await insertLine(c, b, "je-cross-party", 1, { account: "cash", debit: "100", party: "a-party" });
        await insertLine(c, b, "je-cross-party", 2, { account: "rev", credit: "100" });
      }),
    ).rejects.toThrow(/foreign key/);
  });

  it("gives the application role no superuser, bypass, or owner-only powers", async () => {
    const flags = await owner.query<{ rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>(
      "SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'ozeno_app'",
    );
    expect(flags.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false });

    const ownerName = (await owner.query<{ name: string }>("SELECT current_user AS name")).rows[0]!.name;
    const scope = await seedCompany();
    await expect(scoped(scope, (c) => c.query(`SET ROLE "${ownerName}"`))).rejects.toThrow(/permission denied/);
    await expect(scoped(scope, (c) => c.query("ALTER TABLE ozeno.companies NO FORCE ROW LEVEL SECURITY"))).rejects.toThrow(
      /must be owner/,
    );
    await expect(
      scoped(scope, (c) => c.query("ALTER TABLE ozeno.journal_entries DISABLE ROW LEVEL SECURITY")),
    ).rejects.toThrow(/must be owner/);
  });
});

const operationArb = fc.oneof(
  fc.record({
    kind: fc.constant<"post">("post"),
    dayOffset: fc.integer({ min: 0, max: 364 }),
    functionalMinor: fc.oneof(
      fc.bigInt({ min: 1n, max: 1_000_000n }),
      fc.constant(9999999999999999n),
      fc.bigInt({ min: 9_999_999_999_000_000n, max: 9999999999999999n }),
    ),
    foreign: fc.boolean(),
    foreignMinor: fc.bigInt({ min: 1n, max: 999_999_999_999n }),
    rateWhole: fc.integer({ min: 1, max: 99999 }),
    rateFraction: fc.bigInt({ min: 0n, max: 999_999_999_999n }),
  }),
  fc.record({
    kind: fc.constant<"reverse">("reverse"),
    pick: fc.nat({ max: 1000 }),
    dayOffset: fc.integer({ min: 0, max: 364 }),
  }),
);

interface ModelEntry {
  readonly id: string;
  readonly date: string;
  readonly lines: readonly { readonly accountId: string; readonly debit: bigint; readonly credit: bigint }[];
  readonly reversalOf: string | undefined;
  readonly reversedBy: string | undefined;
  readonly foreign: { readonly amount: bigint; readonly rate: string } | undefined;
}

describe("I-FND-03/04 ledger: random post and reverse sequences balance and load back exactly", () => {
  it("keeps the trial balance balanced and loads every entry back unchanged (25 runs: each run uses the database)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(operationArb, { minLength: 1, maxLength: 10 }), async (operations) => {
        const ctx = await seedCompany();
        const model = new Map<string, ModelEntry>();
        const originals: string[] = [];

        for (const operation of operations) {
          if (operation.kind === "post") {
            const date = addDays("2026-01-01", operation.dayOffset);
            const rate = `${operation.rateWhole}.${operation.rateFraction.toString().padStart(12, "0")}`;
            const foreign = operation.foreign ? { amount: operation.foreignMinor, rate } : undefined;
            const result = await withCompanyTransaction(app, ctx, (db) =>
              postEntry(db, ctx, {
                entryDate: date,
                sourceType: "prop",
                sourceId: randomUUID(),
                lines: [
                  {
                    accountId: "cash",
                    debit: usd(operation.functionalMinor),
                    credit: usd(0n),
                    ...(foreign === undefined ? {} : { foreign: { amount: eur(foreign.amount), rate: foreign.rate } }),
                  },
                  { accountId: "rev", debit: usd(0n), credit: usd(operation.functionalMinor) },
                ],
              }),
            );
            model.set(result.id, {
              id: result.id,
              date,
              lines: [
                { accountId: "cash", debit: operation.functionalMinor, credit: 0n },
                { accountId: "rev", debit: 0n, credit: operation.functionalMinor },
              ],
              reversalOf: undefined,
              reversedBy: undefined,
              foreign,
            });
            originals.push(result.id);
          } else {
            const candidates = originals.filter((id) => model.get(id)!.reversedBy === undefined);
            if (candidates.length === 0) {
              continue;
            }
            const target = model.get(candidates[operation.pick % candidates.length]!)!;
            const reversalDate = minDate(addDays(target.date, operation.dayOffset), "2026-12-31");
            const result = await reverse(ctx, target.id, reversalDate);
            model.set(target.id, { ...target, reversedBy: result.id });
            model.set(result.id, {
              id: result.id,
              date: reversalDate,
              lines: target.lines.map((line) => ({ accountId: line.accountId, debit: line.credit, credit: line.debit })),
              reversalOf: target.id,
              reversedBy: undefined,
              foreign: target.foreign === undefined ? undefined : { amount: -target.foreign.amount, rate: target.foreign.rate },
            });
          }
        }

        const loaded: readonly JournalEntry[] = await withCompanyTransaction(app, ctx, (db) => loadJournalEntries(db, ctx));
        expect(loaded.length).toBe(model.size);
        let totalDebit = 0n;
        let totalCredit = 0n;
        for (const entry of loaded) {
          const expected = model.get(entry.id);
          expect(expected).toBeDefined();
          expect(entry.entryDate).toBe(expected!.date);
          expect(entry.status).toBe(expected!.reversedBy === undefined ? "posted" : "reversed");
          expect(entry.reversalOfId).toBe(expected!.reversalOf);
          expect(entry.lines.map((line) => [line.accountId, line.debit.minorUnits, line.credit.minorUnits])).toEqual(
            expected!.lines.map((line) => [line.accountId, line.debit, line.credit]),
          );
          for (const line of entry.lines) {
            totalDebit += line.debit.minorUnits;
            totalCredit += line.credit.minorUnits;
          }
          const net = entry.lines.reduce((acc, line) => acc + line.debit.minorUnits - line.credit.minorUnits, 0n);
          expect(net).toBe(0n);
          if (expected!.foreign !== undefined) {
            const stored = await withCompanyTransaction(app, ctx, (db) => loadJournalLines(db, ctx, entry.id));
            expect(stored[0]!.currency).toBe("EUR");
            expect(normalizeDecimal(stored[0]!.amountCurrency)).toBe(
              normalizeDecimal(toDecimal(expected!.foreign.amount, 2)),
            );
            expect(normalizeDecimal(stored[0]!.fxRate)).toBe(normalizeDecimal(expected!.foreign.rate));
          }
        }
        expect(totalDebit).toBe(totalCredit);
      }),
      { numRuns: 25 },
    );
  });

  it("round-trips a foreign line whose 12-decimal rate and large amounts are stored exactly", async () => {
    const ctx = await seedCompany();
    const big = 9999999999999999n;
    const result = await withCompanyTransaction(app, ctx, (db) =>
      postEntry(db, ctx, {
        entryDate: "2026-06-30",
        sourceType: "test",
        sourceId: "fx-precision",
        lines: [
          { accountId: "cash", debit: usd(big), credit: usd(0n), foreign: { amount: eur(12345678901234n), rate: "15000.123456789012" } },
          { accountId: "rev", debit: usd(0n), credit: usd(big) },
        ],
      }),
    );
    const stored = await withCompanyTransaction(app, ctx, (db) => loadJournalLines(db, ctx, result.id));
    expect(normalizeDecimal(stored[0]!.debit)).toBe("99999999999999.99");
    expect(stored[0]!.fxRate).toBe("15000.123456789012");
    expect(normalizeDecimal(stored[0]!.amountCurrency)).toBe("123456789012.34");
    const [entry] = await withCompanyTransaction(app, ctx, (db) => loadJournalEntries(db, ctx, { from: "2026-06-30", to: "2026-06-30" }));
    expect(entry!.lines[0]!.debit.minorUnits).toBe(big);
  });

  it("rejects a stored amount with precision beyond the company scale instead of rounding it", () => {
    expect(toMinorUnits("12.30", 2)).toBe(1230n);
    expect(toMinorUnits("12.300000", 2)).toBe(1230n);
    expect(() => toMinorUnits("12.305", 2)).toThrow(InvalidMoneyError);
    expect(toDecimal(-1230n, 2)).toBe("-12.30");
    expect(toDecimal(7n, 0)).toBe("7");
  });

  it("rejects a non-functional Money amount on a debit or credit side", async () => {
    const ctx = await seedCompany();
    await expect(
      withCompanyTransaction(app, ctx, (db) =>
        postEntry(db, ctx, {
          entryDate: "2026-03-10",
          sourceType: "test",
          sourceId: "x",
          lines: [
            { accountId: "cash", debit: eur(100n), credit: usd(0n) },
            { accountId: "rev", debit: usd(0n), credit: usd(100n) },
          ],
        }),
      ),
    ).rejects.toThrow(CurrencyMismatchError);
  });
});

describe("I-FND-05/06 concurrency and atomicity", () => {
  it("20 concurrent postings all succeed and receive numbers exactly 1 through 20", async () => {
    const ctx = await seedCompany();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        withCompanyTransaction(app, ctx, (db) =>
          postEntry(db, ctx, {
            entryDate: "2026-03-10",
            sourceType: "concurrent",
            sourceId: `c-${index}`,
            lines: [
              { accountId: "cash", debit: usd(100n + BigInt(index)), credit: usd(0n) },
              { accountId: "rev", debit: usd(0n), credit: usd(100n + BigInt(index)) },
            ],
          }),
        ),
      ),
    );
    expect(sortBigint(results.map((r) => r.number))).toEqual(Array.from({ length: 20 }, (_, i) => BigInt(i + 1)));
    expect(await countOwner(ctx, "journal_entries")).toBe(20);
  });

  it("a command that throws after posting leaves no entry, no audit row and no number gap", async () => {
    const ctx = await seedCompany();
    await expect(
      withCompanyTransaction(app, ctx, async (db) => {
        await postEntry(db, ctx, {
          entryDate: "2026-03-10",
          sourceType: "failing",
          sourceId: "f-1",
          lines: [
            { accountId: "cash", debit: usd(100n), credit: usd(0n) },
            { accountId: "rev", debit: usd(0n), credit: usd(100n) },
          ],
        });
        await appendAuditRow(db, ctx, { entity: "journal", recordId: "f-1", action: "post", payload: {} });
        throw new Error("command failed after posting");
      }),
    ).rejects.toThrow(/command failed after posting/);

    expect(await countOwner(ctx, "journal_entries")).toBe(0);
    expect(await countOwner(ctx, "journal_lines")).toBe(0);
    expect(await countOwner(ctx, "audit_events")).toBe(SEEDED_EVENTS);
    const next = await postPair(ctx, "2026-03-10", 100n);
    expect(next.number).toBe(1n);
  });

  it("a post that commits before the period close is kept; a close that commits first rejects the post", async () => {
    const ctx = await seedCompany();
    await withCompanyTransaction(app, ctx, (db) => createFiscalPeriod(db, ctx, { id: "FY2027", startDate: "2027-01-01", endDate: "2027-12-31" }));

    const postClient = await app.connect();
    await postClient.query("BEGIN");
    await postClient.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)", [
      ctx.tenantId,
      ctx.companyId,
    ]);
    await insertBalancedPair(postClient, ctx, "je-before-close", "2027-03-10", "100");
    const closing = withCompanyTransaction(app, ctx, (db) => closeFiscalPeriod(db, ctx, "FY2027"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await postClient.query("COMMIT");
    postClient.release();
    await closing;
    expect(await countOwner(ctx, "journal_entries")).toBe(1);

    const closeClient = await app.connect();
    await closeClient.query("BEGIN");
    await closeClient.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)", [
      ctx.tenantId,
      ctx.companyId,
    ]);
    await withCompanyTransaction(app, ctx, (db) => createFiscalPeriod(db, ctx, { id: "FY2028", startDate: "2028-01-01", endDate: "2028-12-31" }));
    await closeClient.query("UPDATE ozeno.fiscal_periods SET status = 'closed' WHERE id = 'FY2028'");
    const latePost = app.connect().then(async (client) => {
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)", [
          ctx.tenantId,
          ctx.companyId,
        ]);
        await insertBalancedPair(client, ctx, "je-after-close", "2028-03-10", "100");
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await closeClient.query("COMMIT");
    closeClient.release();
    await expect(latePost).rejects.toThrow(/No open fiscal period/);
    expect(await countOwner(ctx, "journal_entries")).toBe(1);
  });
});

describe("audit chain", () => {
  it("appends hash-chained rows that verify against the kernel chain check", async () => {
    const ctx = await seedCompany();
    await withCompanyTransaction(app, ctx, (db) => appendAuditRow(db, ctx, { entity: "journal", recordId: "a", action: "post", payload: { n: 1 } }));
    await withCompanyTransaction(app, ctx, (db) => appendAuditRow(db, ctx, { entity: "journal", recordId: "b", action: "post", payload: { n: 2 } }));
    const chain = await withCompanyTransaction(app, ctx, (db) => loadAuditChain(db, ctx));
    expect(chain.slice(SEEDED_EVENTS).map((event) => [event.seq, event.payload])).toEqual([[6, '{"n":1}'], [7, '{"n":2}']]);
    expect(verifyAuditChain(chain)).toBe(true);
  });
});

describe("migrations", () => {
  it("is idempotent: a rerun applies nothing and records one row", async () => {
    const result = await migrateDatabase(owner, { appPassword: appPassword });
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual(["0001_foundation.sql", "0002_subledger.sql", "0003_operations.sql", "0004_drop_legacy.sql", "0005_identity.sql", "0006_hardening.sql", "0007_proposals.sql", "0008_setup.sql", "0009_orders.sql", "0010_deliveries.sql", "0011_void_date.sql", "0012_paging.sql", "0013_cash_accounts.sql", "0014_reorder_rule_per_product.sql", "0015_invoice_discount.sql", "0016_trail.sql", "0017_invoice_order.sql", "0018_demo_site.sql", "0019_sign_in_limits.sql", "0020_company_list.sql", "0021_push_subscriptions.sql", "0022_sign_in_cleanup.sql"]);
    const rows = await owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.schema_migrations");
    expect(rows.rows[0]?.n).toBe("22");
  });

  it("leaves every table counted, so the first reads after a large load are planned on facts", async () => {
    // -1 is what PostgreSQL holds for a table it has never counted.
    const counted = async () => (await owner.query<{ n: number }>("SELECT reltuples::float8 AS n FROM pg_class WHERE oid = 'ozeno.parties'::regclass")).rows[0]!.n;
    await owner.query("CREATE TABLE ozeno.never_counted (id int)");
    await owner.query("INSERT INTO ozeno.never_counted SELECT generate_series(1, 300)");
    const fresh = async () => (await owner.query<{ n: number }>("SELECT reltuples::float8 AS n FROM pg_class WHERE oid = 'ozeno.never_counted'::regclass")).rows[0]!.n;
    try {
      expect(await fresh()).toBe(-1);
      await migrateDatabase(owner, { appPassword: appPassword });
      expect(await fresh()).toBe(300);
      expect(await counted()).toBeGreaterThanOrEqual(0);
      // A refresh that fails says why and throws nothing, so a start never stops for it.
      expect(await refreshStatistics({ query: () => Promise.reject(new Error("canceling statement due to statement timeout")) })).toBe("canceling statement due to statement timeout");
      expect(await refreshStatistics(owner)).toBeUndefined();
    } finally {
      await owner.query("DROP TABLE ozeno.never_counted");
    }
  });

  it("throws when an applied migration's checksum has changed", async () => {
    const original = await owner.query<{ checksum: string }>(
      "SELECT checksum FROM ozeno.schema_migrations WHERE name = '0001_foundation.sql'",
    );
    const originalChecksum = original.rows[0]!.checksum;
    await owner.query("UPDATE ozeno.schema_migrations SET checksum = 'sha256:tampered' WHERE name = '0001_foundation.sql'");
    try {
      await expect(migrateDatabase(owner)).rejects.toThrow(/changed after it was applied/);
    } finally {
      await owner.query("UPDATE ozeno.schema_migrations SET checksum = $1 WHERE name = '0001_foundation.sql'", [originalChecksum]);
    }
  });

  it("migrates as a non-superuser owner that has CREATEROLE and owns the database", async () => {
    const probeRole = `ozeno_owner_${randomBytes(4).toString("hex")}`;
    const probeDb = `ozeno_probe_${randomBytes(4).toString("hex")}`;
    const probePassword = randomBytes(12).toString("hex");
    const adminClient = await admin.connect();
    try {
      await adminClient.query(`CREATE ROLE "${probeRole}" LOGIN CREATEROLE NOSUPERUSER PASSWORD ${adminClient.escapeLiteral(probePassword)}`);
      await adminClient.query(`CREATE DATABASE "${probeDb}" OWNER "${probeRole}"`);
    } finally {
      adminClient.release();
    }
    const probeUrl = new URL(databaseUrl);
    probeUrl.username = probeRole;
    probeUrl.password = probePassword;
    probeUrl.pathname = `/${probeDb}`;
    const probe = new Pool({ connectionString: probeUrl.toString(), max: 2 });
    try {
      const result = await migrateDatabase(probe);
      expect(result.applied).toEqual(["0001_foundation.sql", "0002_subledger.sql", "0003_operations.sql", "0004_drop_legacy.sql", "0005_identity.sql", "0006_hardening.sql", "0007_proposals.sql", "0008_setup.sql", "0009_orders.sql", "0010_deliveries.sql", "0011_void_date.sql", "0012_paging.sql", "0013_cash_accounts.sql", "0014_reorder_rule_per_product.sql", "0015_invoice_discount.sql", "0016_trail.sql", "0017_invoice_order.sql", "0018_demo_site.sql", "0019_sign_in_limits.sql", "0020_company_list.sql", "0021_push_subscriptions.sql", "0022_sign_in_cleanup.sql"]);
      const check = await probe.query<{ rolsuper: boolean }>("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
      expect(check.rows[0]?.rolsuper).toBe(false);
    } finally {
      await probe.end();
      await dropDatabase(probeDb);
      await admin.query(`DROP ROLE IF EXISTS "${probeRole}"`);
    }
  });
});

beforeAll(async () => {
  const adminUrl = new URL(databaseUrl);
  dbName = `ozeno_foundation_${randomBytes(6).toString("hex")}`;
  admin = new Pool({ connectionString: adminUrl.toString(), max: 4 });
  await admin.query(`CREATE DATABASE "${dbName}"`);

  const ownerUrl = new URL(adminUrl);
  ownerUrl.pathname = `/${dbName}`;
  owner = new Pool({ connectionString: ownerUrl.toString(), max: 4 });
  appPassword = randomBytes(24).toString("hex");
  await migrateDatabase(owner, { appPassword });

  const appUrl = new URL(ownerUrl);
  appUrl.username = "ozeno_app";
  appUrl.password = appPassword;
  app = new Pool({ connectionString: appUrl.toString(), max: 10 });
}, 60_000);

afterAll(async () => {
  await app?.end();
  await owner?.end();
  if (admin !== undefined) {
    await dropDatabase(dbName);
    await admin.end();
  }
});

describe("I-FND-01 closed periods, party hierarchy and numbering stay protected", () => {
  const run = (ctx: SecurityContext, sql: string) =>
    scoped(ctx, async (c) => {
      await c.query(sql);
    });

  it("refuses to reopen a closed period", async () => {
    const ctx = await seedCompany();
    await run(ctx, "UPDATE ozeno.fiscal_periods SET status = 'closed'");
    await expect(run(ctx, "UPDATE ozeno.fiscal_periods SET status = 'open'")).rejects.toThrow(/cannot be reopened/);
  });

  it("refuses a party cycle of any length", async () => {
    const ctx = await seedCompany();
    for (const [id, parent] of [["pa", null], ["pb", "pa"], ["pc", "pb"]]) {
      await run(
        ctx,
        `INSERT INTO ozeno.parties (tenant_id, company_id, id, kind, name, parent_party_id)
         VALUES ('${ctx.tenantId}', '${ctx.companyId}', '${id}', 'organization', '${id}', ${parent ? `'${parent}'` : "NULL"})`,
      );
    }
    await expect(run(ctx, "UPDATE ozeno.parties SET parent_party_id = 'pc' WHERE id = 'pa'")).rejects.toThrow(
      /cannot descend from itself/,
    );
  });

  it("does not let the app burn journal numbers", async () => {
    const ctx = await seedCompany();
    await expect(run(ctx, "SELECT ozeno.next_number('journal')")).rejects.toThrow(/permission denied/);
  });
});

describe("serialization failures raised inside a Drizzle query", () => {
  const fail = sql`DO $$ BEGIN RAISE EXCEPTION 'simulated' USING ERRCODE = '40001'; END $$`;

  it("re-runs the whole transaction", async () => {
    let attempts = 0;
    const result = await withCompanyTransaction(app, newScope(), async (db) => {
      attempts += 1;
      if (attempts === 1) {
        await db.execute(fail);
      }
      return "committed";
    });
    expect([result, attempts]).toEqual(["committed", 2]);
  });

  it("gives up after the retry limit", async () => {
    let attempts = 0;
    await expect(
      withCompanyTransaction(app, newScope(), async (db) => {
        attempts += 1;
        await db.execute(fail);
      }),
    ).rejects.toThrow();
    expect(attempts).toBe(6);
  });
});
