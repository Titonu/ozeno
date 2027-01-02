import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { openTwelveMonths, savePostingSettings, SubledgerError } from "@ozeno/accounting/pg";
import { seedDefaultPipeline } from "@ozeno/crm/pg";
import { createLocation, createWarehouseCommand, locations, saveInventorySettings } from "@ozeno/inventory/pg";
import { accounts, createAccount, defineCommand, fiscalPeriods, type AccountInput, type AuthorizedContext, type OzenoDb } from "@ozeno/kernel/db";

/**
 * What an empty company needs to post (specs/setup.spec.md §3). Neutral names for a trading company, not
 * a statutory chart. People can change every code and name afterwards.
 */
const STARTER_ACCOUNTS = {
  bank: ["1000", "Bank", "asset"],
  cash: ["1010", "Cash", "asset"],
  receivable: ["1100", "Accounts receivable", "asset"],
  inputTax: ["1200", "Input tax", "asset"],
  inventory: ["1300", "Inventory", "asset"],
  payable: ["2000", "Accounts payable", "liability"],
  stockInterim: ["2100", "Stock interim", "liability"],
  outputTax: ["2200", "Output tax", "liability"],
  equity: ["3000", "Owner's equity", "equity"],
  openingBalance: ["3100", "Opening balance", "equity"],
  sales: ["4000", "Sales", "revenue"],
  costOfGoodsSold: ["5000", "Cost of goods sold", "expense"],
  stockLoss: ["5100", "Stock loss", "expense"],
  generalExpenses: ["6000", "General expenses", "expense"],
} as const satisfies Readonly<Record<string, readonly [code: string, name: string, type: AccountInput["type"]]>>;

/** True while the company has no account, period or location, so setup may run. */
export async function needsSetup(db: OzenoDb, ctx: AuthorizedContext): Promise<boolean> {
  for (const table of [accounts, fiscalPeriods, locations]) {
    if ((await db.$count(table, and(eq(table.tenantId, ctx.tenantId), eq(table.companyId, ctx.companyId)))) > 0) {
      return false;
    }
  }
  return true;
}

export const setupCompany = defineCommand({
  name: "company.setup",
  permissions: ["company:configure"],
  input: z
    .object({
      firstMonth: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/, "Choose a month"),
      // A slash separates a warehouse from the places inside it.
      warehouseCode: z.string().trim().regex(/^[^/]{1,20}$/, "Use 1 to 20 characters, without a slash"),
      warehouseName: z.string().trim().min(1).max(200),
    })
    .strict(),
  async run(db, ctx, input) {
    if (!(await needsSetup(db, ctx))) {
      throw new SubledgerError("This company is already set up");
    }
    const ids: Record<string, string> = {};
    for (const [key, [code, name, type]] of Object.entries(STARTER_ACCOUNTS)) {
      ids[key] = randomUUID();
      await createAccount(db, ctx, { id: ids[key], code, name, type, isCash: key === "bank" || key === "cash" });
    }
    const id = (key: keyof typeof STARTER_ACCOUNTS): string => ids[key]!;
    await savePostingSettings(db, ctx, {
      arAccountId: id("receivable"),
      apAccountId: id("payable"),
      taxPayableAccountId: id("outputTax"),
      taxReceivableAccountId: id("inputTax"),
      salesAccountId: id("sales"),
      openingBalanceAccountId: id("openingBalance"),
    });
    await saveInventorySettings(db, ctx, {
      inventoryAssetAccountId: id("inventory"),
      stockInterimAccountId: id("stockInterim"),
      cogsAccountId: id("costOfGoodsSold"),
      inventoryLossAccountId: id("stockLoss"),
    });
    await openTwelveMonths(db, ctx, `${input.firstMonth}-01`);
    await createWarehouseCommand(db, ctx, { code: input.warehouseCode, name: input.warehouseName });
    // The slash keeps these codes apart from any warehouse code.
    await createLocation(db, ctx, { code: "Outside/Suppliers", name: "Suppliers", type: "vendor" });
    await createLocation(db, ctx, { code: "Outside/Customers", name: "Customers", type: "customer" });
    await createLocation(db, ctx, { code: "Outside/Stock loss", name: "Stock loss", type: "inventory_loss" });
    await seedDefaultPipeline(db, ctx);
    return { ok: true };
  },
});
