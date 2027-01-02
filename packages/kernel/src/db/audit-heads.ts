import { and, desc, eq } from "drizzle-orm";
import type { Pool } from "pg";
import { AUDIT_CHAIN_START, type SecurityContext } from "../index.js";
import { checkAuditChain } from "./audit.js";
import { withCompanyRead } from "./read.js";
import { auditEvents } from "./schema.js";

/**
 * Checking the audit chains of a whole install, for the operator (specs/assurance.spec.md §8). Runs on the owner
 * login. Each company is read inside its own scope, so nothing here needs a login that skips row-level security.
 */

type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

/** The latest event of a company. Kept outside the database, it shows later whether the chain was rewritten. */
export interface AuditHead extends Scope {
  /** 0 when the company has no event yet. */
  readonly seq: number;
  readonly hash: string;
  readonly at: string | null;
}

export async function companiesToAudit(owner: Pool): Promise<readonly Scope[]> {
  const { rows } = await owner.query<{ tenant_id: string; company_id: string }>("SELECT tenant_id, company_id FROM ozeno_auth.all_companies()");
  return rows.map((row) => ({ tenantId: row.tenant_id, companyId: row.company_id }));
}

export function auditHead(owner: Pool, { tenantId, companyId }: Scope): Promise<AuditHead> {
  return withCompanyRead(owner, { tenantId, companyId }, async (db) => {
    const [last] = await db
      .select({ seq: auditEvents.seq, hash: auditEvents.hash, at: auditEvents.createdAt })
      .from(auditEvents)
      .where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.companyId, companyId)))
      .orderBy(desc(auditEvents.seq))
      .limit(1);
    return last === undefined
      ? { tenantId, companyId, seq: AUDIT_CHAIN_START.seq, hash: AUDIT_CHAIN_START.hash, at: null }
      : { tenantId, companyId, seq: Number(last.seq), hash: last.hash, at: last.at };
  });
}

export type AuditVerdict =
  | { readonly holds: true; readonly events: number }
  /** `broken`: the event does not follow the one before it. `rewritten`: it is not the event that was kept. */
  | { readonly holds: false; readonly event: number; readonly reason: "broken" | "rewritten" };

/** Checks every event of the company in one snapshot, and then the event that `kept` names against the hash kept. */
export function verifyAudit(owner: Pool, { tenantId, companyId }: Scope, kept?: Pick<AuditHead, "seq" | "hash">, batch?: number): Promise<AuditVerdict> {
  const scope = { tenantId, companyId };
  return withCompanyRead(owner, scope, async (db) => {
    const { valid, checkedUpTo } = await checkAuditChain(db, scope, batch);
    if (!valid) {
      return { holds: false, event: checkedUpTo + 1, reason: "broken" };
    }
    if (kept !== undefined && kept.seq > 0) {
      const [found] = await db
        .select({ hash: auditEvents.hash })
        .from(auditEvents)
        .where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.companyId, companyId), eq(auditEvents.seq, BigInt(kept.seq))));
      if (found?.hash !== kept.hash) {
        return { holds: false, event: kept.seq, reason: "rewritten" };
      }
    }
    return { holds: true, events: checkedUpTo };
  });
}
