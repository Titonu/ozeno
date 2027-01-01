import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeTrialBalance } from "@ozeno/accounting";
import { loadJournalEntries } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "../../src/seed.js";
import { provisionCompany } from "./fixtures.js";
import type { SecurityContext } from "@ozeno/kernel";

/**
 * Recorded from the pre-cutover server's createSeededWorkspaceState (3 journal entries). The seeded
 * ledger must reproduce these exact totals and per-account balances.
 */
const RECORDED_OLD_SEED = {
  entryCount: 3,
  totalDebits: "3140000",
  accounts: [
    { accountId: "1100-ar", debit: "2640000", credit: "0" },
    { accountId: "1400-inventory", debit: "250000", credit: "0" },
    { accountId: "2100-ap", debit: "0", credit: "250000" },
    { accountId: "2150-stock-interim", debit: "250000", credit: "250000" },
    { accountId: "2200-tax-out", debit: "0", credit: "240000" },
    { accountId: "4000-rev", debit: "0", credit: "2400000" },
  ],
} as const;

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
  await provisionCompany(test, DEMO_TENANT_ID, DEMO_COMPANY_ID, "Ozeno HQ");
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

const demoCtx: SecurityContext = {
  tenantId: DEMO_TENANT_ID,
  companyId: DEMO_COMPANY_ID,
  actorType: "human",
  actorId: "system-seed",
  grantedPermissions: new Map(),
};

describe("demo seed reproduces the pre-cutover ledger", () => {
  it("seeds once through module commands and matches the recorded trial balance exactly", async () => {
    const result = await seedDemoWorkspace(test.app, demoCtx);
    expect(result).toBe("seeded");

    const entries = await tx(test, demoCtx, (db) => loadJournalEntries(db, demoCtx));
    const trial = computeTrialBalance(entries);
    expect(entries).toHaveLength(RECORDED_OLD_SEED.entryCount);
    expect(trial.totalDebits.toString()).toBe(RECORDED_OLD_SEED.totalDebits);
    expect(trial.totalCredits.toString()).toBe(RECORDED_OLD_SEED.totalDebits);
    const accounts = trial.accounts
      .map((a) => ({ accountId: a.accountId, debit: a.debitTotal.toString(), credit: a.creditTotal.toString() }))
      .sort((a, b) => a.accountId.localeCompare(b.accountId));
    expect(accounts).toEqual([...RECORDED_OLD_SEED.accounts].sort((a, b) => a.accountId.localeCompare(b.accountId)));
  });

  it("is a no-op when the demo data is already present", async () => {
    expect(await seedDemoWorkspace(test.app, demoCtx)).toBe("already-present");
    const entries = await tx(test, demoCtx, (db) => loadJournalEntries(db, demoCtx));
    expect(entries).toHaveLength(RECORDED_OLD_SEED.entryCount);
  });

  it("refuses to seed a company that has not been created", async () => {
    await expect(
      seedDemoWorkspace(test.app, { ...demoCtx, companyId: "company-missing" }),
    ).rejects.toThrow(/not provisioned|not found/i);
  });
});
