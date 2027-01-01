import { spawnSync } from "node:child_process";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { call, signIn, type AppHandle } from "./fixtures.js";

const TSX = fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url));
const ADMIN = fileURLToPath(new URL("../../src/admin.ts", import.meta.url));
const CREATE = ["create-company", "--tenant", "t", "--company", "c", "--name", "Co", "--currency", "USD", "--scale", "2", "--email", "boss@x.test"];

let test: TestDatabase;
let app: AppHandle;

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app }).app;
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

/** Runs the admin tool as the owner, with the password on stdin. */
function admin(args: readonly string[], input: string) {
  const url = new URL(env["DATABASE_URL"]!);
  url.pathname = `/${test.dbName}`;
  return spawnSync(TSX, [ADMIN, ...args], { input, encoding: "utf8", env: { ...env, DATABASE_OWNER_URL: url.toString() } });
}

describe("admin command-line tool", () => {
  it("refuses a password argument and a short password", () => {
    expect(admin([...CREATE, "--password", "correct horse battery"], "").status).toBe(1);
    expect(admin(CREATE, "short\n").status).toBe(1);
  });

  it("creates a company and owner who can sign in, once", async () => {
    const created = admin(CREATE, "correct horse battery\n");
    expect([created.status, created.stderr]).toEqual([0, ""]);
    const cookie = await signIn(app, "boss@x.test", "correct horse battery");
    expect((await call(app, "/api/v1/dashboard", { cookie, tenant: "t", company: "c" })).status).toBe(200);
    expect(admin(CREATE, "").status).toBe(1);
  }, 60_000);

  it("resets a password and revokes the sessions", async () => {
    const old = await signIn(app, "boss@x.test", "correct horse battery");
    expect(admin(["reset-password", "--email", "boss@x.test"], "another correct horse\n").status).toBe(0);
    expect((await call(app, "/api/v1/auth/me", { cookie: old })).status).toBe(401);
    await signIn(app, "boss@x.test", "another correct horse");
  }, 60_000);
});
