/**
 * Fresh-database harness for PostgreSQL tests. Exported as `@ozeno/kernel/db/testing`; never imported by
 * the main kernel or `./db` entry points.
 */

import { randomBytes } from "node:crypto";
import { env } from "node:process";
import { Pool, type PoolClient } from "pg";
import type { SecurityContext } from "../index.js";
import { migrateDatabase } from "./migrate.js";
import { withCompanyTransaction, type OzenoDb } from "./tx.js";

export interface TestDatabase {
  readonly admin: Pool;
  readonly owner: Pool;
  readonly app: Pool;
  readonly dbName: string;
}

/** Creates a fresh database, migrates it as the owner and returns a pool that logs in as ozeno_app. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const databaseUrl = env["DATABASE_URL"];
  if (databaseUrl === undefined) {
    throw new Error("DATABASE_URL is required for PostgreSQL tests (superuser URL for a scratch database)");
  }
  const adminUrl = new URL(databaseUrl);
  const dbName = `ozeno_test_${randomBytes(6).toString("hex")}`;
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 4 });
  await admin.query(`CREATE DATABASE "${dbName}"`);

  const ownerUrl = new URL(adminUrl);
  ownerUrl.pathname = `/${dbName}`;
  const owner = new Pool({ connectionString: ownerUrl.toString(), max: 4 });
  // The password is cluster-wide state for ozeno_app: suites run one package at a time (root test:pg).
  const appPassword = randomBytes(24).toString("hex");
  await migrateDatabase(owner, { appPassword });

  const appUrl = new URL(ownerUrl);
  appUrl.username = "ozeno_app";
  appUrl.password = appPassword;
  const app = new Pool({ connectionString: appUrl.toString(), max: 10 });
  return { admin, owner, app, dbName };
}

/** pool.end() resolves before server backends exit; a forced drop earlier killed live sockets. */
export async function disposeTestDatabase(test: TestDatabase): Promise<void> {
  await test.app.end();
  await test.owner.end();
  for (let attempt = 0; attempt < 200; attempt++) {
    const open = await test.admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [test.dbName]);
    if (open.rowCount === 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await test.admin.query(`DROP DATABASE IF EXISTS "${test.dbName}" WITH (FORCE)`);
  await test.admin.end();
}

export function scopeOf(ctx: Pick<SecurityContext, "tenantId" | "companyId">): Pick<SecurityContext, "tenantId" | "companyId"> {
  return { tenantId: ctx.tenantId, companyId: ctx.companyId };
}

/** Runs a command as the application role, inside its own SERIALIZABLE company transaction. */
export function tx<T>(test: TestDatabase, ctx: SecurityContext, fn: (db: OzenoDb) => Promise<T>): Promise<T> {
  return withCompanyTransaction(test.app, ctx, fn);
}

/** Runs raw SQL as the application role inside a transaction scoped to `ctx`. */
export async function rawTx<T>(test: TestDatabase, ctx: Pick<SecurityContext, "tenantId" | "companyId">, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await test.app.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)", [
      ctx.tenantId,
      ctx.companyId,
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

/** Raw SQL as the owner (bypasses RLS for superuser owners; triggers still apply). */
export async function ownerQuery<T = Record<string, unknown>>(test: TestDatabase, sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return (await test.owner.query(sql, [...params])).rows as T[];
}
