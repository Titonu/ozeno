import { subtractMoney } from "@ozeno/kernel";
import { computeInvoiceTotals, computeTrialBalance } from "@ozeno/accounting";
import { findPostingSettings, listInvoices, loadInvoiceNumbers } from "@ozeno/accounting/pg";
import { computeStockAvailability } from "@ozeno/inventory";
import { computeSalesOrderTotals, computeWeightedPipeline } from "@ozeno/crm";
import { listDeliveries, listOpportunities, listSalesOrders, listStageEvents, loadStages } from "@ozeno/crm/pg";
import { computePurchaseOrderTotals } from "@ozeno/purchase";
import { readStockLevels } from "@ozeno/pulse/pg";
import { listMatchedBills, listPurchaseOrders } from "@ozeno/purchase/pg";
import { loadInventoryState, loadValuationAccounts } from "@ozeno/inventory/pg";
import { verifyAuditChain } from "@ozeno/kernel";
import { withoutInventoryCosts, withoutPurchaseCost } from "./costs.js";
import { needsSetup } from "./setup.js";
import {
  getCompany,
  listFiscalPeriods,
  loadAccounts,
  loadAuditChain,
  loadEntryHeaders,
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
/** `today` says which waits are late. */
export async function readDashboard(db: OzenoDb, ctx: AuthorizedContext, today: string): Promise<Record<string, unknown>> {
  const can = (...required: readonly Permission[]): boolean => required.some((p) => ctx.permissions.has(p));
  const company = await getCompany(db, ctx);
  const out: Record<string, unknown> = {
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    currency: company.functionalCurrency,
    scale: company.scale,
    needsSetup: await needsSetup(db, ctx),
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
    out["salesOrders"] = (await listSalesOrders(db, ctx)).map((order) => ({
      ...order,
      total: computeSalesOrderTotals(order.lines, order.currency, order.scale).grandTotal,
    }));
  }

  if (can("accounting:read")) {
    const journalEntries = await loadJournalEntries(db, ctx);
    const auditChain = await loadAuditChain(db, ctx);
    const invoices = await listInvoices(db, ctx);
    const numbers = await loadInvoiceNumbers(db, ctx);
    out["accounts"] = await loadAccounts(db, ctx);
    out["fiscalPeriods"] = await listFiscalPeriods(db, ctx);
    const matched = await listMatchedBills(db, ctx);
    out["invoices"] = invoices.map((invoice) => {
      const number = numbers.get(invoice.id);
      const { grandTotal: total, lineSubtotals } = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale);
      return {
        ...invoice,
        /** `net` is after the discount and before tax. */
        lines: invoice.lines.map((line, index) => ({ ...line, net: lineSubtotals[index]! })),
        ...(number === undefined ? {} : { number: number.toString() }),
        total,
        unpaid: subtractMoney(total, invoice.amountPaid),
        /** Its purchase order counts on it, so it cannot be voided. */
        isMatched: matched.has(invoice.id),
      };
    });
    const headers = await loadEntryHeaders(db, ctx);
    out["journalEntries"] = journalEntries.map((entry) => ({ ...entry, ...headers.get(entry.id) }));
    const posting = await findPostingSettings(db, ctx);
    const stock = await loadValuationAccounts(db, ctx);
    out["stockInterimAccountId"] = stock?.stockInterimAccountId;
    out["settingAccounts"] =
      posting === undefined
        ? undefined
        : {
            ...posting.accounts,
            inventoryAssetAccountId: stock?.inventoryAssetAccountId,
            stockInterimAccountId: stock?.stockInterimAccountId,
            salesAccountId: posting.salesAccountId,
            openingBalanceAccountId: posting.openingBalanceAccountId,
          };
    out["trialBalance"] = computeTrialBalance(journalEntries);
    out["auditChain"] = auditChain.map(({ payload: _payload, tenantId: _tenant, companyId: _company, ...event }) => event);
    out["auditChainValid"] = verifyAuditChain(auditChain);
  }

  if (can("inventory:read")) {
    const inventory = await loadInventoryState(db, ctx);
    const holders = new Set(inventory.locations.map((loc) => loc.parentLocationId));
    const activeInternalLocations = inventory.locations.filter((loc) => loc.type === "internal" && loc.isActive);
    out["inventory"] = can("accounting:read") ? inventory : withoutInventoryCosts(inventory);
    out["deliveries"] = await listDeliveries(db, ctx);
    out["stockLevels"] = (await readStockLevels(db, ctx, { today })).rows;
    out["inventoryAvailability"] = inventory.products
      .flatMap((product) =>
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
      )
      // A warehouse keeps its stock in the places inside it, so an empty row of its own says nothing.
      .filter((row) => !holders.has(row.locationId) || row.onHand !== "0" || row.reserved !== "0");
  }

  if (can("purchase:read")) {
    const orders = await listPurchaseOrders(db, ctx);
    out["purchaseOrders"] = can("accounting:read")
      ? orders.map((order) => ({ ...order, total: computePurchaseOrderTotals(order.lines, order.currency, order.scale).grandTotal }))
      : orders.map(withoutPurchaseCost);
  }

  return out;
}
