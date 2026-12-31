import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { SecurityContext } from "../index.js";
import * as schema from "./schema.js";

export type OzenoDb = NodePgDatabase<typeof schema>;

export class ScopeError extends Error {
  constructor(message = "Tenant and company identifiers must be non-empty") {
    super(message);
    this.name = "ScopeError";
  }
}

/** Retries after the first attempt; each retry re-runs the whole command. */
const MAX_RETRIES = 5;
const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set(["40001", "40P01"]);

function sqlstateOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

export function requireScope(ctx: Pick<SecurityContext, "tenantId" | "companyId">): {
  readonly tenantId: string;
  readonly companyId: string;
} {
  if (ctx.tenantId.trim().length === 0 || ctx.companyId.trim().length === 0) {
    throw new ScopeError();
  }
  return { tenantId: ctx.tenantId, companyId: ctx.companyId };
}

const LOCK_KEY_SQL = "hashtextextended($1, 0)";

/**
 * Runs `fn` as one SERIALIZABLE transaction scoped to `(tenantId, companyId)`.
 * A session advisory lock on the company is taken before BEGIN, so the snapshot is taken after
 * the lock. Serialization failures re-run the whole function.
 */
export async function withCompanyTransaction<T>(
  pool: Pool,
  ctx: Pick<SecurityContext, "tenantId" | "companyId">,
  fn: (db: OzenoDb) => Promise<T>,
): Promise<T> {
  const scope = requireScope(ctx);
  const lockKey = JSON.stringify([scope.tenantId, scope.companyId]);
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query(`SELECT pg_advisory_lock(${LOCK_KEY_SQL})`, [lockKey]);
    for (let attempt = 0; ; attempt++) {
      try {
        await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
        await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)", [
          scope.tenantId,
          scope.companyId,
        ]);
        const result = await fn(drizzle(client, { schema }));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        const retryable = sqlstateOf(error);
        if (attempt < MAX_RETRIES && retryable !== undefined && RETRYABLE_SQLSTATES.has(retryable)) {
          continue;
        }
        throw error;
      }
    }
  } finally {
    try {
      await client.query(`SELECT pg_advisory_unlock(${LOCK_KEY_SQL})`, [lockKey]);
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error(String(error));
    }
    client.release(releaseError);
  }
}
