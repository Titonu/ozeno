import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SecurityContext } from "../../src/index.js";
import { createCompany, createParty, recordChanges, withCompanyTransaction } from "../../src/db/index.js";
import { createTestDatabase, disposeTestDatabase, ownerQuery, rawTx, tx, type TestDatabase } from "../../src/db/testing.js";

/** specs/proposals.spec.md §5 and I-PROP-10. */

const ctx: SecurityContext = { tenantId: "t", companyId: "c", actorType: "human", actorId: "u" };
/** Tables that hold no business data. Anything else in the schema must have a recorder. */
const NOT_BUSINESS = ["proposal_previews", "proposal_subjects", "proposals", "schema_migrations"];
let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
  await withCompanyTransaction(test.owner, ctx, (db) => createCompany(db, ctx, { name: "C", functionalCurrency: "USD", scale: 2 }));
}, 120_000);
afterAll(() => disposeTestDatabase(test), 120_000);

describe("I-PROP-10: every business table has a change recorder", () => {
  it("fires for insert, update and delete of every row", async () => {
    const missing = await ownerQuery<{ name: string }>(
      test,
      `SELECT c.relname AS name FROM pg_class c
        WHERE c.relnamespace = 'ozeno'::regnamespace AND c.relkind IN ('r', 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'record_change'
                            AND t.tgfoid = 'ozeno.record_change()'::regprocedure AND t.tgenabled = 'O'
                            -- row level, after, insert + delete + update
                            AND t.tgtype = 1 + 4 + 8 + 16)
        ORDER BY 1`,
    );
    expect(missing.map((row) => row.name)).toEqual(NOT_BUSINESS);
  });
});

describe("the recorder", () => {
  it("keeps exact values, before and after, in order, and leaves nothing for the next transaction", async () => {
    const { changes } = await tx(test, ctx, (db) =>
      recordChanges(db, async () => {
        await createParty(db, ctx, { id: "p1", kind: "person", name: "One" });
        const { rows } = await db.execute("SELECT 1");
        return rows.length;
      }),
    );
    expect(changes.filter((change) => change.table === "parties")).toEqual([
      { table: "parties", before: null, after: expect.objectContaining({ id: "p1", name: "One", email: null, is_active: "true" }) as unknown },
    ]);
    const raw = await rawTx(test, ctx, async (client) => {
      await client.query("SELECT set_config('app.record_changes', 'on', true)");
      await client.query("INSERT INTO ozeno.exchange_rates (tenant_id, company_id, id, base_currency, quote_currency, rate, effective_date, source) VALUES ('t', 'c', 'r', 'USD', 'IDR', 123456789012345678.123456789012, '2026-01-01', 'x')");
      await client.query("UPDATE ozeno.parties SET name = name");
      await client.query("UPDATE ozeno.parties SET name = 'Two'");
      return (await client.query<{ n: string; one: string }>("SELECT current_setting('app.change_count') AS n, current_setting('app.change_1') AS one")).rows[0];
    });
    expect(raw?.n).toBe("2");
    expect(raw?.one).toContain('"123456789012345678.123456789012"');
    const left = await test.app.query("SELECT 1 FROM pg_settings WHERE name LIKE 'app.%' AND setting <> ''");
    expect(left.rowCount).toBe(0);
  });

  it("records nothing unless it is switched on", async () => {
    const count = await rawTx(test, ctx, async (client) => {
      await client.query("UPDATE ozeno.parties SET name = 'Three'");
      return (await client.query<{ n: string | null }>("SELECT current_setting('app.change_count', true) AS n")).rows[0]?.n;
    });
    expect(count ?? "").toBe("");
  });
});
