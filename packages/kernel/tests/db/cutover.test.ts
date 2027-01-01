import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { env } from "node:process";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../../src/index.js";
import { createAccount, loadAuditChain, migrateDatabase, withCompanyTransaction } from "../../src/db/index.js";

const LEGACY_TABLES = [
  "kernel_journal_entries",
  "kernel_journal_lines",
  "kernel_agent_proposals",
  "kernel_records",
  "workspace_snapshots",
] as const;

let admin: Pool;
let owner: Pool;
let dbName: string;

beforeAll(async () => {
  const databaseUrl = env["DATABASE_URL"];
  if (databaseUrl === undefined) {
    throw new Error("DATABASE_URL is required for the cutover test (superuser URL for a scratch database)");
  }
  const adminUrl = new URL(databaseUrl);
  dbName = `ozeno_cutover_${randomBytes(6).toString("hex")}`;
  admin = new Pool({ connectionString: adminUrl.toString(), max: 2 });
  await admin.query(`CREATE DATABASE "${dbName}"`);
  const ownerUrl = new URL(adminUrl);
  ownerUrl.pathname = `/${dbName}`;
  owner = new Pool({ connectionString: ownerUrl.toString(), max: 2 });
  for (const table of LEGACY_TABLES) {
    await owner.query(`CREATE TABLE public.${table} (id text PRIMARY KEY)`);
    await owner.query(`INSERT INTO public.${table} (id) VALUES ('pre-cutover-row')`);
  }
}, 120_000);

afterAll(async () => {
  await owner?.end();
  if (admin !== undefined) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const open = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [dbName]);
      if (open.rowCount === 0) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.end();
  }
}, 120_000);

describe("0004_drop_legacy: the pre-foundation tables are removed by migration, not by hand", () => {
  it("drops the legacy public tables that exist before migrations run and keeps the ozeno schema", async () => {
    const result = await migrateDatabase(owner);
    expect(result.applied).toContain("0004_drop_legacy.sql");

    const remaining = await owner.query<{ name: string | null }>(
      `SELECT to_regclass('public.' || t) AS name FROM unnest($1::text[]) AS t`,
      [[...LEGACY_TABLES]],
    );
    expect(remaining.rows.map((row) => row.name)).toEqual(LEGACY_TABLES.map(() => null));

    const ledger = await owner.query<{ present: boolean }>("SELECT to_regclass('ozeno.journal_entries') IS NOT NULL AS present");
    expect(ledger.rows[0]?.present).toBe(true);
  });

  it("is a no-op when the legacy tables are already absent (rerun and fresh databases)", async () => {
    const rerun = await migrateDatabase(owner);
    expect(rerun.applied).toEqual([]);
    const legacy = await owner.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [[...LEGACY_TABLES]],
    );
    expect(legacy.rows[0]?.n).toBe("0");
  });
});

describe("0006_hardening: a database with old audit events keeps them valid", () => {
  it("applies over existing events, which still verify together with new ones", async () => {
    // Its own database: the events must exist before 0006 runs.
    const name = `ozeno_upgrade_${randomBytes(6).toString("hex")}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = new URL(env["DATABASE_URL"] ?? "");
    url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: url.toString(), max: 2 });
    try {
      await pool.query("CREATE SCHEMA ozeno");
      await pool.query("CREATE TABLE ozeno.schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
      const dir = new URL("../../migrations/", import.meta.url);
      const files = (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort();
      for (const file of files.filter((candidate) => candidate < "0006")) {
        await pool.query(await readFile(new URL(file, dir), "utf8"));
      }
      await pool.query("INSERT INTO ozeno.companies (tenant_id, company_id, name, functional_currency, scale) VALUES ('t', 'c', 'Old Co', 'USD', 2)");
      await pool.query(
        `INSERT INTO ozeno.audit_events (tenant_id, company_id, seq, entity, record_id, actor_id, action, payload_hash, prev_hash, hash, created_at)
         VALUES ('t', 'c', 1, 'invoice', 'inv-1', 'user-1', 'create', 'sha256:aaa', $1, $2, '2026-12-31T00:00:00.000Z')`,
        [`sha256:${"0".repeat(64)}`, "sha256:42f9239cf5f6b7c5b4aef779bb87dd13908acf842001131fd558ad82e37f9004"],
      );
      await pool.query(await readFile(new URL("0006_hardening.sql", dir), "utf8"));

      const ctx = { tenantId: "t", companyId: "c", actorType: "human", actorId: "user-1", grantedPermissions: new Map() } as const;
      await withCompanyTransaction(pool, ctx, (db) => createAccount(db, ctx, { id: "cash", code: "1000", name: "Cash", type: "asset" }));
      const chain = await withCompanyTransaction(pool, ctx, (db) => loadAuditChain(db, ctx));
      expect(chain.map((event) => event.format)).toEqual([1, 2]);
      expect(verifyAuditChain(chain)).toBe(true);
    } finally {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  }, 60_000);
});
