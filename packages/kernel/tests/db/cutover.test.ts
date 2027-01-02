import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { env } from "node:process";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../../src/index.js";
import { createAccount, loadAuditChain, migrateDatabase, withCompanyTransaction } from "../../src/db/index.js";

const LEGACY_TABLES = [
  "kernel_journal_entries",
  "kernel_journal_lines",
  "kernel_agent_proposals",
  "kernel_records",
  "workspace_snapshots",
] as const;

let admin: Pool;
let owner: Pool;
let dbName: string;

/** pool.end() resolves before the server's side has closed; a forced drop before that kills live sockets. */
async function dropDatabase(name: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const open = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name]);
    if (open.rowCount === 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

beforeAll(async () => {
  const databaseUrl = env["DATABASE_URL"];
  if (databaseUrl === undefined) {
    throw new Error("DATABASE_URL is required for the cutover test (superuser URL for a scratch database)");
  }
  const adminUrl = new URL(databaseUrl);
  dbName = `ozeno_cutover_${randomBytes(6).toString("hex")}`;
  admin = new Pool({ connectionString: adminUrl.toString(), max: 2 });
  await admin.query(`CREATE DATABASE "${dbName}"`);
  const ownerUrl = new URL(adminUrl);
  ownerUrl.pathname = `/${dbName}`;
  owner = new Pool({ connectionString: ownerUrl.toString(), max: 2 });
  for (const table of LEGACY_TABLES) {
    await owner.query(`CREATE TABLE public.${table} (id text PRIMARY KEY)`);
    await owner.query(`INSERT INTO public.${table} (id) VALUES ('pre-cutover-row')`);
  }
}, 120_000);

afterAll(async () => {
  await owner?.end();
  if (admin !== undefined) {
    await dropDatabase(dbName);
    await admin.end();
  }
}, 120_000);

describe("0004_drop_legacy: the pre-foundation tables are removed by migration, not by hand", () => {
  it("drops the legacy public tables that exist before migrations run and keeps the ozeno schema", async () => {
    const result = await migrateDatabase(owner);
    expect(result.applied).toContain("0004_drop_legacy.sql");

    const remaining = await owner.query<{ name: string | null }>(
      `SELECT to_regclass('public.' || t) AS name FROM unnest($1::text[]) AS t`,
      [[...LEGACY_TABLES]],
    );
    expect(remaining.rows.map((row) => row.name)).toEqual(LEGACY_TABLES.map(() => null));

    const ledger = await owner.query<{ present: boolean }>("SELECT to_regclass('ozeno.journal_entries') IS NOT NULL AS present");
    expect(ledger.rows[0]?.present).toBe(true);
  });

  it("is a no-op when the legacy tables are already absent (rerun and fresh databases)", async () => {
    const rerun = await migrateDatabase(owner);
    expect(rerun.applied).toEqual([]);
    const legacy = await owner.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [[...LEGACY_TABLES]],
    );
    expect(legacy.rows[0]?.n).toBe("0");
  });
});

