import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";
import type { SecurityContext } from "../index.js";
import { sqlstateOf } from "./errors.js";
import { ServerBusyError, writeQueueOf } from "./queue.js";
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
const LOCK_TIMEOUT = "55P03";
const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set(["40001", "40P01"]);

export function requireScope(ctx: Pick<SecurityContext, "tenantId" | "companyId">): {
  readonly tenantId: string;
  readonly companyId: string;
} {
  if (ctx.tenantId.trim().length === 0 || ctx.companyId.trim().length === 0) {
    throw new ScopeError();
  }
  return { tenantId: ctx.tenantId, companyId: ctx.companyId };
}

/** A connection that cannot be had means no transaction began: always safe to retry. */
export async function connect(pool: Pool): Promise<PoolClient> {
  try {
    return await pool.connect();
  } catch (error) {
    throw new ServerBusyError("The database is not available right now; nothing was changed. Try again shortly", { cause: error });
  }
}

const LOCK_KEY_SQL = "hashtextextended($1, 0)";

/**
 * Runs `fn` as one SERIALIZABLE transaction scoped to `(tenantId, companyId)`, after waiting its turn in
 * the company's write queue (ServerBusyError when the queue is full or the wait is too long).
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
  return writeQueueOf(pool).run(lockKey, (deadline) => runLocked(pool, scope, lockKey, deadline, fn));
}

/** Another server process may hold the lock. Gives up at `deadline`, which includes the time queued. */
async function lockCompany(client: PoolClient, lockKey: string, deadline: number): Promise<void> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new ServerBusyError();
  }
  await client.query("SELECT set_config('lock_timeout', $1, false)", [`${remaining}ms`]);
  try {
    await client.query(`SELECT pg_advisory_lock(${LOCK_KEY_SQL})`, [lockKey]);
  } catch (error) {
    throw sqlstateOf(error) === LOCK_TIMEOUT ? new ServerBusyError() : error;
  } finally {
    // Back to the limit the connection was opened with. A lost connection is discarded by the caller.
    await client.query("RESET lock_timeout").catch(() => undefined);
  }
}

async function runLocked<T>(
  pool: Pool,
  scope: Pick<SecurityContext, "tenantId" | "companyId">,
  lockKey: string,
  deadline: number,
  fn: (db: OzenoDb) => Promise<T>,
): Promise<T> {
  const client = await connect(pool);
  let releaseError: Error | undefined;
  try {
    await lockCompany(client, lockKey, deadline);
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
