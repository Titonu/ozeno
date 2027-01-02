import { spawn, spawnSync } from "node:child_process";
import { connect, createServer, type AddressInfo } from "node:net";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";

/** `admin demo-pool` and the start of the server, as the demo site runs them (specs/demo-site.spec.md §5, §11, SITE-07). */

const file = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const TSX = file("../../node_modules/.bin/tsx");
const SECRET = "5e".repeat(32);
type Settings = Readonly<Record<string, string | undefined>>;
const NONE: Settings = { DATABASE_OWNER_URL: undefined, DATABASE_URL: undefined, OZENO_DEMO_SECRET: undefined, OZENO_TRUSTED_PROXIES: undefined, OZENO_PUBLIC_ORIGIN: undefined, OZENO_ALLOWED_HOSTS: undefined, OZENO_PUSH: undefined, OZENO_PUSH_CONTACT: undefined };

let test: TestDatabase;
let ownerUrl: string;
let appUrl: string;

beforeAll(async () => {
  test = await createTestDatabase();
  const owner = new URL(env["DATABASE_URL"]!);
  owner.pathname = `/${test.dbName}`;
  ownerUrl = owner.toString();
  appUrl = (test.app as unknown as { options: { connectionString: string } }).options.connectionString;
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

/** Runs a program of the server with these settings and no other of the demo's. Undefined leaves one out. */
function run(program: string, args: readonly string[], settings: Settings, timeout = 60_000) {
  const all = Object.assign({}, env, NONE, settings) as Settings;
  const given = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
  const { status, stdout, stderr } = spawnSync(TSX, [file(program), ...args], { encoding: "utf8", env: given, timeout });
  return { status, stdout, stderr, text: stdout + stderr };
}
const pool = (args: readonly string[], settings: Settings = {}) =>
  run("../../src/admin.ts", ["demo-pool", ...args], { DATABASE_OWNER_URL: ownerUrl, DATABASE_URL: appUrl, OZENO_DEMO_SECRET: SECRET, ...settings });
const begun = async (): Promise<number> => (await test.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno_auth.demo_sandboxes")).rows[0]!.n;

describe("admin demo-pool", () => {
  it("SITE-07: builds nothing without a whole secret, on a login that skips row-level security, or with numbers that make no sense", async () => {
    const refused = [
      [pool([], { OZENO_DEMO_SECRET: undefined }), "OZENO_DEMO_SECRET is required"],
      [pool([], { OZENO_DEMO_SECRET: "" }), "OZENO_DEMO_SECRET is required"],
      [pool([], { OZENO_DEMO_SECRET: SECRET.slice(2) }), "OZENO_DEMO_SECRET must be 64 or more"],
      [pool([], { DATABASE_URL: undefined }), "DATABASE_URL is required"],
      [pool([], { DATABASE_URL: ownerUrl }), "BYPASSRLS"],
      [pool(["--keep", "0"]), "--keep"],
      [pool(["--keep", "2.5"]), "--keep"],
      [pool(["--per-hour", "1001"]), "--per-hour"],
    ] as const;
    for (const [result, words] of refused) {
      expect([words, result.status, result.stderr.includes(words), result.text.includes(SECRET.slice(2))]).toEqual([words, 1, true, false]);
    }
    expect(await begun()).toBe(0);
  }, 120_000);

  it("builds the spares asked for, then finds nothing to do, and stops at the hour's limit", () => {
    const built = pool(["--keep", "1"]);
    expect([built.status, built.stderr]).toEqual([0, ""]);
    expect(built.stdout).toMatch(/^Built kr-[a-z0-9]{16}\nDemo pool: 1 ready, 1 built in this run\n$/);
    expect(pool(["--keep", "1"]).stdout).toBe("Demo pool: 1 ready, 0 built in this run\n");
    const ceiling = pool(["--per-hour", "1"]);
    expect([ceiling.status, ceiling.stdout]).toEqual([0, "Demo pool: 1 ready, 0 built in this run, stopped by the limit of 1 an hour\n"]);
    expect([built, ceiling].some((each) => each.text.includes(SECRET))).toBe(false);
  }, 120_000);

  it("SITE-12: ends with an error when its builds fail", async () => {
    await test.owner.query("DELETE FROM ozeno_auth.demo_sandboxes");
    await test.owner.query("REVOKE INSERT ON ozeno.accounts FROM ozeno_app");
    try {
      const failed = pool([]);
      expect([failed.status, failed.stderr.includes("Three demo companies could not be built"), await begun()]).toEqual([1, true, 3]);
    } finally {
      await test.owner.query("GRANT INSERT ON ozeno.accounts TO ozeno_app");
    }
  }, 120_000);
});

/** Sends these bytes and returns the whole answer. `fetch` would put the address and the host right first. */
const raw = (to: number, bytes: string): Promise<string> =>
  new Promise((resolve, reject) => {
    let text = "";
    const socket = connect(to, "127.0.0.1", () => socket.write(bytes));
    socket.setEncoding("utf8").on("data", (part: string) => (text += part)).on("end", () => resolve(text)).on("error", reject);
  });

describe("the server's start", () => {
  let port: string;
  beforeAll(async () => {
    // Never the default port, where a person's own Ozeno may run.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    port = String((probe.address() as AddressInfo).port);
    await new Promise((resolve) => probe.close(resolve));
  });
  /** A start that passes its settings goes on to serve, and is ended after a few seconds. */
  const start = (settings: Settings) => run("../../src/main.ts", [], { DATABASE_URL: appUrl, PORT: port, STATIC_DIR: undefined, ...settings }, 6_000);
  const SERVES = "server listening on";
  const ON = "Demo mode is on";
  const NO_ORIGIN = "OZENO_PUBLIC_ORIGIN is not set";

  it("SITE-07: refuses a short secret, and with or without demo mode a proxy count that is no number", () => {
    const short = start({ OZENO_DEMO_SECRET: SECRET.slice(2) });
    expect([short.status, short.text.includes("OZENO_DEMO_SECRET must be 64 or more"), short.text.includes(SECRET.slice(2)), short.text.includes(ON)]).toEqual([1, true, false, false]);
    for (const settings of [{ OZENO_DEMO_SECRET: SECRET, OZENO_TRUSTED_PROXIES: "many" }, { OZENO_TRUSTED_PROXIES: "many" }]) {
      const proxies = start(settings);
      expect([proxies.status, proxies.text.includes("OZENO_TRUSTED_PROXIES must be a number"), proxies.text.includes(SERVES)]).toEqual([1, true, false]);
    }
  }, 60_000);

  it("I-ASR-04: refuses a public address or host names it cannot read", () => {
    for (const [settings, name] of [[{ OZENO_PUBLIC_ORIGIN: "erp.example.test" }, "OZENO_PUBLIC_ORIGIN must be"], [{ OZENO_ALLOWED_HOSTS: "http://ozeno" }, "OZENO_ALLOWED_HOSTS must be"]] as const) {
      const refused = start(settings);
      expect([refused.status, refused.text.includes(name), refused.text.includes(SERVES)]).toEqual([1, true, false]);
    }
  }, 60_000);

  it("SITE-07: an empty secret leaves demo mode off, and the server says when sign-ins have no limit per address", () => {
    for (const settings of [{ OZENO_DEMO_SECRET: "", OZENO_TRUSTED_PROXIES: "" }, { OZENO_TRUSTED_PROXIES: "1" }]) {
      const { text } = start(settings);
      // One warning when nobody said which address people open.
      expect(text.split(NO_ORIGIN)).toHaveLength(2);
      expect([text.includes(SERVES), text.includes(ON), text.includes("have no limit per address")]).toEqual([true, false, settings.OZENO_TRUSTED_PROXIES === ""]);
    }
    const on = start({ OZENO_DEMO_SECRET: SECRET, OZENO_TRUSTED_PROXIES: "", OZENO_PUBLIC_ORIGIN: "https://demo.example.test" });
    expect(on.text.includes(NO_ORIGIN)).toBe(false);
    expect([on.text.includes(SERVES), on.text.includes(ON), on.text.includes(SECRET)]).toEqual([true, true, false]);
  }, 60_000);

  it("sends notifications only with a contact, and never when they are switched off or on the demo site", () => {
    const CONTACT = { OZENO_PUSH_CONTACT: "mailto:admin@example.com" };
    for (const [settings, said] of [
      [CONTACT, "Notifications are on"],
      [{ ...CONTACT, OZENO_PUSH: "off" }, "Notifications are off"],
      [{ ...CONTACT, OZENO_DEMO_SECRET: SECRET }, "Notifications are off"],
    ] as const) {
      const { text } = start(settings);
      expect([text.includes(said), text.split("Notifications are o").length, text.includes(SERVES)]).toEqual([true, 2, true]);
    }
    const unreadable = start({ OZENO_PUSH_CONTACT: "admin@example.com" });
    expect([unreadable.status, unreadable.text.includes("OZENO_PUSH_CONTACT must be"), unreadable.text.includes(SERVES)]).toEqual([1, true, false]);
  }, 60_000);

  it("I-ASR-03, I-ASR-06: answers an unreadable request with the headers, and counts a sign-in under the address the trusted proxy names", async () => {
    const settings = Object.assign({}, env, NONE, { DATABASE_URL: appUrl, PORT: port, STATIC_DIR: undefined, OZENO_TRUSTED_PROXIES: "1" }) as Settings;
    const server = spawn(process.execPath, ["--import", "tsx", file("../../src/main.ts")], { cwd: file("../.."), env: Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)), stdio: "ignore" });
    const ended = new Promise((resolve) => server.once("exit", resolve));
    try {
      const origin = `http://127.0.0.1:${port}`;
      await expect.poll(() => fetch(`${origin}/api/v1/health`).then((res) => res.status, () => 0), { timeout: 20_000, interval: 200 }).toBe(200);
      // Refused by the HTTP layer, before the app runs.
      for (const [address, host] of [["/api/%2e%2e/x", "localhost"], ["/", "bad host"], ["/", "localhost:99999"]] as const) {
        const answer = await raw(Number(port), `GET ${address} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
        expect(answer, address + host).toMatch(/^HTTP\/1\.1 400 /);
        for (const header of ["content-security-policy: default-src 'none'", "x-content-type-options: nosniff", "referrer-policy: no-referrer", "x-frame-options: deny", "cache-control: no-store"]) {
          expect(answer.toLowerCase(), address + host).toContain(header);
        }
      }
      const res = await fetch(`${origin}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, "x-forwarded-for": "198.51.100.7" },
        body: JSON.stringify({ email: "nobody@x.test", password: "wrong wrong wrong" }),
      });
      expect(res.status).toBe(401);
      expect((await test.owner.query("SELECT address FROM ozeno_auth.login_addresses")).rows).toEqual([{ address: "198.51.100.7" }]);
    } finally {
      server.kill();
      await ended;
    }
  }, 60_000);
});
