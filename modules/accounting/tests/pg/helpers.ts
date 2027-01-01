import { randomBytes, randomUUID } from "node:crypto";
import { env } from "node:process";
import { Pool, type PoolClient } from "pg";
import { createMoney, type CurrencyCode, type Money, type SecurityContext } from "@ozeno/kernel";
import {
  createAccount,
  createCompany,
  createFiscalPeriod,
  createParty,
  migrateDatabase,
  withCompanyTransaction,
  type OzenoDb,
} from "@ozeno/kernel/db";
import { saveExchangeRate, savePostingSettings } from "../../src/pg/index.js";

export interface TestDatabase {
  readonly admin: Pool;
  readonly owner: Pool;
  readonly app: Pool;
  readonly dbName: string;
}

export const USD = "USD" as CurrencyCode;
export const EUR = "EUR" as CurrencyCode;

export const ACCOUNTS = {
  cash: "cash",
  ar: "ar",
  ap: "ap",
  taxPayable: "tax-payable",
  taxReceivable: "tax-receivable",
  revenue: "revenue",
  expense: "expense",
  fxGain: "fx-gain",
  fxLoss: "fx-loss",
  bank: "bank",
} as const;

export const PARTIES = { customer: "cust-1", otherCustomer: "cust-2", vendor: "vend-1" } as const;

export function usd(minorUnits: bigint): Money {
  return createMoney(minorUnits, USD, 2);
}

export function eur(minorUnits: bigint): Money {
  return createMoney(minorUnits, EUR, 2);
}

export function newScope(): SecurityContext {
  const hex = randomBytes(6).toString("hex");
  return {
    tenantId: `t-${hex}`,
    companyId: `c-${hex}`,
    actorType: "human",
    actorId: `actor-${hex}`,
    grantedPermissions: new Map(),
  };
}

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const databaseUrl = env["DATABASE_URL"];
  if (databaseUrl === undefined) {
    throw new Error("DATABASE_URL is required for accounting PostgreSQL tests (superuser URL for a scratch database)");
  }
  const adminUrl = new URL(databaseUrl);
  const dbName = `ozeno_accounting_${randomBytes(6).toString("hex")}`;
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 4 });
  await admin.query(`CREATE DATABASE "${dbName}"`);

  const ownerUrl = new URL(adminUrl);
  ownerUrl.pathname = `/${dbName}`;
  const owner = new Pool({ connectionString: ownerUrl.toString(), max: 4 });
  // Each suite sets ozeno_app's password cluster-wide, so suites must not run concurrently (see root test:pg).
  const appPassword = randomBytes(24).toString("hex");
  await migrateDatabase(owner, { appPassword });

  const appUrl = new URL(ownerUrl);
  appUrl.username = "ozeno_app";
  appUrl.password = appPassword;
  const app = new Pool({ connectionString: appUrl.toString(), max: 10 });
  return { admin, owner, app, dbName };
}

/** pool.end() resolves before server backends exit; a forced drop earlier killed live sockets. */
export async function disposeTestDatabase(test: TestDatabase): Promise<void> {
  await test.app.end();
  await test.owner.end();
  for (let attempt = 0; attempt < 200; attempt++) {
    const open = await test.admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [test.dbName]);
    if (open.rowCount === 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await test.admin.query(`DROP DATABASE IF EXISTS "${test.dbName}" WITH (FORCE)`);
  await test.admin.end();
}

export function tx<T>(test: TestDatabase, ctx: SecurityContext, fn: (db: OzenoDb) => Promise<T>): Promise<T> {
  return withCompanyTransaction(test.app, ctx, fn);
}

/** Runs raw SQL as the application role inside a transaction scoped to `ctx`. */
export async function rawTx<T>(test: TestDatabase, ctx: SecurityContext, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await test.app.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)", [
      ctx.tenantId,
      ctx.companyId,
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Provisions a functional USD company with accounts, parties, FY2026, posting settings and EUR→USD rates. */
export async function provisionCompany(test: TestDatabase, ctx: SecurityContext): Promise<void> {
  await tx(test, ctx, async (db) => {
    await createCompany(db, ctx, { name: "Subledger Test Co", functionalCurrency: "USD", scale: 2 });
    await createAccount(db, ctx, { id: ACCOUNTS.cash, code: "1000", name: "Cash", type: "asset" });
    await createAccount(db, ctx, { id: ACCOUNTS.bank, code: "1010", name: "Bank", type: "asset" });
    await createAccount(db, ctx, { id: ACCOUNTS.ar, code: "1100", name: "Receivables", type: "asset" });
    await createAccount(db, ctx, { id: ACCOUNTS.taxReceivable, code: "1200", name: "Input tax", type: "asset" });
    await createAccount(db, ctx, { id: ACCOUNTS.ap, code: "2100", name: "Payables", type: "liability" });
    await createAccount(db, ctx, { id: ACCOUNTS.taxPayable, code: "2200", name: "Output tax", type: "liability" });
    await createAccount(db, ctx, { id: ACCOUNTS.revenue, code: "4000", name: "Revenue", type: "revenue" });
    await createAccount(db, ctx, { id: ACCOUNTS.fxGain, code: "4900", name: "FX gain", type: "revenue" });
    await createAccount(db, ctx, { id: ACCOUNTS.expense, code: "5000", name: "Expense", type: "expense" });
    await createAccount(db, ctx, { id: ACCOUNTS.fxLoss, code: "5900", name: "FX loss", type: "expense" });
    await createParty(db, ctx, { id: PARTIES.customer, kind: "organization", name: "Customer One" });
    await createParty(db, ctx, { id: PARTIES.otherCustomer, kind: "organization", name: "Customer Two" });
    await createParty(db, ctx, { id: PARTIES.vendor, kind: "organization", name: "Vendor One" });
    await createFiscalPeriod(db, ctx, { id: "FY2026", startDate: "2026-01-01", endDate: "2026-12-31" });
    await savePostingSettings(db, ctx, {
      arAccountId: ACCOUNTS.ar,
      apAccountId: ACCOUNTS.ap,
      taxPayableAccountId: ACCOUNTS.taxPayable,
      taxReceivableAccountId: ACCOUNTS.taxReceivable,
      fxGainAccountId: ACCOUNTS.fxGain,
      fxLossAccountId: ACCOUNTS.fxLoss,
    });
    await saveExchangeRate(db, ctx, {
      id: "eur-usd-feb",
      baseCurrency: "EUR",
      quoteCurrency: "USD",
      rate: "1.1",
      effectiveDate: "2026-02-01",
      source: "test",
    });
    await saveExchangeRate(db, ctx, {
      id: "eur-usd-mar",
      baseCurrency: "EUR",
      quoteCurrency: "USD",
      rate: "1.2",
      effectiveDate: "2026-03-01",
      source: "test",
    });
  });
}

export async function freshCompany(test: TestDatabase): Promise<SecurityContext> {
  const ctx = newScope();
  await provisionCompany(test, ctx);
  return ctx;
}

export function uniqueId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}
