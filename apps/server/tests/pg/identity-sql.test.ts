import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { deriveWithParams, sha256, UnsupportedPasswordParamsError } from "../../src/password.js";
import { call, createUser, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

const PASSWORD = "correct horse battery";
const RANDOM_HASH = (): Buffer => sha256(randomBytes(32));

let test: TestDatabase;
let app: AppHandle;

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app }).app;
  await provisionCompany(test, "tenant-a", "company-a", "Company A");
  await provisionCompany(test, "tenant-b", "company-b", "Company B");
  const ownerA = await createUser(test, "owner@a.test", PASSWORD);
  await grant(test, ownerA, "tenant-a", "company-a", "owner");
  const ownerB = await createUser(test, "owner@b.test", PASSWORD);
  await grant(test, ownerB, "tenant-b", "company-b", "owner");
  // A user who belongs to both companies, and one who belongs to A alone.
  const shared = await createUser(test, "shared@x.test", PASSWORD);
  await grant(test, shared, "tenant-a", "company-a", "viewer");
  await grant(test, shared, "tenant-b", "company-b", "viewer");
  const alone = await createUser(test, "alone@a.test", PASSWORD);
  await grant(test, alone, "tenant-a", "company-a", "viewer");
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

/** Runs SQL as the application role with no session: the only access it should have is through functions. */
async function asApp(sql: string, params: readonly unknown[] = []) {
  return test.app.query(sql, [...params]);
}

describe("I-AUTH-04: ozeno_app reaches password hashes and sessions only through narrow functions", () => {
  it("cannot select from any ozeno_auth table, password digests included", async () => {
    for (const table of ["users", "memberships", "sessions", "login_failures", "login_addresses", "refusal_counts", "auth_events", "settings", "invitations", "password_resets", "push_subscriptions", "push_keys"]) {
      await expect(asApp(`SELECT * FROM ozeno_auth.${table}`)).rejects.toThrow(/permission denied/);
    }
    await expect(asApp("SELECT password_digest FROM ozeno_auth.users")).rejects.toThrow(/permission denied/);
  });

  it("cannot call the internal owner check or the session lookup directly", async () => {
    await expect(asApp("SELECT ozeno_auth.require_owner($1, 'tenant-a', 'company-a')", [RANDOM_HASH()])).rejects.toThrow(/permission denied/);
    await expect(asApp("SELECT ozeno_auth.session_user_id($1)", [RANDOM_HASH()])).rejects.toThrow(/permission denied/);
    for (const internal of ["log_account_event('login', 'x', true)", "count_refusal('agent_token')", "wait_key('x')", "address_slot('x')", "address_failed('x')", "sign_in_wait('x', '')"]) {
      await expect(asApp(`SELECT ozeno_auth.${internal}`)).rejects.toThrow(/permission denied/);
    }
  });

  it("cannot invite or change a role without an owner session, or call the internal helpers", async () => {
    await expect(
      asApp("SELECT ozeno_auth.create_invitation($1, 'tenant-a', 'company-a', 'intruder@x.test', 'owner', $2)", [RANDOM_HASH(), RANDOM_HASH()]),
    ).rejects.toThrow(/Only an owner can manage members/);
    await expect(asApp("SELECT ozeno_auth.join_company('any', 'any')")).rejects.toThrow(/permission denied/);
    await expect(asApp("SELECT ozeno_auth.open_invitation($1)", [RANDOM_HASH()])).rejects.toThrow(/permission denied/);
    await expect(asApp("SELECT ozeno_auth.set_member_role($1, 'tenant-a', 'company-a', 'anyone', 'owner')", [RANDOM_HASH()])).rejects.toThrow(
      /Only an owner can manage members/,
    );
  });

  it("answers the same unknown-email challenge every time, and a different one per address", async () => {
    const first = await asApp("SELECT encode(salt, 'hex') AS salt, params FROM ozeno_auth.login_challenge('nobody@x.test')");
    const second = await asApp("SELECT encode(salt, 'hex') AS salt, params FROM ozeno_auth.login_challenge('nobody@x.test')");
    const other = await asApp("SELECT encode(salt, 'hex') AS salt FROM ozeno_auth.login_challenge('someone@x.test')");
    expect(first.rows[0]).toEqual(second.rows[0]);
    const [known] = first.rows as { salt: string; params: string }[];
    const [unlike] = other.rows as { salt: string }[];
    expect(known?.salt).not.toEqual(unlike?.salt);
    expect(known?.params).toBe("scrypt:32768:8:3");
  });
});

