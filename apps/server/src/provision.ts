import { sql } from "drizzle-orm";
import type { Pool } from "pg";
import type { SecurityContext } from "@ozeno/kernel";
import { createCompany, getCompany, withCompanyTransaction, WorkspaceNotFoundError, type OzenoDb, type Role } from "@ozeno/kernel/db";
import type { hashNewPassword } from "./password.js";

/**
 * Creating a company and its first accounts, for the `admin` tool. Runs on the owner login only: the
 * application login cannot reach these tables.
 */

export type PasswordRecord = Awaited<ReturnType<typeof hashNewPassword>>;

export interface NewCompany {
  readonly tenantId: string;
  readonly companyId: string;
  readonly name: string;
  readonly currency: string;
  readonly scale: number;
}

export interface NewMember {
  readonly email: string;
  readonly role: Role;
  /** Needed when the email has no account yet. An existing account keeps its password. */
  readonly record: PasswordRecord | undefined;
}

export async function lookupUser(client: Pool, email: string): Promise<{ id: string } | undefined> {
  const result = await client.query<{ id: string }>("SELECT id FROM ozeno_auth.users WHERE email = $1", [email]);
  return result.rows[0];
}

async function ensureUser(db: OzenoDb, email: string, record: PasswordRecord | undefined): Promise<string> {
  const rows = await db.execute<{ id: string }>(sql`SELECT id FROM ozeno_auth.users WHERE email = ${email}`);
  const found = rows.rows[0]?.id;
  if (found !== undefined) {
    return found;
  }
  if (record === undefined) {
    throw new Error("A new account needs a password");
  }
  const inserted = await db.execute<{ id: string }>(
    sql`INSERT INTO ozeno_auth.users (email, password_salt, password_params, password_digest) VALUES (${email}, ${record.salt}, ${record.params}, sha256(${record.key})) RETURNING id`,
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) {
    throw new Error("Account was not created");
  }
  return id;
}

async function companyExists(db: OzenoDb, ctx: SecurityContext): Promise<boolean> {
  try {
    await getCompany(db, ctx);
    return true;
  } catch (error) {
    if (!(error instanceof WorkspaceNotFoundError)) {
      throw error;
    }
    return false;
  }
}

const adminContext = (company: NewCompany): SecurityContext => ({ tenantId: company.tenantId, companyId: company.companyId, actorType: "system", actorId: "admin-cli" });

/**
 * Creates the company and its members in one transaction, and returns each member's account id in the
 * order given. The first member is recorded as the one the company was created for.
 */
export async function createCompanyWithMembers(pool: Pool, company: NewCompany, members: readonly NewMember[]): Promise<readonly string[]> {
  const ctx = adminContext(company);
  return withCompanyTransaction(pool, ctx, async (db) => {
    if (await companyExists(db, ctx)) {
      throw new Error("Company already exists");
    }
    await createCompany(db, ctx, { name: company.name, functionalCurrency: company.currency, scale: company.scale });
    const ids: string[] = [];
    for (const [index, member] of members.entries()) {
      const userId = await ensureUser(db, member.email, member.record);
      ids.push(userId);
      await db.execute(
        sql`INSERT INTO ozeno_auth.memberships (user_id, tenant_id, company_id, role) VALUES (${userId}, ${company.tenantId}, ${company.companyId}, ${member.role})`,
      );
      await db.execute(
        sql`INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id) VALUES (${index === 0 ? "company_created" : `member_role:${member.role}`}, ${member.email}, ${ids[0]!}, ${company.tenantId}, ${company.companyId})`,
      );
    }
    return ids;
  });
}

export interface Member {
  readonly id: string;
  readonly email: string;
  readonly role: string;
}

/** The company's members, or nothing when the company does not exist. */
export async function companyMembers(pool: Pool, company: Pick<NewCompany, "tenantId" | "companyId">): Promise<readonly Member[] | undefined> {
  const ctx: SecurityContext = { ...company, actorType: "system", actorId: "admin-cli" };
  return withCompanyTransaction(pool, ctx, async (db) => {
    if (!(await companyExists(db, ctx))) {
      return undefined;
    }
    const members = await db.execute<{ id: string; email: string; role: string }>(
      sql`SELECT u.id, u.email, m.role FROM ozeno_auth.memberships m JOIN ozeno_auth.users u ON u.id = m.user_id WHERE m.tenant_id = ${company.tenantId} AND m.company_id = ${company.companyId} ORDER BY u.email`,
    );
    return members.rows;
  });
}
