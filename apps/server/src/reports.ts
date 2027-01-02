import { PulseQuerySpec, type Dataset, type PulseResult } from "@ozeno/pulse";
import { readReport } from "@ozeno/pulse/pg";
import { assertPermitted, type AuthorizedContext, type OzenoDb, type Permission } from "@ozeno/kernel/db";

/** Reports (specs/pulse-slice2.spec.md §5). The question is checked first, then what it is about. */

/** All of these are needed: an order or a stock value without accounting would show a purchase price. */
export const REPORT_PERMISSIONS: Readonly<Record<Dataset, readonly Permission[]>> = {
  ledger_lines: ["accounting:read"],
  invoices: ["accounting:read"],
  opportunities: ["crm:read"],
  purchase_orders: ["purchase:read", "accounting:read"],
  inventory_valuation: ["accounting:read", "inventory:read"],
};

/** With either of these there is something to report on. */
export const ANY_REPORT: readonly Permission[] = ["accounting:read", "crm:read"];

export { PulseQuerySpec as reportQuestion };

export async function runReport(db: OzenoDb, ctx: AuthorizedContext, question: PulseQuerySpec): Promise<PulseResult> {
  assertPermitted(ctx, REPORT_PERMISSIONS[question.dataset]);
  return readReport(db, ctx, question);
}
