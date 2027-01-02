import { spawnSync } from "node:child_process";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { newDevice } from "../push-device.js";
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
    expect((await call(app, "/api/v1/workspace", { cookie, tenant: "t", company: "c" })).status).toBe(200);
    expect(admin(CREATE, "").status).toBe(1);
  }, 60_000);

  it("resets a password and revokes the sessions", async () => {
    const old = await signIn(app, "boss@x.test", "correct horse battery");
    expect(admin(["reset-password", "--email", "boss@x.test"], "another correct horse\n").status).toBe(0);
    expect((await call(app, "/api/v1/auth/me", { cookie: old })).status).toBe(401);
    await signIn(app, "boss@x.test", "another correct horse");
  }, 60_000);

  it("I-PHONE-09: ends notifications with a password reset, and all of them with the key by reset-push", async () => {
    const sending = createOzenoApp({ pool: test.app, notifier: { proposed: () => undefined, settled: () => Promise.resolve() } }).app;
    const count = async (table: string) => (await test.owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ozeno_auth.${table}`)).rows[0]?.n;
    const turnOn = async (email: string, company: string) => {
      const cookie = await signIn(sending, email, "another correct horse");
      const ask = (path: string, body: unknown) => call(sending, `/api/v1/push/${path}`, { method: "POST", cookie, tenant: "t", company, body });
      expect([(await ask("status", {})).status, (await ask("devices", newDevice().body)).status]).toEqual([200, 201]);
    };
    expect(admin(["create-company", "--tenant", "t", "--company", "c2", "--name", "Co 2", "--currency", "USD", "--scale", "2", "--email", "second@x.test"], "another correct horse\n").status).toBe(0);
    await turnOn("boss@x.test", "c");
    await turnOn("second@x.test", "c2");
    expect(admin(["reset-password", "--email", "boss@x.test"], "another correct horse\n").status).toBe(0);
    expect([await count("push_subscriptions"), await count("push_keys")]).toEqual([1, 1]);

    await turnOn("boss@x.test", "c");
    const reset = admin(["reset-push"], "");
    expect([reset.status, reset.stderr, reset.stdout]).toEqual([0, "", "Removed the key for notifications and 2 subscriptions. People turn notifications on again in Ozeno\n"]);
    expect([await count("push_subscriptions"), await count("push_keys")]).toEqual([0, 0]);
    expect(admin(["reset-push"], "").status).toBe(0);
  }, 60_000);
});
