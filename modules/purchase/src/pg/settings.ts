import { and, eq } from "drizzle-orm";
import { appendAuditRow, type OzenoDb } from "@ozeno/kernel/db";
import type { Scope } from "@ozeno/inventory/pg";
import { purchaseSettings } from "./tables.js";
import type { Actor } from "./commands.js";

/** The limits every vendor bill of the company is checked against. */
export interface PurchaseSettings {
  readonly maxPriceVarianceBps: number;
  readonly allowUnreceivedBilling: boolean;
}

const STRICTEST: PurchaseSettings = Object.freeze({ maxPriceVarianceBps: 0, allowUnreceivedBilling: false });

/** A company that has saved nothing gets the strictest limits. */
export async function loadPurchaseSettings(db: OzenoDb, ctx: Scope): Promise<PurchaseSettings> {
  const [row] = await db
    .select({
      maxPriceVarianceBps: purchaseSettings.maxPriceVarianceBps,
      allowUnreceivedBilling: purchaseSettings.allowUnreceivedBilling,
    })
    .from(purchaseSettings)
    .where(and(eq(purchaseSettings.tenantId, ctx.tenantId), eq(purchaseSettings.companyId, ctx.companyId)));
  return row ?? STRICTEST;
}

export async function savePurchaseSettings(db: OzenoDb, ctx: Actor, input: PurchaseSettings): Promise<PurchaseSettings> {
  const values = {
    maxPriceVarianceBps: input.maxPriceVarianceBps,
    allowUnreceivedBilling: input.allowUnreceivedBilling,
  };
  await db
    .insert(purchaseSettings)
    .values({ tenantId: ctx.tenantId, companyId: ctx.companyId, ...values })
    .onConflictDoUpdate({ target: [purchaseSettings.tenantId, purchaseSettings.companyId], set: values });
  await appendAuditRow(db, ctx, { entity: "purchase_settings", recordId: ctx.companyId, action: "save", payload: values });
  return loadPurchaseSettings(db, ctx);
}
