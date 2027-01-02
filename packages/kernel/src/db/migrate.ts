import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const MIGRATION_LOCK_KEY = "ozeno:migrations";

export interface MigrateOptions {
  /** Sets the password of `ozeno_app` (and enables LOGIN) once migrations are applied. */
  readonly appPassword?: string;
}

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
  /** Why the statistics could not be refreshed. The migrations stand all the same. */
  readonly statisticsError?: string;
}

function checksumOf(sql: string): string {
  return `sha256:${createHash("sha256").update(sql).digest("hex")}`;
}

/**
 * Applies `migrations/*.sql` in name order as the owner. Each file runs in its own transaction and
 * is recorded in `ozeno.schema_migrations`, which the application role cannot read.
 */
export async function migrateDatabase(ownerPool: Pool, options: MigrateOptions = {}): Promise<MigrationResult> {
  const client = await ownerPool.connect();
  let releaseError: Error | undefined;
  const applied: string[] = [];
  const skipped: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [MIGRATION_LOCK_KEY]);
    await client.query("CREATE SCHEMA IF NOT EXISTS ozeno");
    await client.query(`
      CREATE TABLE IF NOT EXISTS ozeno.schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const recorded = new Map(
      (await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM ozeno.schema_migrations"))
        .rows.map((row) => [row.name, row.checksum] as const),
    );
    const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();

    for (const name of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, name), "utf8");
      const checksum = checksumOf(sql);
      const previous = recorded.get(name);
      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new Error(`Migration ${name} changed after it was applied`);
        }
        skipped.push(name);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO ozeno.schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
      applied.push(name);
    }

    if (options.appPassword !== undefined) {
      await client.query(`ALTER ROLE ozeno_app LOGIN PASSWORD ${client.escapeLiteral(options.appPassword)}`);
    }
    const statisticsError = await refreshStatistics(client);
    return { applied, skipped, ...(statisticsError === undefined ? {} : { statisticsError }) };
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [MIGRATION_LOCK_KEY]);
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error(String(error));
    }
    client.release(releaseError);
  }
}

/**
 * Has PostgreSQL count and sample every table, so that it plans the first reads well. Without this it guesses
 * until its own background pass comes round, and a guess can read a whole table for each row of a page. That
 * matters right after a restore or another large load, and this step runs at every start. A table the login
 * may not analyze is skipped with a notice, not an error. Returns why it failed, if it did: it never throws.
 */
export async function refreshStatistics(owner: { query(sql: string): Promise<unknown> }): Promise<string | undefined> {
  try {
    await owner.query("ANALYZE");
    return undefined;
  } catch (error) {
    // Statistics only make reads faster. A start or a finished load must not fail for want of them, and
    // PostgreSQL gathers them by itself a little later.
    return error instanceof Error ? error.message : String(error);
  }
}

/** Migration files this build ships that the database has not applied. Works as ozeno_app. */
export async function pendingMigrations(appPool: Pool): Promise<readonly string[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const known = await appPool.query<{ present: boolean }>(
    "SELECT to_regprocedure('ozeno_auth.applied_migrations()') IS NOT NULL AS present",
  );
  if (known.rows[0]?.present !== true) {
    return files;
  }
  const rows = await appPool.query<{ name: string }>("SELECT name FROM ozeno_auth.applied_migrations() AS t(name)");
  const applied = new Set(rows.rows.map((row) => row.name));
  return files.filter((name) => !applied.has(name));
}
