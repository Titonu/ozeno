import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { pendingMigrations } from "@ozeno/kernel/db";
import { createOzenoApp } from "../../src/app.js";
import { call, createUser, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

const PASSWORD = "correct horse battery";
const OTHER = "another correct horse";
const A = { tenant: "tenant-a", company: "company-a" };
const B = { tenant: "tenant-b", company: "company-b" };

let test: TestDatabase;
let app: AppHandle;
let ownerA: string;
let ownerB: string;

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app }).app;
  await provisionCompany(test, A.tenant, A.company, "Company A");
  await provisionCompany(test, B.tenant, B.company, "Company B");
  await grant(test, await createUser(test, "owner@a.test", PASSWORD), A.tenant, A.company, "owner");
  await grant(test, await createUser(test, "owner@b.test", PASSWORD), B.tenant, B.company, "owner");
  ownerA = await signIn(app, "owner@a.test", PASSWORD);
  ownerB = await signIn(app, "owner@b.test", PASSWORD);
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

const post = (path: string, body: unknown, cookie?: string, scope?: typeof A) =>
  call(app, path, { method: "POST", body, cookie, ...(scope ?? {}) });

async function tokenFrom(res: Response): Promise<string> {
  expect(res.status).toBe(201);
  return ((await res.json()) as { link: string }).link.split("=")[1]!;
}
const invite = async (email: string, cookie = ownerA, scope = A, role = "viewer") =>
  tokenFrom(await post("/api/v1/invitations", { email, role }, cookie, scope));
const accept = (token: string, password?: string, cookie?: string) =>
  post("/api/v1/auth/invitations/accept", { token, password }, cookie);
const login = async (email: string, password: string) => (await post("/api/v1/auth/login", { email, password })).status;
const userId = async (email: string) =>
  (await test.owner.query<{ id: string }>("SELECT id FROM ozeno_auth.users WHERE email = $1", [email])).rows[0]!.id;

describe("I-AUTH-07: invitations", () => {
  it("lets a new person choose a password, signs them in, and works once", async () => {
    const token = await invite("new@x.test");
    const res = await accept(token, PASSWORD);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("ozeno_session=");
    expect(await login("new@x.test", PASSWORD)).toBe(200);
    expect((await accept(token, OTHER)).status).toBe(404);
    expect(await login("new@x.test", OTHER)).toBe(401);
  });

  it("answers 409 when the email already belongs to a member", async () => {
    expect((await post("/api/v1/invitations", { email: "owner@a.test", role: "viewer" }, ownerA, A)).status).toBe(409);
  });

  it("gives an existing account nothing without its own session, and never changes its password", async () => {
    await createUser(test, "has@x.test", PASSWORD);
    const token = await invite("has@x.test", ownerB, B);
    expect((await accept(token, OTHER)).status).toBe(401);
    expect((await accept(token, undefined, ownerA)).status).toBe(401);
    expect(await login("has@x.test", PASSWORD)).toBe(200);
    expect((await accept(token, undefined, await signIn(app, "has@x.test", PASSWORD))).status).toBe(200);
  });

  it("does not hand company B to an owner of A who claimed the address first", async () => {
    expect((await accept(await invite("victim@x.test"), "chosen by owner a")).status).toBe(200);
    const fromB = await invite("victim@x.test", ownerB, B, "accountant");
    expect((await accept(fromB, "the victim's own choice")).status).toBe(401);
    const joined = await test.owner.query("SELECT 1 FROM ozeno_auth.memberships WHERE tenant_id = 'tenant-b' AND user_id = $1", [
      await userId("victim@x.test"),
    ]);
    expect(joined.rowCount).toBe(0);
  });

  it("refuses expired, revoked and replaced links, and links whose creator is no longer an owner", async () => {
    const expired = await invite("expired@x.test");
    await test.owner.query("UPDATE ozeno_auth.invitations SET expires_at = now() WHERE email = 'expired@x.test'");
    expect((await accept(expired, PASSWORD)).status).toBe(404);

    const replaced = await invite("replaced@x.test");
    await invite("replaced@x.test");
    expect((await accept(replaced, PASSWORD)).status).toBe(404);

    const revoked = await invite("revoked@x.test");
    const list = (await (await call(app, "/api/v1/members", { cookie: ownerA, ...A })).json()) as { invitations: { id: string; email: string }[] };
    const id = list.invitations.find((i) => i.email === "revoked@x.test")!.id;
    expect((await post(`/api/v1/invitations/${id}/revoke`, {}, ownerB, B)).status).toBe(404);
    expect((await post(`/api/v1/invitations/${id}/revoke`, {}, ownerA, A)).status).toBe(200);
    expect((await accept(revoked, PASSWORD)).status).toBe(404);

    await grant(test, await createUser(test, "second@a.test", PASSWORD), A.tenant, A.company, "owner");
    const orphan = await invite("orphan@x.test", await signIn(app, "second@a.test", PASSWORD));
    await test.owner.query("UPDATE ozeno_auth.memberships SET role = 'viewer' WHERE user_id = $1", [await userId("second@a.test")]);
    expect((await accept(orphan, PASSWORD)).status).toBe(404);
    const after = (await (await call(app, "/api/v1/members", { cookie: ownerA, ...A })).json()) as { invitations: { email: string }[] };
    expect(after.invitations.map((i) => i.email)).not.toContain("orphan@x.test");
  });

  it("stores only hashes of tokens", async () => {
    const token = await invite("hashed@x.test");
    const rows = await test.owner.query<{ h: string }>("SELECT encode(token_hash, 'base64') AS h FROM ozeno_auth.invitations");
    expect(JSON.stringify(rows.rows)).not.toContain(token);
  });
});

