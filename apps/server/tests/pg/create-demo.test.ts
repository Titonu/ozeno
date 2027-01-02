import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { call, createUser, grant, signIn, type AppHandle } from "./fixtures.js";

/** `admin create-demo` as people run it (specs/demo-company.spec.md §3, §7, DEMO-11). */

const TSX = fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url));
const ADMIN = fileURLToPath(new URL("../../src/admin.ts", import.meta.url));
const PASSWORD = "correct horse battery";
/** An owner login that may create a company and accounts, and cannot touch any business table. */
const LIMITED = `demo_limited_${randomBytes(4).toString("hex")}`;
const LIMITED_PASSWORD = randomBytes(16).toString("hex");

let test: TestDatabase;
let app: AppHandle;
let ownerUrl: string;
let appUrl: string;
let limitedUrl: string;

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app }).app;
  const owner = new URL(env["DATABASE_URL"]!);
  owner.pathname = `/${test.dbName}`;
  ownerUrl = owner.toString();
  appUrl = (test.app as unknown as { options: { connectionString: string } }).options.connectionString;
  await test.owner.query(`CREATE ROLE ${LIMITED} LOGIN BYPASSRLS PASSWORD '${LIMITED_PASSWORD}'`);
  await test.owner.query(`GRANT USAGE ON SCHEMA ozeno, ozeno_auth TO ${LIMITED}`);
  await test.owner.query(`GRANT SELECT, INSERT ON ozeno.companies, ozeno.audit_events, ozeno_auth.users, ozeno_auth.memberships, ozeno_auth.auth_events TO ${LIMITED}`);
  await test.owner.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ozeno, ozeno_auth TO ${LIMITED}`);
  const limited = new URL(ownerUrl);
  limited.username = LIMITED;
  limited.password = LIMITED_PASSWORD;
  limitedUrl = limited.toString();
}, 180_000);

afterAll(async () => {
  await test.owner.query(`DROP OWNED BY ${LIMITED}`);
  await test.owner.query(`DROP ROLE ${LIMITED}`);
  await disposeTestDatabase(test);
}, 180_000);

interface Logins {
  readonly owner?: string;
  /** Null leaves DATABASE_URL out. */
  readonly app?: string | null;
}

function run(args: readonly string[], input: string, logins: Logins = {}) {
  const variables: Record<string, string | undefined> = { ...env, DATABASE_OWNER_URL: logins.owner ?? ownerUrl };
  const application = logins.app === undefined ? appUrl : logins.app;
  if (application === null) {
    delete variables["DATABASE_URL"];
  } else {
    variables["DATABASE_URL"] = application;
  }
  return spawnSync(TSX, [ADMIN, ...args], { input, encoding: "utf8", env: variables });
}

const createDemo = (args: readonly string[], input: string, logins: Logins = {}) => run(["create-demo", ...args], input, logins);

const companies = async (): Promise<readonly string[]> => (await test.owner.query<{ id: string }>("SELECT company_id AS id FROM ozeno.companies ORDER BY 1")).rows.map((row) => row.id);
const count = async (table: string, company: string): Promise<number> =>
  Number((await test.owner.query<{ n: string }>(`SELECT count(*) AS n FROM ozeno."${table}" WHERE company_id = $1`, [company])).rows[0]?.n);

describe("admin create-demo", () => {
  it("creates nothing when something is wrong with the request", async () => {
    const refused = [
      createDemo([], `${PASSWORD}\n`, { app: null }),
      createDemo([], `${PASSWORD}\n`, { app: ownerUrl }),
      createDemo(["--today", "1999-06-01"], `${PASSWORD}\n`),
      createDemo(["--today", "2026-02-30"], `${PASSWORD}\n`),
      createDemo(["--chapters", "nope"], `${PASSWORD}\n`),
      createDemo(["--password", PASSWORD], ""),
      createDemo([], "short\n"),
    ];
    expect(refused.map((each) => each.status)).toEqual(refused.map(() => 1));
    expect(refused[0]?.stderr).toMatch(/DATABASE_URL is required/);
    expect(refused[1]?.stderr).toMatch(/superuser|BYPASSRLS/);
    expect(await companies()).toEqual([]);
  }, 180_000);

  it("DEMO-11: builds with an owner login that cannot read or write any business table", async () => {
    const built = createDemo(["--today", "2026-10-15"], `${PASSWORD}\n`, { owner: limitedUrl });
    expect([built.status, built.stderr]).toEqual([0, ""]);
    expect(built.stdout).toMatch(/Demo company demo\/kayu-raya: built/);
    expect(await count("parties", "kayu-raya")).toBe(25);
    expect(await count("journal_entries", "kayu-raya")).toBeGreaterThan(30);
  }, 120_000);

  it("gives the one password to all five people, each in their role", async () => {
    const answers: Record<string, number> = {};
    for (const [who, action] of [["sari", "company.setup"], ["budi", "accounting.account.create"], ["dewi", "crm.contact.create"], ["agus", "inventory.product.create"], ["rina", "crm.contact.create"]] as const) {
      const cookie = await signIn(app, `${who}@kayuraya.example`, PASSWORD);
      expect((await call(app, "/api/v1/dashboard", { cookie, tenant: "demo", company: "kayu-raya" })).status).toBe(200);
      // An empty input is refused as bad input for those who may run the action, and with 403 for those who may not.
      answers[who] = (await call(app, `/api/v1/actions/${action}`, { method: "POST", body: {}, cookie, tenant: "demo", company: "kayu-raya" })).status;
    }
    expect(answers["rina"]).toBe(403);
    expect(Object.values(answers).filter((status) => status === 403)).toHaveLength(1);
  }, 120_000);

  it("answers already-present on a second run, also after someone was invited", async () => {
    const again = createDemo([], "");
    expect([again.status, again.stdout.split("\n")[0]]).toEqual([0, "Demo company demo/kayu-raya: already-present"]);
    await grant(test, await createUser(test, "guest@x.test", PASSWORD), "demo", "kayu-raya", "viewer");
    const invited = createDemo([], "");
    expect([invited.status, invited.stdout.split("\n")[0]]).toEqual([0, "Demo company demo/kayu-raya: already-present"]);
  }, 120_000);

  it("reuses the cast's accounts for a second demo company and says they keep their password", async () => {
    const second = createDemo(["--company", "kayu-raya-2", "--today", "2027-01-02"], "");
    expect([second.status, second.stderr]).toEqual([0, ""]);
    expect(second.stdout).toMatch(/existed already and keep their own password: sari@kayuraya\.example/);
    expect(second.stdout).toMatch(/demo\/kayu-raya-2: built/);
    await signIn(app, "sari@kayuraya.example", PASSWORD);
  }, 120_000);

  it("refuses a company that is not the demo's, and one whose cast changed", async () => {
    await test.owner.query("UPDATE ozeno_auth.memberships SET role = 'viewer' WHERE company_id = 'kayu-raya' AND user_id = (SELECT id FROM ozeno_auth.users WHERE email = 'agus@kayuraya.example')");
    const changed = createDemo([], "");
    expect(changed.status).toBe(1);
    expect(changed.stderr).toMatch(/without the demo's five people/);

    const other = run(["create-company", "--tenant", "demo", "--company", "shop", "--name", "Shop", "--currency", "IDR", "--scale", "0", "--email", "boss@x.test"], `${PASSWORD}\n`);
    expect(other.status).toBe(0);
    const foreign = createDemo(["--company", "shop"], "");
    expect(foreign.status).toBe(1);
    expect(foreign.stderr).toMatch(/without the demo's five people/);
    expect(await count("accounts", "shop")).toBe(0);
  }, 120_000);
});
