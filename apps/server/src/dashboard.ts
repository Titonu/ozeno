import type { Pool } from "pg";
import { computeTrialBalance, type Invoice } from "@ozeno/accounting";
import { listInvoices, loadInvoiceNumbers } from "@ozeno/accounting/pg";
import { computeStockAvailability } from "@ozeno/inventory";
import { computeWeightedPipeline } from "@ozeno/crm";
import { listOpportunities, listSalesOrders, listStageEvents, loadStages } from "@ozeno/crm/pg";
import { listPurchaseOrders } from "@ozeno/purchase/pg";
import { loadInventoryState } from "@ozeno/inventory/pg";
import { verifyAuditChain, type SecurityContext } from "@ozeno/kernel";
import { getCompany, loadAccounts, loadAuditChain, loadJournalEntries, loadParties, withCompanyRead } from "@ozeno/kernel/db";

export interface DashboardInvoice extends Invoice {
  readonly number?: string;
}

export interface DashboardSnapshot {
  readonly tenantId: string;
  readonly companyId: string;
  readonly currency: string;
  readonly scale: number;
  readonly parties: unknown;
  readonly accounts: unknown;
  readonly invoices: readonly DashboardInvoice[];
  readonly journalEntries: unknown;
  readonly trialBalance: unknown;
  readonly pipelineStages: unknown;
  readonly opportunities: unknown;
  readonly weightedPipeline: unknown;
  readonly stageEvents: unknown;
  readonly salesOrders: unknown;
  readonly inventory: unknown;
  readonly inventoryAvailability: unknown;
  readonly purchaseOrders: unknown;
  readonly auditChain: unknown;
  readonly auditChainValid: boolean;
  readonly mcpToolCount: number;
}

/** One consistent read-only snapshot of the company's workspace. Throws WorkspaceNotFoundError if unprovisioned. */
export async function readDashboard(pool: Pool, ctx: SecurityContext, mcpToolCount: number): Promise<DashboardSnapshot> {
  return withCompanyRead(pool, ctx, async (db) => {
    const company = await getCompany(db, ctx);
    const parties = await loadParties(db, ctx);
    const accounts = await loadAccounts(db, ctx);
    const invoices = await listInvoices(db, ctx);
    const numbers = await loadInvoiceNumbers(db, ctx);
    const journalEntries = await loadJournalEntries(db, ctx);
    const pipelineStages = await loadStages(db, ctx);
    const opportunities = await listOpportunities(db, ctx);
    const stageEvents = await listStageEvents(db, ctx);
    const salesOrders = await listSalesOrders(db, ctx);
    const purchaseOrders = await listPurchaseOrders(db, ctx);
    const inventory = await loadInventoryState(db, ctx);
    const auditChain = await loadAuditChain(db, ctx);

    const activeInternalLocations = inventory.locations.filter((loc) => loc.type === "internal" && loc.isActive);
    const inventoryAvailability = inventory.products.flatMap((product) =>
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

    return {
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      currency: company.functionalCurrency,
      scale: company.scale,
      parties,
      accounts,
      invoices: invoices.map((invoice) => {
        const number = numbers.get(invoice.id);
        return number === undefined ? invoice : { ...invoice, number: number.toString() };
      }),
      journalEntries,
      trialBalance: computeTrialBalance(journalEntries),
      pipelineStages,
      opportunities,
      weightedPipeline: opportunities.length > 0 ? computeWeightedPipeline(opportunities, pipelineStages) : null,
      stageEvents,
      salesOrders,
      inventory,
      inventoryAvailability,
      purchaseOrders,
      auditChain,
      auditChainValid: verifyAuditChain(auditChain),
      mcpToolCount,
    };
  });
}
