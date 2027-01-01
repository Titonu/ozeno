import type { Pool } from "pg";
import type { z } from "zod";
import { PermissionDeniedError } from "../index.js";
import { appendAuditRow } from "./audit.js";
import { getCompany } from "./masters.js";
import type { AuthorizedContext, Permission } from "./permissions.js";
import { withCompanyRead } from "./read.js";
import { withCompanyTransaction, type OzenoDb } from "./tx.js";

export interface CommandDefinition<I, R> {
  readonly name: string;
  /** Every listed permission must be held. A command cannot be defined without declaring them. */
  readonly permissions: readonly Permission[];
  readonly input: z.ZodType<I, unknown>;
  /**
   * Input fields that hold personal details. The audit log can never be edited, so it records that they
   * were set and not their values.
   */
  readonly privateFields?: readonly string[];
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
 * Runs a command with validated input inside a company transaction, and adds its audit event. The
 * caller has checked the permissions.
 */
export async function runCommand<I, R>(db: OzenoDb, ctx: AuthorizedContext, command: CommandDefinition<I, R>, input: I): Promise<R> {
  await getCompany(db, ctx);
  const result = await command.run(db, ctx, input);
  await appendAuditRow(db, ctx, {
    entity: "command",
    recordId: command.name,
    action: "run",
    payload: { command: command.name, ...loggedInput(input, command.privateFields) },
  });
  return result;
}

function loggedInput(input: unknown, privateFields: readonly string[] = []): { readonly input: unknown; readonly privateFields?: readonly string[] } {
  if (privateFields.length === 0) {
    return { input };
  }
  const entries = Object.entries(input as Record<string, unknown>).filter(([, value]) => value !== undefined);
  return {
    input: Object.fromEntries(entries.filter(([field]) => !privateFields.includes(field))),
    privateFields: entries.map(([field]) => field).filter((field) => privateFields.includes(field)).sort(),
  };
}

/**
 * Checks permissions first (no database work, no input validation), then validates the input and runs
 * the command in one SERIALIZABLE company transaction that first requires the company to be provisioned
 * (WorkspaceNotFoundError otherwise). Every command that commits leaves one audit event with its name
 * and input, private fields without their values. A thrown error rolls back every write the command made, and the event with them.
 * An agent is always refused: it can only propose (proposals.ts).
 */
export async function executeCommand<I, R>(
  pool: Pool,
  ctx: AuthorizedContext,
  command: CommandDefinition<I, R>,
  rawInput: unknown,
): Promise<R> {
  if (ctx.actorType === "agent") {
    throw new PermissionDeniedError("An agent can only propose an action");
  }
  assertPermitted(ctx, command.permissions, "all");
  const input = command.input.parse(rawInput);
  return withCompanyTransaction(pool, ctx, (db) => runCommand(db, ctx, command, input));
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
