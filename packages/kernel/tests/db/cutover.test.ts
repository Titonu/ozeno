import { randomBytes } from "node:crypto";
import { env } from "node:process";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../src/db/index.js";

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
