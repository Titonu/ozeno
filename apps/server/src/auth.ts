import { sql } from "drizzle-orm";
import type { Pool } from "pg";
import { ROLE_PERMISSIONS, isRole, withCompanyTransaction, type Permission, type Role } from "@ozeno/kernel/db";
import { asCaller, hashAddress, nameCaller, type Caller } from "./caller.js";
import { deriveWithParams, hashNewPassword, newSessionToken, tokenHash } from "./password.js";

export interface SessionMembership {
  readonly tenantId: string;
  readonly companyId: string;
  readonly role: Role;
}

export interface SessionUser {
  readonly userId: string;
  readonly email: string;
  readonly memberships: readonly SessionMembership[];
}

export interface MemberRow {
  readonly userId: string;
  readonly email: string;
  readonly role: Role;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Raised when a member operation is called without a valid session token. Mapped to 401. */
export class NotSignedInError extends Error {
  constructor() {
    super("Sign in required");
    this.name = "NotSignedInError";
  }
}

/** The hash a member or agent operation proves its session with. */
export function sessionHash(token: string): Buffer {
  const hash = tokenHash(token);
  if (hash === undefined) {
    throw new NotSignedInError();
  }
  return hash;
}

/** Seconds to wait: the address failed too often, or this email failed a moment ago. */
export interface SignInWait {
  readonly retryAfter: number;
}

/**
 * Returns a session token, how long to wait, or undefined for any failure, unknown email included. While
 * waiting no hash is computed (specs/assurance.spec.md §6).
 */
export async function signIn(pool: Pool, email: string, password: string, caller?: Caller): Promise<string | SignInWait | undefined> {
  const address = normalizeEmail(email);
  const limited = caller?.limited === true;
  const opened = await asCaller(pool, caller, (client) =>
    client.query<{ retry_after: number | null; salt: Buffer; params: string }>("SELECT retry_after, salt, params FROM ozeno_auth.login_open($1, $2)", [address, limited]),
  );
  const row = opened.rows[0];
  if (row === undefined) {
    return undefined;
  }
  if (row.retry_after !== null) {
    return { retryAfter: row.retry_after };
  }
  const key = await deriveWithParams(password, row.salt, row.params, hashAddress(caller));
  const session = newSessionToken();
  const result = await asCaller(pool, caller, (client) =>
    client.query<{ user_id: string | null; retry_after: number | null }>("SELECT user_id, retry_after FROM ozeno_auth.login($1, $2, $3, $4)", [address, key, session.hash, limited]),
  );
  const answer = result.rows[0];
  if (answer === undefined || answer.user_id === null) {
    return answer === undefined || answer.retry_after === null ? undefined : { retryAfter: answer.retry_after };
  }
  return session.token;
}

/** For the server's own sign-ins, which have no caller. Returns a session token, or undefined for any refusal. */
export async function loginUser(pool: Pool, email: string, password: string): Promise<string | undefined> {
  const result = await signIn(pool, email, password);
  return typeof result === "string" ? result : undefined;
}

/** The signed-in user and every membership, or undefined when the session is unknown, expired or revoked. */
export async function sessionUser(pool: Pool, token: string): Promise<SessionUser | undefined> {
  const hash = tokenHash(token);
  if (hash === undefined) {
    return undefined;
  }
  const result = await pool.query<{ user_id: string; email: string; tenant_id: string | null; company_id: string | null; role: string | null }>(
    "SELECT user_id, email, tenant_id, company_id, role FROM ozeno_auth.session_info($1)",
    [hash],
  );
  const first = result.rows[0];
  if (first === undefined) {
    return undefined;
  }
  const memberships: SessionMembership[] = [];
  for (const row of result.rows) {
    if (row.tenant_id !== null && row.company_id !== null && row.role !== null && isRole(row.role)) {
      memberships.push({ tenantId: row.tenant_id, companyId: row.company_id, role: row.role });
    }
  }
  return { userId: first.user_id, email: first.email, memberships };
}

export async function logoutSession(pool: Pool, token: string, caller?: Caller): Promise<void> {
  const hash = tokenHash(token);
  if (hash !== undefined) {
    await asCaller(pool, caller, (client) => client.query("SELECT ozeno_auth.logout($1)", [hash]));
  }
}

export type PasswordChange = "changed" | "wrong" | "signed_out";

/**
 * Other sessions of the user are revoked by a change. The fifth wrong current password in a row ends this
 * session too, which answers "signed_out". A change also ends notifications on the person's devices, except
 * the browser with `keepEndpoint`.
 */
export async function changeOwnPassword(
  pool: Pool,
  token: string,
  email: string,
  currentPassword: string,
  newPassword: string,
  caller?: Caller,
  keepEndpoint?: string,
): Promise<PasswordChange> {
  const hash = tokenHash(token);
  if (hash === undefined) {
    return "signed_out";
  }
  const challenge = await pool.query<{ salt: Buffer; params: string }>(
    "SELECT salt, params FROM ozeno_auth.login_challenge($1)",
    [normalizeEmail(email)],
  );
  const row = challenge.rows[0];
  if (row === undefined) {
    return "signed_out";
  }
  const currentKey = await deriveWithParams(currentPassword, row.salt, row.params, hashAddress(caller));
  const next = await hashNewPassword(newPassword, hashAddress(caller));
  const result = await asCaller(pool, caller, (client) =>
    client.query<{ outcome: PasswordChange }>("SELECT ozeno_auth.change_password($1, $2, $3, $4, $5, $6) AS outcome", [hash, currentKey, next.salt, next.params, next.key, keepEndpoint ?? null]),
  );
  return result.rows[0]?.outcome ?? "signed_out";
}

export interface Scope {
  readonly tenantId: string;
  readonly companyId: string;
}

/**
 * Member operations run in a serializable company transaction. The owner check takes a per-company
 * advisory lock and the last-owner rule is deferred, so two concurrent demotions cannot both commit.
 */
export async function listMembers(pool: Pool, token: string, scope: Scope): Promise<readonly MemberRow[]> {
  const hash = sessionHash(token);
  const result = await withCompanyTransaction(pool, scope, (db) =>
    db.execute<{ user_id: string; email: string; role: string }>(
      sql`SELECT user_id, email, role FROM ozeno_auth.list_members(${hash}, ${scope.tenantId}, ${scope.companyId})`,
    ),
  );
  return result.rows.flatMap((row) => (isRole(row.role) ? [{ userId: row.user_id, email: row.email, role: row.role }] : []));
}

export interface InvitationRow {
  readonly id: string;
  readonly email: string;
  readonly role: Role;
  readonly expiresAt: string;
}

/** Returns the one-time token. Only its hash is stored. */
export async function createInvitation(pool: Pool, token: string, scope: Scope, email: string, role: Role, caller?: Caller): Promise<string> {
  const hash = sessionHash(token);
  const link = newSessionToken();
  await withCompanyTransaction(pool, scope, async (db) => {
    await nameCaller(db, caller);
    return db.execute(
      sql`SELECT ozeno_auth.create_invitation(${hash}, ${scope.tenantId}, ${scope.companyId}, ${normalizeEmail(email)}, ${role}, ${link.hash})`,
    );
  });
  return link.token;
}

export async function listInvitations(pool: Pool, token: string, scope: Scope): Promise<readonly InvitationRow[]> {
  const hash = sessionHash(token);
  const result = await withCompanyTransaction(pool, scope, (db) =>
    db.execute<{ id: string; email: string; role: string; expires_at: string }>(
      sql`SELECT id, email, role, expires_at FROM ozeno_auth.list_invitations(${hash}, ${scope.tenantId}, ${scope.companyId})`,
    ),
  );
  return result.rows.flatMap((row) =>
    isRole(row.role) ? [{ id: row.id, email: row.email, role: row.role, expiresAt: new Date(row.expires_at).toISOString() }] : [],
  );
}

export async function revokeInvitation(pool: Pool, token: string, scope: Scope, id: string, caller?: Caller): Promise<boolean> {
  const hash = sessionHash(token);
  const result = await withCompanyTransaction(pool, scope, async (db) => {
    await nameCaller(db, caller);
    return db.execute<{ ok: boolean }>(
      sql`SELECT ozeno_auth.revoke_invitation(${hash}, ${scope.tenantId}, ${scope.companyId}, ${id}) AS ok`,
    );
  });
  return result.rows[0]?.ok === true;
}

export interface InvitationInfo {
  readonly email: string;
  readonly role: Role;
  readonly companyName: string;
  readonly hasAccount: boolean;
}

/** Undefined for an unknown, used, revoked or expired link. */
export async function inspectInvitation(pool: Pool, inviteToken: string): Promise<InvitationInfo | undefined> {
  const hash = tokenHash(inviteToken);
  if (hash === undefined) {
    return undefined;
  }
  const result = await pool.query<{ email: string; role: string; company_name: string; has_account: boolean }>(
    "SELECT email, role, company_name, has_account FROM ozeno_auth.invitation_info($1)",
    [hash],
  );
  const row = result.rows[0];
  return row === undefined || !isRole(row.role)
    ? undefined
    : { email: row.email, role: row.role, companyName: row.company_name, hasAccount: row.has_account };
}

/** Creates the account with the invitee's own password. Returns a session token, or undefined. */
export async function acceptAsNewUser(pool: Pool, inviteToken: string, password: string, caller?: Caller): Promise<string | undefined> {
  const hash = tokenHash(inviteToken);
  if (hash === undefined) {
    return undefined;
  }
  const record = await hashNewPassword(password, hashAddress(caller));
  const session = newSessionToken();
  const result = await asCaller(pool, caller, (client) =>
    client.query<{ user: string | null }>("SELECT ozeno_auth.accept_invitation_new($1, $2, $3, $4, $5) AS user", [hash, record.salt, record.params, record.key, session.hash]),
  );
  return typeof result.rows[0]?.user === "string" ? session.token : undefined;
}

/** False unless the session belongs to exactly the invited email. */
export async function acceptAsSignedIn(pool: Pool, sessionToken: string, inviteToken: string, caller?: Caller): Promise<boolean> {
  const session = tokenHash(sessionToken);
  const invite = tokenHash(inviteToken);
  if (session === undefined || invite === undefined) {
    return false;
  }
  const result = await asCaller(pool, caller, (client) => client.query<{ ok: boolean }>("SELECT ozeno_auth.accept_invitation($1, $2) AS ok", [session, invite]));
  return result.rows[0]?.ok === true;
}

/** `role` null removes the member. Returns false when the user is not a member of this company. */
export async function setMemberRole(pool: Pool, token: string, scope: Scope, userId: string, role: Role | null, caller?: Caller): Promise<boolean> {
  const hash = sessionHash(token);
  const result = await withCompanyTransaction(pool, scope, async (db) => {
    await nameCaller(db, caller);
    return db.execute<{ ok: boolean }>(
      sql`SELECT ozeno_auth.set_member_role(${hash}, ${scope.tenantId}, ${scope.companyId}, ${userId}, ${role}) AS ok`,
    );
  });
  return result.rows[0]?.ok === true;
}

/** Returns a one-time token, or undefined when the user is not a member of this company alone. */
export async function createPasswordReset(pool: Pool, token: string, scope: Scope, userId: string, caller?: Caller): Promise<string | undefined> {
  const hash = sessionHash(token);
  const link = newSessionToken();
  const result = await withCompanyTransaction(pool, scope, async (db) => {
    await nameCaller(db, caller);
    return db.execute<{ ok: boolean }>(
      sql`SELECT ozeno_auth.create_password_reset(${hash}, ${scope.tenantId}, ${scope.companyId}, ${userId}, ${link.hash}) AS ok`,
    );
  });
  return result.rows[0]?.ok === true ? link.token : undefined;
}

export async function redeemPasswordReset(pool: Pool, resetToken: string, password: string, caller?: Caller): Promise<boolean> {
  const hash = tokenHash(resetToken);
  if (hash === undefined) {
    return false;
  }
  // Checked first so that a made-up token costs no scrypt work.
  const open = await pool.query<{ ok: boolean }>("SELECT ozeno_auth.reset_is_open($1) AS ok", [hash]);
  if (open.rows[0]?.ok !== true) {
    return false;
  }
  const record = await hashNewPassword(password, hashAddress(caller));
  const result = await asCaller(pool, caller, (client) =>
    client.query<{ ok: boolean }>("SELECT ozeno_auth.redeem_password_reset($1, $2, $3, $4) AS ok", [hash, record.salt, record.params, record.key]),
  );
  return result.rows[0]?.ok === true;
}

export function permissionsOf(role: Role): ReadonlySet<Permission> {
  return ROLE_PERMISSIONS[role];
}
