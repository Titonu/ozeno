import { argv, env } from "node:process";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { createMoney, type CurrencyCode, type SecurityContext } from "@ozeno/kernel";
import {
  createAccount,
  createFiscalPeriod,
  createParty,
  getCompany,
  loadAccounts,
  withCompanyTransaction,
  type OzenoDb,
} from "@ozeno/kernel/db";
import { createDraftInvoice, postInvoiceCommand, savePostingSettings } from "@ozeno/accounting/pg";
import { createOpportunity, createSalesOrder, confirmSalesOrderCommand, seedDefaultPipeline, sendSalesOrderCommand } from "@ozeno/crm/pg";
import {
  createLocation,
  createProduct,
  postStockMove,
  saveInventorySettings,
} from "@ozeno/inventory/pg";
import { confirmPurchaseOrderCommand, createPurchaseOrder } from "@ozeno/purchase/pg";
import { openPool } from "./pool.js";

export const DEMO_TENANT_ID = "tenant-demo";
export const DEMO_COMPANY_ID = "company-hq";

const USD = "USD" as CurrencyCode;
const usd = (minor: bigint) => createMoney(minor, USD, 2);

export type SeedResult = "seeded" | "already-present";

/**
 * Demo data through module commands, in one transaction. The company must already exist (created by
 * the admin tool). A no-op when the demo data is already present.
 */
export async function seedDemoWorkspace(pool: Pool, ctx: SecurityContext): Promise<SeedResult> {
  return withCompanyTransaction(pool, ctx, async (db) => {
    await getCompany(db, ctx);
    if ((await loadAccounts(db, ctx)).some((account) => account.id === "1010-cash")) {
      return "already-present";
    }
    await provisionDemo(db, ctx);
    return "seeded";
  });
}

