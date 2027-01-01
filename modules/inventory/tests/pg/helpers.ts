import { randomBytes } from "node:crypto";
import { createMoney, type CurrencyCode, type Money, type SecurityContext } from "@ozeno/kernel";
import { createAccount, createCompany, createFiscalPeriod, createParty } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { saveInventorySettings, createProduct, createLocation, type PostStockMoveInput } from "../../src/pg/index.js";
import { addDays } from "./format.js";

export { createTestDatabase, disposeTestDatabase, tx, type TestDatabase };
export { createMoney };
export { rawTx, ownerQuery } from "@ozeno/kernel/db/testing";

export const USD = "USD" as CurrencyCode;

export const ACCOUNTS = {
  inventory: "inv",
  interim: "interim",
  cogs: "cogs",
  loss: "loss",
  ppv: "ppv",
  payable: "ap",
  revenue: "rev",
} as const;

export const LOCATIONS = { vendor: "vendor", stock: "stock", stock2: "stock2", customer: "customer", lossLoc: "lossloc", transit: "transit" } as const;

export function usd(minor: bigint): Money {
  return createMoney(minor, USD, 2);
}

export function newScope(): SecurityContext {
  const hex = randomBytes(6).toString("hex");
  return { tenantId: `t-${hex}`, companyId: `c-${hex}`, actorType: "human", actorId: `actor-${hex}`, grantedPermissions: new Map() };
}

/** A functional USD company with inventory accounts, locations and a FY2026 period. */
export async function provisionInventory(test: TestDatabase, ctx: SecurityContext, options: { readonly ppv?: boolean } = {}): Promise<void> {
  await tx(test, ctx, async (db) => {
    await createCompany(db, ctx, { name: "Inventory Test Co", functionalCurrency: "USD", scale: 2 });
    await createAccount(db, ctx, { id: ACCOUNTS.inventory, code: "1300", name: "Inventory", type: "asset" });
    await createAccount(db, ctx, { id: ACCOUNTS.interim, code: "2300", name: "Stock interim", type: "liability" });
    await createAccount(db, ctx, { id: ACCOUNTS.cogs, code: "5100", name: "COGS", type: "expense" });
    await createAccount(db, ctx, { id: ACCOUNTS.loss, code: "5200", name: "Inventory loss", type: "expense" });
    await createAccount(db, ctx, { id: ACCOUNTS.ppv, code: "5300", name: "PPV", type: "expense" });
    await createAccount(db, ctx, { id: ACCOUNTS.payable, code: "2100", name: "Payables", type: "liability" });
    await createAccount(db, ctx, { id: ACCOUNTS.revenue, code: "4000", name: "Revenue", type: "revenue" });
    await createFiscalPeriod(db, ctx, { id: "FY2026", startDate: "2026-01-01", endDate: "2026-12-31" });
    await saveInventorySettings(db, ctx, {
      inventoryAssetAccountId: ACCOUNTS.inventory,
      stockInterimAccountId: ACCOUNTS.interim,
      cogsAccountId: ACCOUNTS.cogs,
      inventoryLossAccountId: ACCOUNTS.loss,
      ...(options.ppv === false ? {} : { purchasePriceVarianceAccountId: ACCOUNTS.ppv }),
    });
    await createLocation(db, ctx, { id: LOCATIONS.vendor, code: "VEN", name: "Vendor", type: "vendor" });
    await createLocation(db, ctx, { id: LOCATIONS.stock, code: "STK", name: "Stock", type: "internal" });
    await createLocation(db, ctx, { id: LOCATIONS.stock2, code: "STK2", name: "Stock 2", type: "internal" });
    await createLocation(db, ctx, { id: LOCATIONS.customer, code: "CUS", name: "Customer", type: "customer" });
    await createLocation(db, ctx, { id: LOCATIONS.lossLoc, code: "LOSS", name: "Loss", type: "inventory_loss" });
    await createLocation(db, ctx, { id: LOCATIONS.transit, code: "TRN", name: "Transit", type: "transit" });
    await createParty(db, ctx, { id: "vendor-1", kind: "organization", name: "Vendor One" });
  });
}

export async function freshInventory(test: TestDatabase, options?: { readonly ppv?: boolean }): Promise<SecurityContext> {
  const ctx = newScope();
  await provisionInventory(test, ctx, options);
  return ctx;
}

export async function addProduct(
  test: TestDatabase,
  ctx: SecurityContext,
  id: string,
  costingMethod: "fifo" | "avco" | "standard",
  standardCostMinor?: bigint,
): Promise<void> {
  await tx(test, ctx, (db) =>
    createProduct(db, ctx, {
      id,
      sku: `SKU-${id}`,
      name: `Product ${id}`,
      uom: "ea",
      tracking: "none",
      costingMethod,
      ...(standardCostMinor === undefined ? {} : { standardCost: usd(standardCostMinor) }),
    }),
  );
}

export function receipt(id: string, productId: string, quantity: string, unitMinor: bigint, moveDate: string, layerId?: string): PostStockMoveInput {
  return {
    id,
    productId,
    sourceLocationId: LOCATIONS.vendor,
    destLocationId: LOCATIONS.stock,
    quantity,
    moveDate,
    unitCost: usd(unitMinor),
    ...(layerId === undefined ? {} : { layerId }),
  };
}

export function issue(id: string, productId: string, quantity: string, moveDate: string): PostStockMoveInput {
  return { id, productId, sourceLocationId: LOCATIONS.stock, destLocationId: LOCATIONS.customer, quantity, moveDate };
}

export { addDays };
