import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { SecurityContext } from "../index.js";
import * as schema from "./schema.js";
import { connect, requireScope, type OzenoDb } from "./tx.js";

/**
 * One read-only snapshot of a company. Not exported from the package, because it checks no permission:
 * use authorizedRead.
 */
export async function withCompanyRead<T>(
  pool: Pool,
  ctx: Pick<SecurityContext, "tenantId" | "companyId">,
  fn: (db: OzenoDb) => Promise<T>,
): Promise<T> {
  const scope = requireScope(ctx);
  const client = await connect(pool);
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