describe("I-AUTH-07: reset links", () => {
  it("resets once, revokes sessions, and is refused for an account in two companies", async () => {
    await grant(test, await createUser(test, "solo@a.test", PASSWORD), A.tenant, A.company, "viewer");
    const old = await signIn(app, "solo@a.test", PASSWORD);
    const token = await tokenFrom(await post(`/api/v1/members/${await userId("solo@a.test")}/reset-link`, {}, ownerA, A));
    expect((await post("/api/v1/auth/reset", { token, password: OTHER })).status).toBe(200);
    expect((await call(app, "/api/v1/auth/me", { cookie: old })).status).toBe(401);
    expect(await login("solo@a.test", OTHER)).toBe(200);
    expect((await post("/api/v1/auth/reset", { token, password: PASSWORD })).status).toBe(404);

    await grant(test, await userId("solo@a.test"), B.tenant, B.company, "viewer");
    expect((await post(`/api/v1/members/${await userId("solo@a.test")}/reset-link`, {}, ownerA, A)).status).toBe(404);
  });

  it("stops working after expiry or once the account joins another company", async () => {
    await grant(test, await createUser(test, "late@a.test", PASSWORD), A.tenant, A.company, "viewer");
    const id = await userId("late@a.test");
    const expired = await tokenFrom(await post(`/api/v1/members/${id}/reset-link`, {}, ownerA, A));
    await test.owner.query("UPDATE ozeno_auth.password_resets SET expires_at = now() WHERE user_id = $1", [id]);
    expect((await post("/api/v1/auth/reset", { token: expired, password: OTHER })).status).toBe(404);

    const moved = await tokenFrom(await post(`/api/v1/members/${id}/reset-link`, {}, ownerA, A));
    await grant(test, id, B.tenant, B.company, "viewer");
    expect((await post("/api/v1/auth/reset", { token: moved, password: OTHER })).status).toBe(404);
    expect(await login("late@a.test", PASSWORD)).toBe(200);
  });
});

describe("last owner rule for a non-superuser session", () => {
  it("lets an owner demote and remove a co-owner", async () => {
    await grant(test, await createUser(test, "co@b.test", PASSWORD), B.tenant, B.company, "owner");
    const id = await userId("co@b.test");
    expect((await post(`/api/v1/members/${id}/role`, { role: "viewer" }, ownerB, B)).status).toBe(200);
    expect((await post(`/api/v1/members/${id}/role`, { role: "owner" }, ownerB, B)).status).toBe(200);
    expect((await post(`/api/v1/members/${id}/role`, { role: null }, ownerB, B)).status).toBe(200);
  });
});

describe("a separate web origin", () => {
  it("may send the company headers", async () => {
    const cross = createOzenoApp({ pool: test.app, allowCorsOrigin: "http://localhost:5173" }).app;
    const res = await cross.request("/api/v1/dashboard", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:5173", "access-control-request-method": "GET" },
    });
    expect(res.headers.get("access-control-allow-headers")).toBe("Content-Type,X-Tenant-Id,X-Company-Id");
  });
});

describe("startup schema check", () => {
  it("reports nothing pending on a migrated database and names a missing migration", async () => {
    expect(await pendingMigrations(test.app)).toEqual([]);
    await test.owner.query("DELETE FROM ozeno.schema_migrations WHERE name = '0005_identity.sql'");
    expect(await pendingMigrations(test.app)).toEqual(["0005_identity.sql"]);
  });
});