async function provisionDemo(db: OzenoDb, ctx: SecurityContext): Promise<void> {

  const coa: readonly { readonly id: string; readonly code: string; readonly name: string; readonly type: "asset" | "liability" | "equity" | "revenue" | "expense"; readonly isCash?: boolean }[] = [
    { id: "1010-cash", code: "1010", name: "Operating Bank (USD)", type: "asset", isCash: true },
    { id: "1100-ar", code: "1100", name: "Accounts Receivable", type: "asset" },
    { id: "1200-tax-in", code: "1200", name: "Input Tax Receivable", type: "asset" },
    { id: "1400-inventory", code: "1400", name: "Inventory Asset", type: "asset" },
    { id: "2100-ap", code: "2100", name: "Accounts Payable", type: "liability" },
    { id: "2150-stock-interim", code: "2150", name: "Stock Interim (GR/IR)", type: "liability" },
    { id: "2200-tax-out", code: "2200", name: "Output Tax Payable", type: "liability" },
    { id: "3000-opening", code: "3000", name: "Opening Balance", type: "equity" },
    { id: "4000-rev", code: "4000", name: "Software & Hardware Revenue", type: "revenue" },
    { id: "5100-cogs", code: "5100", name: "Cost of Goods Sold", type: "expense" },
    { id: "5200-inv-loss", code: "5200", name: "Inventory Shrinkage", type: "expense" },
  ];
  for (const account of coa) {
    await createAccount(db, ctx, account);
  }
  await createFiscalPeriod(db, ctx, { id: "fy2026", startDate: "2026-01-01", endDate: "2026-12-31" });
  await createFiscalPeriod(db, ctx, { id: "fy2027", startDate: "2027-01-01", endDate: "2027-12-31" });
  await savePostingSettings(db, ctx, {
    arAccountId: "1100-ar",
    apAccountId: "2100-ap",
    taxPayableAccountId: "2200-tax-out",
    taxReceivableAccountId: "1200-tax-in",
    salesAccountId: "4000-rev",
    openingBalanceAccountId: "3000-opening",
  });
  await saveInventorySettings(db, ctx, {
    inventoryAssetAccountId: "1400-inventory",
    stockInterimAccountId: "2150-stock-interim",
    cogsAccountId: "5100-cogs",
    inventoryLossAccountId: "5200-inv-loss",
  });

  await createParty(db, ctx, { id: "party-acme", kind: "organization", name: "Acme Manufacturing Corp", email: "billing@acme.example" });
  await createParty(db, ctx, { id: "party-alice", kind: "person", name: "Alice Tan", email: "alice@acme.example", parentPartyId: "party-acme" });
  await createParty(db, ctx, { id: "party-vendor-1", kind: "organization", name: "Apex Industrial Supply", email: "ar@apexsupply.example" });

  await createLocation(db, ctx, { id: "loc-vendor", code: "VEND", name: "Vendor Virtual Location", type: "vendor" });
  await createLocation(db, ctx, { id: "loc-wh-main", code: "WH-JKT", name: "Jakarta Main Warehouse", type: "internal", warehouseId: "wh-jkt" });
  await createLocation(db, ctx, { id: "loc-wh-bin1", code: "WH-JKT/BIN-1", name: "Zone A / Bin 1", type: "internal", warehouseId: "wh-jkt", parentLocationId: "loc-wh-main" });
  await createLocation(db, ctx, { id: "loc-cust", code: "CUST", name: "Customer Virtual Location", type: "customer" });
  await createLocation(db, ctx, { id: "loc-loss", code: "LOSS", name: "Inventory Shrinkage Loss", type: "inventory_loss" });

  await createProduct(db, ctx, { id: "prod-sensor", sku: "SNS-200", name: "Industrial IoT Sensor", uom: "unit", tracking: "none", costingMethod: "fifo", barcode: "899000100001" });
  await createProduct(db, ctx, { id: "prod-bolt", sku: "BLT-100", name: "Titanium Bolt", uom: "unit", tracking: "none", costingMethod: "fifo", barcode: "899000100002" });

  await seedDefaultPipeline(db, ctx);

  await createDraftInvoice(db, ctx, {
    id: "inv-seed-1",
    direction: "customer_invoice",
    partyId: "party-acme",
    currency: USD,
    scale: 2,
    issueDate: "2026-04-01",
    lines: [
      {
        description: "Ozeno Platform Annual Subscription",
        quantity: "1",
        unitPrice: usd(2_400_000n),
        taxRateBps: 1000,
        revenueOrExpenseAccountId: "4000-rev",
      },
    ],
  });
  await postInvoiceCommand(db, ctx, { invoiceId: "inv-seed-1", postingDate: "2026-04-01" });

  await postStockMove(db, ctx, {
    id: "mv-seed-1",
    productId: "prod-sensor",
    sourceLocationId: "loc-vendor",
    destLocationId: "loc-wh-main",
    quantity: "25",
    moveDate: "2026-04-02",
    reference: "po-seed-0",
    unitCost: usd(10_000n),
    layerId: "layer-seed-1",
  });
  await createDraftInvoice(db, ctx, {
    id: "bill-seed-1",
    direction: "vendor_bill",
    partyId: "party-vendor-1",
    currency: USD,
    scale: 2,
    issueDate: "2026-04-02",
    lines: [
      {
        description: "Industrial IoT Sensor (Opening Stock)",
        quantity: "25",
        unitPrice: usd(10_000n),
        taxRateBps: 0,
        revenueOrExpenseAccountId: "2150-stock-interim",
      },
    ],
  });
  await postInvoiceCommand(db, ctx, { invoiceId: "bill-seed-1", postingDate: "2026-04-02" });

  await createOpportunity(db, ctx, {
    id: "opp-demo-1",
    partyId: "party-acme",
    ownerId: "founder-1",
    title: "Acme Factory Rollout Q2",
    stageId: "proposal",
    expectedRevenue: usd(4_500_000n),
    probabilityBps: 5000,
    probabilitySource: "stage_default",
    expectedCloseDate: "2026-06-30",
  });

  await createSalesOrder(db, ctx, {
    id: "so-demo-1",
    partyId: "party-acme",
    opportunityId: "opp-demo-1",
    currency: USD,
    scale: 2,
    orderDate: "2026-04-05",
    validUntil: "2026-05-05",
    lines: [
      {
        description: "IoT Telemetry Gateway Pack",
        quantity: "2",
        unitPrice: usd(900_000n),
        discountBps: 1000,
        taxRateBps: 1100,
        revenueAccountId: "4000-rev",
      },
    ],
  });
  await sendSalesOrderCommand(db, ctx, "so-demo-1");
  await confirmSalesOrderCommand(db, ctx, { orderId: "so-demo-1", confirmedDate: "2026-04-06" });

  await createPurchaseOrder(db, ctx, {
    id: "po-demo-1",
    vendorPartyId: "party-vendor-1",
    currency: USD,
    scale: 2,
    orderDate: "2026-04-06",
    expectedDate: "2026-04-15",
    lines: [
      {
        lineId: "po-line-1",
        productId: "prod-bolt",
        description: "Titanium Bolt (Case)",
        orderedQty: "10",
        unitPrice: usd(12_000n),
        taxRateBps: 0,
        accountId: "2150-stock-interim",
      },
    ],
  });
  await confirmPurchaseOrderCommand(db, ctx, { orderId: "po-demo-1", confirmedDate: "2026-04-06" });
}

async function main(): Promise<void> {
  const databaseUrl = env["DATABASE_URL"]?.trim();
  if (databaseUrl === undefined || databaseUrl.length === 0) {
    throw new Error("DATABASE_URL is required (the ozeno_app login)");
  }
  const { values } = parseArgs({
    args: argv.slice(2),
    options: { tenant: { type: "string" }, company: { type: "string" } },
    strict: true,
  });
  const pool = openPool(databaseUrl, 2);
  try {
    const result = await seedDemoWorkspace(pool, {
      tenantId: values["tenant"] ?? DEMO_TENANT_ID,
      companyId: values["company"] ?? DEMO_COMPANY_ID,
      actorType: "system",
      actorId: "system-seed",
    });
    console.log(`Demo workspace ${values["tenant"] ?? DEMO_TENANT_ID}/${values["company"] ?? DEMO_COMPANY_ID}: ${result}`);
  } finally {
    await pool.end();
  }
}

if (argv[1] !== undefined && import.meta.url === pathToFileURL(argv[1]).href) {
  main().catch((err: unknown) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
}
