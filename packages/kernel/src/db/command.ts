import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { z } from "zod";
import type { SecurityContext } from "../index.js";
import * as schema from "./schema.js";
import { getCompany } from "./masters.js";
import { requireScope, withCompanyTransaction, type OzenoDb } from "./tx.js";

export interface CommandDefinition<I, R> {
  readonly name: string;
  readonly input: z.ZodType<I, z.ZodTypeDef, unknown>;
  run(db: OzenoDb, ctx: SecurityContext, input: I): Promise<R>;
}

export function defineCommand<I, R>(definition: CommandDefinition<I, R>): CommandDefinition<I, R> {
  return Object.freeze({ ...definition });
}

/**
 * Validates the raw input first (no database work on bad input), then runs the command in one
 * SERIALIZABLE company transaction that first requires the company to be provisioned
 * (WorkspaceNotFoundError otherwise). A thrown error rolls back every write the command made.
 */
export async function executeCommand<I, R>(
  pool: Pool,
  ctx: SecurityContext,
  command: CommandDefinition<I, R>,
  rawInput: unknown,
): Promise<R> {
  const input = command.input.parse(rawInput);
  return withCompanyTransaction(pool, ctx, async (db) => {
    await getCompany(db, ctx);
    return command.run(db, ctx, input);
  });
}

/**
 * Scoped read-only snapshot: REPEATABLE READ, READ ONLY, no advisory lock. Any write inside `fn`
 * fails at the database.
 */
export async function withCompanyRead<T>(
  pool: Pool,
  ctx: Pick<SecurityContext, "tenantId" | "companyId">,
  fn: (db: OzenoDb) => Promise<T>,
): Promise<T> {
  const scope = requireScope(ctx);
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)", [
      scope.tenantId,
      scope.companyId,
    ]);
    const result = await fn(drizzle(client, { schema }));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
