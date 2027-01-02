import { sql } from "drizzle-orm";
import type { Pool } from "pg";
import { ROLE_PERMISSIONS, isRole, withCompanyTransaction, type AuthorizedContext, type Permission } from "@ozeno/kernel/db";
import { sessionHash, type Scope } from "./auth.js";
import { nameCaller, type Caller } from "./caller.js";
import { newSessionToken, tokenHash } from "./password.js";

/**
 * What an agent may hold at most (specs/proposals.spec.md §3). The database has the same list. Managing
 * members, company controls and closing periods stay with people.
 */
export const AGENT_PERMISSIONS = [
  "crm:read",
  "crm:write",
  "crm:invoice",
  "accounting:read",
  "accounting:write",
  "purchase:read",
  "purchase:write",
  "purchase:receive",
  "inventory:read",
  "inventory:write",
] as const satisfies readonly Permission[];

type AgentPermission = (typeof AGENT_PERMISSIONS)[number];

/** Lets secret scanners and people recognise a leaked token. */
const TOKEN_PREFIX = "ozeno_agent_";

export interface AgentIdentity {
  readonly name: string;
  readonly context: AuthorizedContext;
}

/** An agent let in by its token, with what the database knows the token by. */
export interface KnownAgent extends AgentIdentity {
  readonly tokenHash: Buffer;
}

export interface AgentRow {
  readonly id: string;
  readonly name: string;
  readonly permissions: readonly string[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly status: "active" | "expired" | "revoked";
}

/** The token is returned once. Only its hash is stored. */
export async function createAgent(
  pool: Pool,
  sessionToken: string,
  scope: Scope,
  name: string,
  permissions: readonly AgentPermission[],
  caller?: Caller,
): Promise<{ readonly id: string; readonly token: string }> {
  const hash = sessionHash(sessionToken);
  const secret = newSessionToken();
  const result = await withCompanyTransaction(pool, scope, async (db) => {
    await nameCaller(db, caller);
    return db.execute<{ id: string }>(
      sql`SELECT ozeno_auth.create_agent(${hash}, ${scope.tenantId}, ${scope.companyId}, ${name}, ${sql.param([...new Set(permissions)])}::text[], ${secret.hash}) AS id`,
    );
  });
  const id = result.rows[0]?.id;
  if (id === undefined) {
    throw new Error("Agent was not created");
  }
  return { id, token: `${TOKEN_PREFIX}${secret.token}` };
}

export async function listAgents(pool: Pool, sessionToken: string, scope: Scope): Promise<readonly AgentRow[]> {
  const hash = sessionHash(sessionToken);
  const result = await withCompanyTransaction(pool, scope, (db) =>
    db.execute<{ id: string; name: string; permissions: string[]; created_by_email: string; created_at: string; expires_at: string; status: AgentRow["status"] }>(
      sql`SELECT id, name, permissions, created_by_email, created_at, expires_at,
                 CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at <= now() THEN 'expired' ELSE 'active' END AS status
            FROM ozeno_auth.list_agents(${hash}, ${scope.tenantId}, ${scope.companyId})`,
    ),
  );
  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    permissions: row.permissions,
    createdBy: row.created_by_email,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    status: row.status,
  }));
}

/** False when there is no such agent in this company, or it was already revoked. */
export async function revokeAgent(pool: Pool, sessionToken: string, scope: Scope, id: string, caller?: Caller): Promise<boolean> {
  const hash = sessionHash(sessionToken);
  const result = await withCompanyTransaction(pool, scope, async (db) => {
    await nameCaller(db, caller);
    return db.execute<{ ok: boolean }>(sql`SELECT ozeno_auth.revoke_agent(${hash}, ${scope.tenantId}, ${scope.companyId}, ${id}) AS ok`);
  });
  return result.rows[0]?.ok === true;
}

/**
 * The agent behind a token, or undefined when it is unknown, revoked or expired, or its creator has left
 * the company. Its permissions are its own list limited to what its creator may do at this moment.
 */
export async function agentByToken(pool: Pool, token: string): Promise<KnownAgent | undefined> {
  const hash = token.startsWith(TOKEN_PREFIX) ? tokenHash(token.slice(TOKEN_PREFIX.length)) : undefined;
  if (hash === undefined) {
    return undefined;
  }
  const result = await pool.query<{ id: string; name: string; tenant_id: string; company_id: string; permissions: string[]; creator_role: string }>(
    "SELECT id, name, tenant_id, company_id, permissions, creator_role FROM ozeno_auth.agent_info($1)",
    [hash],
  );
  const row = result.rows[0];
  if (row === undefined || !isRole(row.creator_role)) {
    return undefined;
  }
  const creator = ROLE_PERMISSIONS[row.creator_role];
  const granted = new Set(row.permissions);
  return {
    name: row.name,
    tokenHash: hash,
    context: {
      tenantId: row.tenant_id,
      companyId: row.company_id,
      actorType: "agent",
      actorId: row.id,
      agentId: row.id,
      permissions: new Set(AGENT_PERMISSIONS.filter((permission) => granted.has(permission) && creator.has(permission))),
    },
  };
}
