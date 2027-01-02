import { sql, type SQL } from "drizzle-orm";
import { createMoney, type Money, type SecurityContext } from "@ozeno/kernel";
import { toMinorUnits, type OzenoDb } from "@ozeno/kernel/db";

/** What the brief and the reports share when they add up in SQL. */

export interface Unit {
  readonly currency: string;
  readonly scale: number;
}

export const signed = (text: string, scale: number): bigint => (text.startsWith("-") ? -toMinorUnits(text.slice(1), scale) : toMinorUnits(text, scale));
export const moneyOf = (text: string | null, { currency, scale }: Unit): Money => createMoney(signed(text ?? "0", scale), currency, scale);

/** For `(tenant_id, company_id) = …`, next to row-level security. */
export const companyOf = ({ tenantId, companyId }: Pick<SecurityContext, "tenantId" | "companyId">): SQL => sql`(${tenantId}::text, ${companyId}::text)`;

/**
 * These reads go over whole lists. Until PostgreSQL has statistics on a company, such as just after an
 * import, it expects one row from each and compares every row of one list with every row of the other, which
 * takes minutes. Joining by hash costs the same either way. It lasts until the transaction ends.
 */
export async function readWholeCompany(db: OzenoDb): Promise<void> {
  await db.execute(sql`SELECT set_config('enable_nestloop', 'off', true)`);
}
