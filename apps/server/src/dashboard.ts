import { computeTrialBalance } from "@ozeno/accounting";
import { listInvoices, loadInvoiceNumbers } from "@ozeno/accounting/pg";
import { computeStockAvailability } from "@ozeno/inventory";
import { computeWeightedPipeline } from "@ozeno/crm";
import { listOpportunities, listSalesOrders, listStageEvents, loadStages } from "@ozeno/crm/pg";
import { listPurchaseOrders } from "@ozeno/purchase/pg";
import { loadInventoryState } from "@ozeno/inventory/pg";
import { verifyAuditChain } from "@ozeno/kernel";
import { withoutInventoryCosts, withoutPurchaseCost } from "./costs.js";
import {
  getCompany,
  loadAccounts,
  loadAuditChain,
  loadJournalEntries,
  loadParties,
  type AuthorizedContext,
  type OzenoDb,
  type Permission,
} from "@ozeno/kernel/db";

/** Every permission that lets a caller see the dashboard at all. */
export const DASHBOARD_READ_PERMISSIONS: readonly Permission[] = ["crm:read", "accounting:read", "inventory:read", "purchase:read"];

const PARTY_READ_PERMISSIONS: readonly Permission[] = ["crm:read", "accounting:read", "purchase:read"];

/**
 * One read-only snapshot of the company's workspace, restricted to the sections the caller may read.
 * A section the caller may not read is absent from the result, not empty.
 */
export async function readDashboard(
  db: OzenoDb,
  ctx: AuthorizedContext,
  mcpToolCount: number,
): Promise<Record<string, unknown>> {
  const can = (...required: readonly Permission[]): boolean => required.some((p) => ctx.permissions.has(p));
  const company = await getCompany(db, ctx);
  const out: Record<string, unknown> = {
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    currency: company.functionalCurrency,
    scale: company.scale,
    mcpToolCount,
  };

  if (can(...PARTY_READ_PERMISSIONS)) {
    out["parties"] = await loadParties(db, ctx);
  }

  if (can("crm:read")) {
    const pipelineStages = await loadStages(db, ctx);
    const opportunities = await listOpportunities(db, ctx);
    out["pipelineStages"] = pipelineStages;
    out["opportunities"] = opportunities;
    out["weightedPipeline"] = opportunities.length > 0 ? computeWeightedPipeline(opportunities, pipelineStages) : null;
    out["stageEvents"] = await listStageEvents(db, ctx);
    out["salesOrders"] = await listSalesOrders(db, ctx);
  }

  if (can("accounting:read")) {
    const journalEntries = await loadJournalEntries(db, ctx);
    const auditChain = await loadAuditChain(db, ctx);
    const invoices = await listInvoices(db, ctx);
    const numbers = await loadInvoiceNumbers(db, ctx);
    out["accounts"] = await loadAccounts(db, ctx);
    out["invoices"] = invoices.map((invoice) => {
      const number = numbers.get(invoice.id);
      return number === undefined ? invoice : { ...invoice, number: number.toString() };
    });
    out["journalEntries"] = journalEntries;
    out["trialBalance"] = computeTrialBalance(journalEntries);
    out["auditChain"] = auditChain.map(({ payload: _payload, tenantId: _tenant, companyId: _company, ...event }) => event);
    out["auditChainValid"] = verifyAuditChain(auditChain);
  }

  if (can("inventory:read")) {
    const inventory = await loadInventoryState(db, ctx);
    const activeInternalLocations = inventory.locations.filter((loc) => loc.type === "internal" && loc.isActive);
    out["inventory"] = can("accounting:read") ? inventory : withoutInventoryCosts(inventory);
    out["inventoryAvailability"] = inventory.products.flatMap((product) =>
      activeInternalLocations.map((loc) => ({
        productId: product.id,
        sku: product.sku,
        name: product.name,
        costingMethod: product.costingMethod,
        locationId: loc.id,
        locationCode: loc.code,
        locationName: loc.name,
        ...computeStockAvailability(inventory.moves, inventory.reservations, ctx.tenantId, ctx.companyId, product.id, loc.id),
      })),
    );
  }

  if (can("purchase:read")) {
    const orders = await listPurchaseOrders(db, ctx);
    out["purchaseOrders"] = can("accounting:read") ? orders : orders.map(withoutPurchaseCost);
  }

  return out;
}
