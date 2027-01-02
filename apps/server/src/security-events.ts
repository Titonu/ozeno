import { sql } from "drizzle-orm";
import type { Pool } from "pg";
import { withCompanyTransaction, type AuthorizedContext } from "@ozeno/kernel/db";
import { sessionHash, type Scope } from "./auth.js";
import { asCaller, type Caller } from "./caller.js";

/**
 * Security events (specs/assurance.spec.md §7): what the server adds by itself, and who may read them.
 * The database writes the events of sign-in, members and agents in the functions that do the work.
 */

/** One more refused agent token from this address, this hour. */
export async function countRefusedToken(pool: Pool, caller: Caller): Promise<void> {
  await asCaller(pool, caller, (client) => client.query("SELECT ozeno_auth.count_refused_token()"));
}

export interface RefusedPermission {
  readonly context: AuthorizedContext;
  /** The person's session token. An agent has none. */
  readonly token: string | undefined;
  readonly permissions: readonly string[];
  /** The route pattern or the tool's name, never a path: a path can carry record ids. */
  readonly route: string;
}

export async function logRefusedPermission(pool: Pool, caller: Caller, { context, token, permissions, route }: RefusedPermission): Promise<void> {
  const agent = context.agentId ?? null;
  const hash = agent === null && token !== undefined ? sessionHash(token) : null;
  await asCaller(pool, caller, (client) =>
    client.query("SELECT ozeno_auth.log_refused_permission($1, $2, $3, $4, $5, $6)", [
      hash,
      agent,
      context.tenantId,
      context.companyId,
      permissions.length === 0 ? null : permissions.join(", "),
      route,
    ]),
  );
}

/** A reset of the reader's own password that somebody else made. */
export interface PasswordResetRow {
  readonly id: string;
  readonly at: string;
  readonly by: "link" | "command_line";
  /** The owner whose link was used. Null for the command-line tool. */
  readonly madeBy: string | null;
  readonly confirmed: boolean;
}

export async function listOwnResets(pool: Pool, token: string): Promise<readonly PasswordResetRow[]> {
  const result = await pool.query<{ id: string; at: Date; command_line: boolean; made_by: string | null; confirmed: boolean }>(
    "SELECT id, at, command_line, made_by, confirmed FROM ozeno_auth.my_password_resets($1)",
    [sessionHash(token)],
  );
  return result.rows.map((row) => ({
    id: row.id,
    at: row.at.toISOString(),
    by: row.command_line ? "command_line" : "link",
    madeBy: row.made_by,
    confirmed: row.confirmed,
  }));
}

/** The notice stops. The list keeps every one of them. */
export async function confirmOwnResets(pool: Pool, token: string, upTo: string): Promise<void> {
  await pool.query("SELECT ozeno_auth.confirm_password_resets($1, $2)", [sessionHash(token), upTo]);
}

export interface SecurityEventRow {
  readonly id: string;
  readonly at: string;
  readonly action: string;
  /** Whom it is about. */
  readonly email: string;
  /** Who did it, when that is known. */
  readonly actor: string | null;
  readonly agent: string | null;
  readonly address: string | null;
  readonly userAgent: string | null;
  readonly session: string | null;
  readonly permission: string | null;
  readonly route: string | null;
}

/** One page of the company's events, newest first. The database refuses anyone but an owner. */
export async function listSecurityEvents(pool: Pool, token: string, scope: Scope, { before, limit }: { readonly before?: string | undefined; readonly limit: number }): Promise<{ readonly rows: readonly SecurityEventRow[]; readonly nextCursor?: string }> {
  const hash = sessionHash(token);
  const result = await withCompanyTransaction(pool, scope, (db) =>
    db.execute<{
      id: string;
      at: string;
      action: string;
      email: string;
      actor_email: string | null;
      agent_name: string | null;
      address: string | null;
      user_agent: string | null;
      session_ref: string | null;
      permission: string | null;
      route: string | null;
    }>(
      sql`SELECT id::text AS id, at, action, email, actor_email, agent_name, address, user_agent, session_ref, permission, route
            FROM ozeno_auth.company_events(${hash}, ${scope.tenantId}, ${scope.companyId}, ${before ?? null}::bigint, ${limit + 1}) e
           ORDER BY e.id DESC`,
    ),
  );
  const rows = result.rows.slice(0, limit).map((row) => ({
    id: row.id,
    at: new Date(row.at).toISOString(),
    action: row.action,
    email: row.email,
    actor: row.actor_email,
    agent: row.agent_name,
    address: row.address,
    userAgent: row.user_agent,
    session: row.session_ref,
    permission: row.permission,
    route: row.route,
  }));
  const last = rows.at(-1);
  return { rows, ...(result.rows.length > limit && last !== undefined ? { nextCursor: last.id } : {}) };
}
