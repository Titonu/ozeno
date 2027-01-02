import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "../../src/db/testing.js";

/** specs/assurance.spec.md section 3 and I-ASR-02. */

/** Holds the names of migrations and no tenant's data. The application login cannot read it. */
const NO_TENANT_DATA = "schema_migrations";
const NOTHING = "SELECT 1";
let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);
afterAll(() => disposeTestDatabase(test), 120_000);

/**
 * Tables in `ozeno` that a query could read across companies. Policies are joined with OR, so every one of them must
 * hold the company scope. A view or a foreign table has no policy of its own, so it counts as unprotected.
 */
async function unprotected(db: PoolClient): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c
      WHERE c.relnamespace = 'ozeno'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relname <> $1
        AND NOT (c.relkind IN ('r', 'p') AND c.relrowsecurity AND c.relforcerowsecurity
          AND EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'ozeno' AND p.tablename = c.relname)
          AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'ozeno' AND p.tablename = c.relname
            AND (p.qual IS DISTINCT FROM 'ozeno.in_scope(tenant_id, company_id)'
              OR p.with_check IS DISTINCT FROM 'ozeno.in_scope(tenant_id, company_id)')))
      ORDER BY 1`,
    [NO_TENANT_DATA],
  );
  return rows.map((row) => row.name);
}

/** Tables, views and columns that `ozeno_app` can reach without going through a function. */
async function reachable(db: PoolClient): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT c.oid::regclass::text AS name FROM pg_class c
      WHERE (c.relnamespace = 'ozeno_auth'::regnamespace OR c.oid = 'ozeno.schema_migrations'::regclass)
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND (has_table_privilege('ozeno_app', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          OR has_any_column_privilege('ozeno_app', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
      ORDER BY 1`,
  );
  return rows.map((row) => row.name);
}

/**
 * What a check finds after `change`, which is then undone. PostgreSQL leaves the schema off a name that the search path
 * finds, and a login called `ozeno` has the schema `ozeno` on its path, so the path is fixed here.
 */
async function after(change: string, check: (db: PoolClient) => Promise<string[]>): Promise<string[]> {
  const client = await test.owner.connect();
  try {
    await client.query("BEGIN");
    await client.query(change);
    await client.query("SET LOCAL search_path = pg_catalog");
    return await check(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe("I-ASR-02: every table is protected by the database itself", () => {
  it("forces row-level security with the company scope on every table in ozeno", async () => {
    const { rows } = await test.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'ozeno'");
    expect(rows[0]?.n).toBeGreaterThan(30);
    expect(await after(NOTHING, unprotected)).toEqual([]);
  });

  it("lets ozeno_app reach no table in ozeno_auth directly", async () => {
    const { rows } = await test.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'ozeno_auth'");
    expect(rows[0]?.n).toBeGreaterThan(8);
    expect(await after(NOTHING, reachable)).toEqual([]);
  });

  it.each([
    ["a new table without a policy", "CREATE TABLE ozeno.leak (tenant_id text, company_id text)", "leak"],
    ["security that is not forced on the owner", "ALTER TABLE ozeno.parties NO FORCE ROW LEVEL SECURITY", "parties"],
    ["security switched off", "ALTER TABLE ozeno.parties DISABLE ROW LEVEL SECURITY", "parties"],
    ["a second policy that lets everything through", "CREATE POLICY open ON ozeno.parties USING (true)", "parties"],
    ["a view, which reads as its owner", "CREATE VIEW ozeno.leak AS SELECT * FROM ozeno.parties", "leak"],
  ])("notices %s", async (_what, change, name) => {
    expect(await after(change, unprotected)).toEqual([name]);
  });

  it.each([
    ["a grant on a table", "GRANT SELECT ON ozeno_auth.sessions TO ozeno_app", "ozeno_auth.sessions"],
    ["a grant on one column", "GRANT SELECT (email) ON ozeno_auth.users TO ozeno_app", "ozeno_auth.users"],
    ["a grant to everyone", "GRANT DELETE ON ozeno_auth.auth_events TO PUBLIC", "ozeno_auth.auth_events"],
  ])("notices %s", async (_what, change, name) => {
    expect(await after(change, reachable)).toEqual([name]);
  });
});