describe("0006_hardening: a database with old audit events keeps them valid", () => {
  it("applies over existing events, which still verify together with new ones", async () => {
    // Its own database: the events must exist before 0006 runs.
    const name = `ozeno_upgrade_${randomBytes(6).toString("hex")}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = new URL(env["DATABASE_URL"] ?? "");
    url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: url.toString(), max: 2 });
    try {
      await pool.query("CREATE SCHEMA ozeno");
      await pool.query("CREATE TABLE ozeno.schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
      const dir = new URL("../../migrations/", import.meta.url);
      const files = (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort();
      for (const file of files.filter((candidate) => candidate < "0006")) {
        await pool.query(await readFile(new URL(file, dir), "utf8"));
      }
      await pool.query("INSERT INTO ozeno.companies (tenant_id, company_id, name, functional_currency, scale) VALUES ('t', 'c', 'Old Co', 'USD', 2)");
      await pool.query(
        `INSERT INTO ozeno.audit_events (tenant_id, company_id, seq, entity, record_id, actor_id, action, payload_hash, prev_hash, hash, created_at)
         VALUES ('t', 'c', 1, 'invoice', 'inv-1', 'user-1', 'create', 'sha256:aaa', $1, $2, '2026-12-31T00:00:00.000Z')`,
        [`sha256:${"0".repeat(64)}`, "sha256:42f9239cf5f6b7c5b4aef779bb87dd13908acf842001131fd558ad82e37f9004"],
      );
      for (const file of files.filter((candidate) => candidate >= "0006")) {
        await pool.query(await readFile(new URL(file, dir), "utf8"));
      }

      const ctx = { tenantId: "t", companyId: "c", actorType: "human", actorId: "user-1" } as const;
      await withCompanyTransaction(pool, ctx, (db) => createAccount(db, ctx, { id: "cash", code: "1000", name: "Cash", type: "asset" }));
      const chain = await withCompanyTransaction(pool, ctx, (db) => loadAuditChain(db, ctx));
      expect(chain.map((event) => event.format)).toEqual([1, 2]);
      expect(verifyAuditChain(chain)).toBe(true);
    } finally {
      await pool.end();
      await dropDatabase(name);
    }
  }, 60_000);
});

describe("0019_sign_in_limits: a database with old password resets", () => {
  it("names the owner of the newest link made before each reset", async () => {
    const name = `ozeno_resets_${randomBytes(6).toString("hex")}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = new URL(env["DATABASE_URL"] ?? "");
    url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: url.toString(), max: 1 });
    try {
      await pool.query("CREATE SCHEMA ozeno");
      await pool.query("CREATE TABLE ozeno.schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
      const dir = new URL("../../migrations/", import.meta.url);
      for (const file of (await readdir(dir)).filter((candidate) => candidate.endsWith(".sql") && candidate < "0019").sort()) {
        await pool.query(await readFile(new URL(file, dir), "utf8"));
      }
      await pool.query(`INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id) VALUES
        ('reset_link_created', 'a@x.test', 'first'), ('reset_link_created', 'a@x.test', 'second'), ('reset_link_created', 'b@x.test', 'other'),
        ('password_reset', 'a@x.test', 'a'), ('reset_link_created', 'a@x.test', 'later'), ('password_reset', 'c@x.test', 'c')`);
      await pool.query(await readFile(new URL("0019_sign_in_limits.sql", dir), "utf8"));
      const made = await pool.query("SELECT email, link_by FROM ozeno_auth.auth_events WHERE action = 'password_reset' OR link_by IS NOT NULL ORDER BY seq");
      expect(made.rows).toEqual([{ email: "a@x.test", link_by: "second" }, { email: "c@x.test", link_by: null }]);
    } finally {
      await pool.end();
      await dropDatabase(name);
    }
  }, 60_000);
});