describe("I-AUTH-03 and owner scope: an owner of one company cannot act on another", () => {
  it("refuses an owner of A who asks to change members of B", async () => {
    const cookieA = await signIn(app, "owner@a.test", PASSWORD);
    const res = await call(app, "/api/v1/members", { cookie: cookieA, tenant: "tenant-b", company: "company-b" });
    expect(res.status).toBe(403);
  });

  it("refuses, at the database, a direct owner-of-A call against company B", async () => {
    const ownerAToken = await signIn(app, "owner@a.test", PASSWORD);
    const tokenHash = sha256(Buffer.from(ownerAToken.replace("ozeno_session=", ""), "base64url"));
    const alone = (await test.owner.query<{ id: string }>("SELECT id FROM ozeno_auth.users WHERE email = 'alone@a.test'")).rows[0]!.id;
    await expect(
      asApp("SELECT ozeno_auth.set_member_role($1, 'tenant-b', 'company-b', $2, 'owner')", [tokenHash, alone]),
    ).rejects.toThrow(/Only an owner can manage members/);
  });

});

describe("last owner protection", () => {
  it("refuses to demote the only owner, at the database and through the API", async () => {
    const cookieB = await signIn(app, "owner@b.test", PASSWORD);
    const owner = (await test.owner.query<{ id: string }>("SELECT id FROM ozeno_auth.users WHERE email = 'owner@b.test'")).rows[0]!.id;
    const res = await call(app, `/api/v1/members/${owner}/role`, { method: "POST", body: { role: "viewer" }, cookie: cookieB, tenant: "tenant-b", company: "company-b" });
    expect(res.status).toBe(409);
    const owners = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno_auth.memberships WHERE tenant_id = 'tenant-b' AND role = 'owner'");
    expect(owners.rows[0]?.n).toBe("1");
  });

  it("lets exactly one of two concurrent demotions of a two-owner company commit", async () => {
    await provisionCompany(test, "tenant-pair", "company-pair", "Pair Co");
    const first = await createUser(test, "pair-one@x.test", PASSWORD);
    const second = await createUser(test, "pair-two@x.test", PASSWORD);
    await grant(test, first, "tenant-pair", "company-pair", "owner");
    await grant(test, second, "tenant-pair", "company-pair", "owner");
    const cookieOne = await signIn(app, "pair-one@x.test", PASSWORD);
    const cookieTwo = await signIn(app, "pair-two@x.test", PASSWORD);
    const scope = { tenant: "tenant-pair", company: "company-pair" };

    const [demoteSecond, demoteFirst] = await Promise.all([
      call(app, `/api/v1/members/${second}/role`, { method: "POST", body: { role: "viewer" }, cookie: cookieOne, ...scope }),
      call(app, `/api/v1/members/${first}/role`, { method: "POST", body: { role: "viewer" }, cookie: cookieTwo, ...scope }),
    ]);
    // The second demotion's actor was demoted by the first, so it is refused as a non-owner (403).
    // Either way exactly one owner remains, which is the invariant under test.
    expect([demoteSecond.status, demoteFirst.status].sort()).toEqual([200, 403]);
    const owners = await test.owner.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno_auth.memberships WHERE tenant_id = 'tenant-pair' AND role = 'owner'");
    expect(owners.rows[0]?.n).toBe("1");
  }, 120_000);
});

describe("passwords and decoys", () => {
  it("refuses an unsupported stored parameter set before deriving anything", async () => {
    await expect(deriveWithParams("correct horse battery", randomBytes(16), "scrypt:65536:8:3")).rejects.toBeInstanceOf(UnsupportedPasswordParamsError);
  });

  it("answers an unknown email and a wrong password with the same status and body", async () => {
    const unknown = await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "nobody-anywhere@x.test", password: "wrong wrong wrong" } });
    const wrong = await call(app, "/api/v1/auth/login", { method: "POST", body: { email: "owner@a.test", password: "wrong wrong wrong" } });
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toBe(await wrong.text());
  });
});
