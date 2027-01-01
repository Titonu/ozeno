import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { z } from "zod";
import { PermissionDeniedError } from "../index.js";
import { appendAuditRow } from "./audit.js";
import * as schema from "./schema.js";
import { getCompany } from "./masters.js";
import type { AuthorizedContext, Permission } from "./permissions.js";
import { connect, requireScope, withCompanyTransaction, type OzenoDb } from "./tx.js";

export interface CommandDefinition<I, R> {
  readonly name: string;
  /** Every listed permission must be held. A command cannot be defined without declaring them. */
  readonly permissions: readonly Permission[];
  readonly input: z.ZodType<I, z.ZodTypeDef, unknown>;
  run(db: OzenoDb, ctx: AuthorizedContext, input: I): Promise<R>;
}

export function defineCommand<I, R>(definition: CommandDefinition<I, R>): CommandDefinition<I, R> {
  if (definition.permissions.length === 0) {
    throw new Error(`Command "${definition.name}" must declare at least one permission`);
  }
  return Object.freeze({ ...definition, permissions: Object.freeze([...definition.permissions]) });
}

/** Default deny: `all` needs every permission, `any` needs at least one. */
export function assertPermitted(
  ctx: AuthorizedContext,
  required: readonly Permission[],
  mode: "all" | "any" = "all",
): void {
  const held = mode === "all" ? required.every((p) => ctx.permissions.has(p)) : required.some((p) => ctx.permissions.has(p));
  if (!held) {
    throw new PermissionDeniedError(`Requires ${mode === "all" ? "all" : "one"} of: ${required.join(", ")}`);
  }
}

/**
 * Checks permissions first (no database work, no input validation), then validates the input and runs
 * the command in one SERIALIZABLE company transaction that first requires the company to be provisioned
 * (WorkspaceNotFoundError otherwise). Every command that commits leaves one audit event with its name
 * and input. A thrown error rolls back every write the command made, and the event with them.
 */
export async function executeCommand<I, R>(
  pool: Pool,
  ctx: AuthorizedContext,
  command: CommandDefinition<I, R>,
  rawInput: unknown,
): Promise<R> {
  assertPermitted(ctx, command.permissions, "all");
  const input = command.input.parse(rawInput);
  return withCompanyTransaction(pool, ctx, async (db) => {
    await getCompany(db, ctx);
    const result = await command.run(db, ctx, input);
    await appendAuditRow(db, ctx, {
      entity: "command",
      recordId: command.name,
      action: "run",
      payload: { command: command.name, input },
    });
    return result;
  });
}

/**
 * Scoped read-only snapshot: REPEATABLE READ, READ ONLY, no advisory lock. Any write inside `fn`
 * fails at the database. Permissions are checked before the snapshot opens.
 */
export async function authorizedRead<T>(
  pool: Pool,
  ctx: AuthorizedContext,
  required: readonly Permission[],
  mode: "all" | "any",
  fn: (db: OzenoDb) => Promise<T>,
): Promise<T> {
  assertPermitted(ctx, required, mode);
  return withCompanyRead(pool, ctx, fn);
}

async function withCompanyRead<T>(
  pool: Pool,
  ctx: Pick<AuthorizedContext, "tenantId" | "companyId">,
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