describe("0020_company_list: a database with companies", () => {
  it("lists the old and the new ones, for an owner that is not a superuser", async () => {
    const suffix = randomBytes(6).toString("hex");
    const name = `ozeno_companies_${suffix}`;
    const password = randomBytes(12).toString("hex");
    await admin.query(`CREATE ROLE "${name}" LOGIN CREATEROLE NOSUPERUSER PASSWORD '${password}'`);
    await admin.query(`CREATE DATABASE "${name}" OWNER "${name}"`);
    const url = new URL(env["DATABASE_URL"] ?? "");
    url.pathname = `/${name}`;
    const root = new Pool({ connectionString: url.toString(), max: 1 });
    url.username = name;
    url.password = password;
    const owner = new Pool({ connectionString: url.toString(), max: 1 });
    try {
      await owner.query("CREATE SCHEMA ozeno");
      await owner.query("CREATE TABLE ozeno.schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
      const dir = new URL("../../migrations/", import.meta.url);
      const add = (company: string) => root.query("INSERT INTO ozeno.companies (tenant_id, company_id, name, functional_currency, scale) VALUES ('t', $1, 'Co', 'USD', 2)", [company]);
      for (const file of (await readdir(dir)).filter((candidate) => candidate.endsWith(".sql") && candidate < "0020").sort()) {
        await owner.query(await readFile(new URL(file, dir), "utf8"));
      }
      await add("old");
      await owner.query(await readFile(new URL("0020_company_list.sql", dir), "utf8"));
      await add("new");
      expect((await owner.query("SELECT company_id FROM ozeno.companies")).rows).toEqual([]);
      expect((await owner.query("SELECT * FROM ozeno_auth.all_companies()")).rows).toEqual([{ tenant_id: "t", company_id: "new" }, { tenant_id: "t", company_id: "old" }]);
    } finally {
      await owner.end();
      await root.end();
      await dropDatabase(name);
      await admin.query(`DROP ROLE "${name}"`);
    }
  }, 60_000);
});

describe("0009_orders and 0010_deliveries: a database with old orders", () => {
  it("numbers them in date order per company, as an owner that is not a superuser, and goes on from there", async () => {
    const suffix = randomBytes(6).toString("hex");
    const name = `ozeno_numbers_${suffix}`;
    const role = `ozeno_numbers_${suffix}`;
    const password = randomBytes(12).toString("hex");
    await admin.query(`CREATE ROLE "${role}" LOGIN CREATEROLE NOSUPERUSER PASSWORD '${password}'`);
    await admin.query(`CREATE DATABASE "${name}" OWNER "${role}"`);
    const url = new URL(env["DATABASE_URL"] ?? "");
    url.pathname = `/${name}`;
    const root = new Pool({ connectionString: url.toString(), max: 1 });
    url.username = role;
    url.password = password;
    const migrator = new Pool({ connectionString: url.toString(), max: 1 });
    try {
      const dir = new URL("../../migrations/", import.meta.url);
      for (const file of (await readdir(dir)).filter((candidate) => candidate.endsWith(".sql") && candidate < "0009").sort()) {
        // 0005 needs the table that the runner makes before it starts.
        if (file.startsWith("0001")) {
          await migrator.query("CREATE SCHEMA ozeno");
          await migrator.query("CREATE TABLE ozeno.schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
        }
        await migrator.query(await readFile(new URL(file, dir), "utf8"));
      }
      const order = (company: string, id: string, date: string) =>
        root.query(`INSERT INTO ozeno.sales_orders (tenant_id, company_id, id, party_id, currency, scale, order_date, status) VALUES ('t', $1, $2, 'p', 'USD', 2, $3, 'draft')`, [company, id, date]);
      for (const company of ["a", "b"]) {
        await root.query("INSERT INTO ozeno.companies (tenant_id, company_id, name, functional_currency, scale) VALUES ('t', $1, 'Old Co', 'USD', 2)", [company]);
        await root.query("INSERT INTO ozeno.parties (tenant_id, company_id, id, kind, name) VALUES ('t', $1, 'p', 'person', 'P')", [company]);
      }
      await order("a", "x-late", "2026-05-01");
      await order("a", "z-early", "2026-04-01");
      await order("a", "a-late", "2026-05-01");
      await order("b", "only", "2026-06-01");
      await root.query("INSERT INTO ozeno.accounts (tenant_id, company_id, id, code, name, type) VALUES ('t', 'a', 'rev', '4000', 'Sales', 'revenue')");
      await root.query(`INSERT INTO ozeno.sales_order_lines (tenant_id, company_id, order_id, line_no, description, quantity, unit_price, discount_bps, tax_rate_bps, revenue_account_id) VALUES ('t', 'a', 'z-early', 1, 'Work', 2, 5, 0, 0, 'rev')`);
      await root.query("INSERT INTO ozeno.purchase_orders (tenant_id, company_id, id, vendor_party_id, currency, scale, order_date, status) VALUES ('t', 'a', 'po', 'p', 'USD', 2, '2026-04-01', 'rfq')");

      await migrator.query("BEGIN");
      await migrator.query(await readFile(new URL("0009_orders.sql", dir), "utf8"));
      await migrator.query(await readFile(new URL("0010_deliveries.sql", dir), "utf8"));
      await migrator.query("COMMIT");

      const numbers = async () => (await root.query<{ n: string }>("SELECT company_id || ' ' || id || ' ' || number AS n FROM ozeno.sales_orders ORDER BY company_id, number")).rows.map((row) => row.n);
      expect(await numbers()).toEqual(["a z-early 1", "a a-late 2", "a x-late 3", "b only 1"]);
      await root.query("SELECT set_config('app.tenant_id', 't', false), set_config('app.company_id', 'a', false)");
      await order("a", "new", "2026-01-01");
      expect(await numbers()).toContain("a new 4");
      const old = await root.query("SELECT product_id, delivered_qty::text FROM ozeno.sales_order_lines");
      expect(old.rows).toEqual([{ product_id: null, delivered_qty: "0.000000" }]);
      const forced = await root.query<{ relname: string }>(
        "SELECT relname FROM pg_class WHERE relname IN ('sales_orders', 'purchase_orders', 'number_counters') AND relrowsecurity AND relforcerowsecurity ORDER BY 1",
      );
      expect(forced.rows.map((row) => row.relname)).toEqual(["number_counters", "purchase_orders", "sales_orders"]);
      await expect(root.query("UPDATE ozeno.sales_orders SET number = 50 WHERE id = 'new'")).rejects.toThrow(/Only the status/);
    } finally {
      await migrator.end();
      await root.end();
      await dropDatabase(name);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    }
  }, 60_000);
});
