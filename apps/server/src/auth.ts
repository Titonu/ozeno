import { sql } from "drizzle-orm";
import type { Pool } from "pg";
import { ROLE_PERMISSIONS, isRole, withCompanyTransaction, type Permission, type Role } from "@ozeno/kernel/db";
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

/** Returns a session token on success and undefined for any failure, unknown email included. */
export async function loginUser(pool: Pool, email: string, password: string): Promise<string | undefined> {
  const address = normalizeEmail(email);
  const challenge = await pool.query<{ salt: Buffer; params: string }>(
    "SELECT salt, params FROM ozeno_auth.login_challenge($1)",
    [address],
  );
  const row = challenge.rows[0];
  if (row === undefined) {
    return undefined;
  }
  const key = await deriveWithParams(password, row.salt, row.params);
  const session = newSessionToken();
  const result = await pool.query<{ user: string | null }>("SELECT ozeno_auth.login($1, $2, $3) AS user", [
    address,
    key,
    session.hash,
  ]);
  return typeof result.rows[0]?.user === "string" ? session.token : undefined;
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

export async function logoutSession(pool: Pool, token: string): Promise<void> {
  const hash = tokenHash(token);
  if (hash !== undefined) {
    await pool.query("SELECT ozeno_auth.logout($1)", [hash]);
  }
}

/** Returns false when the current password is wrong. Other sessions of the user are revoked. */
export async function changeOwnPassword(
  pool: Pool,
  token: string,
  email: string,
  currentPassword: string,
  newPassword: string,
): Promise<boolean> {
  const hash = tokenHash(token);
  if (hash === undefined) {
    return false;
  }
  const challenge = await pool.query<{ salt: Buffer; params: string }>(
    "SELECT salt, params FROM ozeno_auth.login_challenge($1)",
    [normalizeEmail(email)],
  );
  const row = challenge.rows[0];
  if (row === undefined) {
    return false;
  }
  const currentKey = await deriveWithParams(currentPassword, row.salt, row.params);
  const next = await hashNewPassword(newPassword);
  const result = await pool.query<{ ok: boolean }>("SELECT ozeno_auth.change_password($1, $2, $3, $4, $5) AS ok", [
    hash,
    currentKey,
    next.salt,
    next.params,
    next.key,
  ]);
  return result.rows[0]?.ok === true;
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
export async function createInvitation(pool: Pool, token: string, scope: Scope, email: string, role: Role): Promise<string> {
  const hash = sessionHash(token);
  const link = newSessionToken();
  await withCompanyTransaction(pool, scope, (db) =>
    db.execute(
      sql`SELECT ozeno_auth.create_invitation(${hash}, ${scope.tenantId}, ${scope.companyId}, ${normalizeEmail(email)}, ${role}, ${link.hash})`,
    ),
  );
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

export async function revokeInvitation(pool: Pool, token: string, scope: Scope, id: string): Promise<boolean> {
  const hash = sessionHash(token);
  const result = await withCompanyTransaction(pool, scope, (db) =>
    db.execute<{ ok: boolean }>(
      sql`SELECT ozeno_auth.revoke_invitation(${hash}, ${scope.tenantId}, ${scope.companyId}, ${id}) AS ok`,
    ),
  );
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
export async function acceptAsNewUser(pool: Pool, inviteToken: string, password: string): Promise<string | undefined> {
  const hash = tokenHash(inviteToken);
  if (hash === undefined) {
    return undefined;
  }
  const record = await hashNewPassword(password);
  const session = newSessionToken();
  const result = await pool.query<{ user: string | null }>(
    "SELECT ozeno_auth.accept_invitation_new($1, $2, $3, $4, $5) AS user",
    [hash, record.salt, record.params, record.key, session.hash],
  );
  return typeof result.rows[0]?.user === "string" ? session.token : undefined;
}

/** False unless the session belongs to exactly the invited email. */
export async function acceptAsSignedIn(pool: Pool, sessionToken: string, inviteToken: string): Promise<boolean> {
  const session = tokenHash(sessionToken);
  const invite = tokenHash(inviteToken);
  if (session === undefined || invite === undefined) {
    return false;
  }
  const result = await pool.query<{ ok: boolean }>("SELECT ozeno_auth.accept_invitation($1, $2) AS ok", [session, invite]);
  return result.rows[0]?.ok === true;
}

/** `role` null removes the member. Returns false when the user is not a member of this company. */
export async function setMemberRole(pool: Pool, token: string, scope: Scope, userId: string, role: Role | null): Promise<boolean> {
  const hash = sessionHash(token);
  const result = await withCompanyTransaction(pool, scope, (db) =>
    db.execute<{ ok: boolean }>(
      sql`SELECT ozeno_auth.set_member_role(${hash}, ${scope.tenantId}, ${scope.companyId}, ${userId}, ${role}) AS ok`,
    ),
  );
  return result.rows[0]?.ok === true;
}

/** Returns a one-time token, or undefined when the user is not a member of this company alone. */
export async function createPasswordReset(pool: Pool, token: string, scope: Scope, userId: string): Promise<string | undefined> {
  const hash = sessionHash(token);
  const link = newSessionToken();
  const result = await withCompanyTransaction(pool, scope, (db) =>
    db.execute<{ ok: boolean }>(
      sql`SELECT ozeno_auth.create_password_reset(${hash}, ${scope.tenantId}, ${scope.companyId}, ${userId}, ${link.hash}) AS ok`,
    ),
  );
  return result.rows[0]?.ok === true ? link.token : undefined;
}

export async function redeemPasswordReset(pool: Pool, resetToken: string, password: string): Promise<boolean> {
  const hash = tokenHash(resetToken);
  if (hash === undefined) {
    return false;
  }
  // Checked first so that a made-up token costs no scrypt work.
  const open = await pool.query<{ ok: boolean }>("SELECT ozeno_auth.reset_is_open($1) AS ok", [hash]);
  if (open.rows[0]?.ok !== true) {
    return false;
  }
  const record = await hashNewPassword(password);
  const result = await pool.query<{ ok: boolean }>("SELECT ozeno_auth.redeem_password_reset($1, $2, $3, $4) AS ok", [
    hash,
    record.salt,
    record.params,
    record.key,
  ]);
  return result.rows[0]?.ok === true;
}

export function permissionsOf(role: Role): ReadonlySet<Permission> {
  return ROLE_PERMISSIONS[role];
}
