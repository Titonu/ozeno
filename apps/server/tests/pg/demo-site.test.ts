import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { proposalEngine } from "../../src/actions.js";
import { createOzenoApp } from "../../src/app.js";
import { ASSISTANT_NAME } from "../../src/demo/assistant.js";
import { CAST, CAST_KEYS, type CastIds, type CastKey } from "../../src/demo/cast.js";
import { contextOf } from "../../src/demo/runner.js";
import { companyMembers } from "../../src/provision.js";
import { buildSandbox, PoolFailedError, runPool } from "../../src/site/pool.js";
import { SANDBOX_TENANT, sandboxEmail, sandboxEmails, sandboxPassword } from "../../src/site/sandbox.js";
import { expectPromised } from "./demo-promised.js";
import { callTool, createUser, grant, mcpClient, provisionCompany, signIn, TEST_ORIGIN, type AppHandle } from "./fixtures.js";

/**
 * specs/demo-site.spec.md §15, SITE-01 to 13 and 15 to 17, on real PostgreSQL. The tests run in the order
 * written and build on each other: the pool fills once, and the visitors use it up.
 */

const SECRET = Buffer.alloc(32, 7);
const SECRET_TEXT = SECRET.toString("hex");
const MINUTE = 60_000;
const NOT_IN_DEMO = { error: "Not available in the demo" };

let test: TestDatabase;
/** The same database without demo mode: any other installation. */
let plain: AppHandle;
/** Demo mode behind one trusted proxy, so that a test can come from any address. */
let site: AppHandle;
/** Demo mode with another secret: it cannot sign in to a sandbox built with the first. */
let stranger: AppHandle;
let later = 0;
const logged: string[] = [];
let visitors = 0;

interface Asked {
  readonly method?: "GET" | "POST";
  readonly body?: unknown;
  readonly cookie?: string | undefined;
  readonly address?: string;
  readonly company?: string;
}

/** A request as the proxy passes it on: the caller's address is the one the proxy wrote. */
async function ask(app: AppHandle, path: string, { method = "GET", body, cookie, address = "203.0.113.1", company }: Asked = {}): Promise<Response> {
  const headers: Record<string, string> = { "x-forwarded-for": address };
  if (cookie !== undefined) {
    headers["cookie"] = cookie;
  }
  if (company !== undefined) {
    headers["x-tenant-id"] = SANDBOX_TENANT;
    headers["x-company-id"] = company;
  }
  if (method === "POST") {
    headers["origin"] = TEST_ORIGIN;
    headers["content-type"] = "application/json";
  }
  return app.request(path, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}) });
}

function cookieOf(res: Response): string {
  const match = /ozeno_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "");
  if (match?.[1] === undefined || match[1].length === 0) {
    throw new Error(`no session cookie in an answer with status ${res.status}`);
  }
  return `ozeno_session=${match[1]}`;
}

interface Me {
  readonly user: { readonly email: string };
  readonly memberships: readonly { readonly tenantId: string; readonly companyId: string; readonly role: string }[];
}

/** Who a cookie is, or nothing when it opens nothing. Asked of the plain app, so it counts toward no limit. */
async function who(cookie: string): Promise<{ readonly email: string; readonly sandbox: string } | undefined> {
  const res = await ask(plain, "/api/v1/auth/me", { cookie });
  if (res.status !== 200) {
    return undefined;
  }
  const me = (await res.json()) as Me;
  return { email: me.user.email, sandbox: me.memberships[0]!.companyId };
}

/** A new visitor, from an address of their own. */
async function start(as: CastKey = "sari"): Promise<{ readonly cookie: string; readonly sandbox: string; readonly address: string }> {
  const address = `198.51.100.${++visitors}`;
  const res = await ask(site, "/api/v1/demo/start", { method: "POST", body: { as }, address });
  expect(res.status).toBe(200);
  const cookie = cookieOf(res);
  return { cookie, sandbox: (await who(cookie))!.sandbox, address };
}

async function switchTo(cookie: string, as: CastKey): Promise<string> {
  const res = await ask(site, "/api/v1/demo/switch", { method: "POST", body: { as }, cookie });
  expect(res.status).toBe(200);
  return cookieOf(res);
}

const one = async <T>(sql: string, values: readonly unknown[] = []): Promise<T> => (await test.owner.query(sql, [...values])).rows[0] as T;
const count = async (sql: string, values: readonly unknown[] = []): Promise<number> => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, values)).n;
const spares = async (): Promise<number> => (await one<{ n: number }>("SELECT ozeno_auth.demo_spares() AS n")).n;
const liveSessions = (...sandboxes: string[]): Promise<number> =>
  count("ozeno_auth.sessions s JOIN ozeno_auth.memberships m ON m.user_id = s.user_id WHERE m.company_id = ANY($1)", [sandboxes]);
const begin = async (company: string, perHour: number): Promise<string> => (await one<{ day: string }>("SELECT ozeno_auth.demo_begin($1, $2)::text AS day", [company, perHour])).day;
const claim = async (): Promise<string | null> => (await test.app.query<{ id: string | null }>("SELECT ozeno_auth.demo_claim() AS id")).rows[0]!.id;
const utcDay = (): string => new Date().toISOString().slice(0, 10);
const fake = (n: number): string => `kr-${String(n).padStart(16, "0")}`;

beforeAll(async () => {
  test = await createTestDatabase();
  const options = { pool: test.app, log: (line: string) => void logged.push(line) };
  plain = createOzenoApp(options).app;
  site = createOzenoApp({ ...options, demo: { secret: SECRET, trustedProxies: 1, now: () => Date.now() + later } }).app;
  stranger = createOzenoApp({ ...options, demo: { secret: Buffer.alloc(32, 9), trustedProxies: 1 } }).app;
}, 240_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 240_000);

describe("the list of sandboxes", () => {
  it("SITE-13: the application login cannot read the list and cannot call the owner's three functions", async () => {
    for (const sql of [
      "SELECT * FROM ozeno_auth.demo_sandboxes",
      "INSERT INTO ozeno_auth.demo_sandboxes (company_id) VALUES ('kr-0000000000000000')",
      "SELECT ozeno_auth.demo_begin('kr-0000000000000000', 60)",
      "SELECT ozeno_auth.demo_ready('kr-0000000000000000')",
      "SELECT ozeno_auth.demo_spares()",
    ]) {
      await expect(test.app.query(sql)).rejects.toMatchObject({ code: "42501" });
    }
    expect(await claim()).toBeNull();
    expect(await count("ozeno_auth.demo_sandboxes")).toBe(0);
  });

  it("SITE-12: demo_begin answers today's UTC day, and refuses the company past the hour's limit", async () => {
    expect([await begin(fake(1), 2), await begin(fake(2), 2)]).toEqual([utcDay(), utcDay()]);
    await expect(begin(fake(3), 2)).rejects.toMatchObject({ code: "53400" });
    // A company begun more than an hour ago no longer counts.
    await test.owner.query("UPDATE ozeno_auth.demo_sandboxes SET started_at = now() - interval '61 minutes' WHERE company_id = $1", [fake(1)]);
    expect(await begin(fake(3), 2)).toBe(utcDay());
    await expect(begin("kayu-raya", 60)).rejects.toMatchObject({ code: "23514" });
    await test.owner.query("DELETE FROM ozeno_auth.demo_sandboxes");
  });

  it("SITE-12: two callers at once cannot both be the last of the hour", async () => {
    const asked = await Promise.allSettled(Array.from({ length: 8 }, (_, n) => begin(fake(10 + n), 3)));
    expect(asked.filter((each) => each.status === "fulfilled")).toHaveLength(3);
    expect(await count("ozeno_auth.demo_sandboxes")).toBe(3);
  });

  it("SITE-13: demo_claim never gives a company that is not ready, or one begun on an earlier UTC day", async () => {
    // Three are begun and none is ready.
    expect([await claim(), await spares()]).toEqual([null, 0]);
    expect(await one("SELECT ozeno_auth.demo_ready($1) AS ok", [fake(10)])).toEqual({ ok: true });
    expect(await one("SELECT ozeno_auth.demo_ready($1) AS ok", [fake(10)])).toEqual({ ok: false });
    expect(await one("SELECT ozeno_auth.demo_ready($1) AS ok", [fake(99)])).toEqual({ ok: false });
    // Ready, and from yesterday: after the reset did not run, nobody is given last night's company.
    await test.owner.query("UPDATE ozeno_auth.demo_sandboxes SET started_at = (now() AT TIME ZONE 'UTC')::date - interval '1 second' WHERE company_id = $1", [fake(10)]);
    await test.owner.query("UPDATE ozeno_auth.demo_sandboxes SET started_at = timezone('UTC', (now() AT TIME ZONE 'UTC')::date::timestamp) - interval '1 second' WHERE company_id = $1", [fake(10)]);
    expect([await claim(), await spares()]).toEqual([null, 0]);
  });

  it("SITE-03: a company is claimed once, the oldest first, and two callers at once get two companies", async () => {
    await test.owner.query("DELETE FROM ozeno_auth.demo_sandboxes");
    for (const n of [1, 2, 3]) {
      await test.owner.query("INSERT INTO ozeno_auth.demo_sandboxes (company_id, started_at, ready_at) VALUES ($1, now() - $2 * interval '1 millisecond', now())", [fake(n), 10 - n]);
    }
    expect(await spares()).toBe(3);
    expect(await claim()).toBe(fake(1));
    const both = await Promise.all([claim(), claim(), claim(), claim()]);
    expect(both.filter((each) => each !== null).sort()).toEqual([fake(2), fake(3)]);
    expect([await claim(), await spares()]).toEqual([null, 0]);
    await test.owner.query("DELETE FROM ozeno_auth.demo_sandboxes");
  });
});

describe("the pool", () => {
  const logins = () => ({ owner: test.owner, app: test.app });

  it("SITE-12: a run that finds another run building builds nothing", async () => {
    const other = await test.owner.connect();
    try {
      await other.query("SELECT pg_advisory_lock(hashtextextended('ozeno_auth:demo_pool', 0))");
      expect(await runPool(logins(), { keep: 2, perHour: 60, secret: SECRET })).toEqual({ outcome: "busy", built: 0 });
      expect(await count("ozeno_auth.demo_sandboxes")).toBe(0);
    } finally {
      await other.query("SELECT pg_advisory_unlock_all()");
      other.release();
    }
  });

  it("SITE-12: a run stops after three failures, and each failed build still counts toward the hour", async () => {
    const gone = new Pool({ connectionString: "postgresql://nobody@127.0.0.1:1/none", connectionTimeoutMillis: 2000 });
    const said: string[] = [];
    try {
      await expect(runPool({ owner: test.owner, app: gone }, { keep: 5, perHour: 60, secret: SECRET, say: (line) => said.push(line) })).rejects.toBeInstanceOf(PoolFailedError);
    } finally {
      await gone.end();
    }
    expect(said).toHaveLength(3);
    expect(await one("SELECT count(*)::int AS begun, count(ready_at)::int AS ready FROM ozeno_auth.demo_sandboxes")).toEqual({ begun: 3, ready: 0 });
    // Also in a new run, as after a restart: the three count, and nothing more may be begun.
    expect(await runPool(logins(), { keep: 5, perHour: 3, secret: SECRET })).toEqual({ outcome: "ceiling", built: 0, spares: 0 });
    expect([await count("ozeno_auth.demo_sandboxes"), await claim()]).toEqual([3, null]);
    await test.owner.query("DELETE FROM ozeno_auth.demo_sandboxes");
  }, 120_000);

  it("SITE-12: a run stops after three failures in all, also with a good build between them", async () => {
    const plan = ["fail", "build", "fail", "fail", "build"];
    const connect = test.app.connect.bind(test.app) as (...args: unknown[]) => unknown;
    const said: string[] = [];
    const spy = vi.spyOn(test.app, "connect").mockImplementation(((...args: unknown[]) => (plan[said.length] === "fail" ? Promise.reject(new Error("no connection")) : connect(...args))) as never);
    try {
      await expect(runPool(logins(), { keep: 5, perHour: 60, secret: SECRET, say: (line) => said.push(line) })).rejects.toBeInstanceOf(PoolFailedError);
    } finally {
      spy.mockRestore();
    }
    expect(said.map((line) => line.split(" ")[0])).toEqual(["A", "Built", "A", "A"]);
    await test.owner.query("DELETE FROM ozeno_auth.demo_sandboxes");
  }, 120_000);

  it("a run that is building when the UTC day ends stops, so that the reset need not wait", async () => {
    const days = ["2027-01-02", "2027-01-02", "2027-01-03"];
    const said: string[] = [];
    expect(await runPool(logins(), { keep: 3, perHour: 60, secret: SECRET, say: (line) => said.push(line), day: () => days.shift() ?? "2027-01-03" })).toEqual({ outcome: "day-over", built: 1 });
    expect(said).toHaveLength(1);
    await test.owner.query("DELETE FROM ozeno_auth.demo_sandboxes");
  }, 120_000);

  it("builds until enough are ready, and a second run finds nothing to do", async () => {
    const said: string[] = [];
    expect(await runPool(logins(), { keep: 4, perHour: 60, secret: SECRET, say: (line) => said.push(line) })).toEqual({ outcome: "full", built: 4, spares: 4 });
    expect(said.every((line) => /^Built kr-[a-z0-9]{16}$/.test(line))).toBe(true);
    expect(await runPool(logins(), { keep: 4, perHour: 60, secret: SECRET })).toEqual({ outcome: "full", built: 0, spares: 4 });
    expect(await runPool(logins(), { keep: 3, perHour: 60, secret: SECRET })).toEqual({ outcome: "full", built: 0, spares: 4 });
  }, 300_000);

  it("SITE-11, SITE-04 and SITE-07: a sandbox holds what the demo promises, under its own addresses, and its password is stored nowhere", async () => {
    const { id: companyId } = await one<{ id: string }>("SELECT company_id AS id FROM ozeno_auth.demo_sandboxes ORDER BY started_at DESC LIMIT 1");
    const scope = { tenantId: SANDBOX_TENANT, companyId };
    const members = (await companyMembers(test.owner, scope))!;
    const emails = sandboxEmails(companyId);
    expect(members.map((member) => [member.email, member.role]).sort()).toEqual(CAST_KEYS.map((key) => [emails[key], CAST[key].role]).sort());
    const ids = Object.fromEntries(CAST_KEYS.map((key) => [key, members.find((member) => member.email === emails[key])!.id])) as CastIds;

    // DEMO-06, with Today read on the day before, the day of and the day after the build.
    await expectPromised(test, { scope, ids }, utcDay(), [-1, 0, 1]);
    const proposals = (await proposalEngine.list(test.app, contextOf(scope, ids, "sari"))).proposals.filter((each) => each.agent.name === ASSISTANT_NAME);
    expect(proposals.map((each) => each.status).sort()).toEqual(["approved", "pending", "pending", "pending", "rejected"]);

    // DEMO-08: every address is an invented one, the accounts' included.
    const contacts = await test.owner.query<{ email: string }>("SELECT email FROM ozeno.parties WHERE company_id = $1 AND email IS NOT NULL", [companyId]);
    expect(contacts.rows.length).toBeGreaterThan(10);
    expect([...contacts.rows.map((row) => row.email), ...members.map((member) => member.email)].filter((email) => !email.endsWith(".example"))).toEqual([]);

    // SITE-04: one membership each, so an account opens one company.
    const memberships = await test.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno_auth.memberships WHERE user_id = ANY($1) GROUP BY user_id", [Object.values(ids)]);
    expect(memberships.rows.map((row) => row.n)).toEqual([1, 1, 1, 1, 1]);

    // SITE-07: neither the password nor the secret is in a row about this company or its accounts.
    const password = sandboxPassword(SECRET, companyId);
    const stored = await test.owner.query(
      `SELECT (SELECT jsonb_agg(to_jsonb(u)) FROM ozeno_auth.users u WHERE u.id = ANY($1))::text AS users,
              (SELECT jsonb_agg(to_jsonb(d)) FROM ozeno_auth.demo_sandboxes d)::text AS list,
              (SELECT jsonb_agg(to_jsonb(e)) FROM ozeno_auth.auth_events e WHERE e.company_id = $2)::text AS events,
              (SELECT jsonb_agg(to_jsonb(a)) FROM ozeno.audit_events a WHERE a.company_id = $2)::text AS audit`,
      [Object.values(ids), companyId],
    );
    const text = JSON.stringify(stored.rows[0]);
    expect(text.length).toBeGreaterThan(10_000);
    expect([text.includes(password), text.includes(SECRET_TEXT), text.includes(SECRET.toString("base64"))]).toEqual([false, false, false]);
  }, 120_000);
});

describe("demo mode off", () => {
  it("SITE-01: the three demo routes answer as an unknown route does, and password sign-in works as before", async () => {
    const companyId = (await one<{ id: string }>("SELECT company_id AS id FROM ozeno_auth.demo_sandboxes ORDER BY started_at DESC LIMIT 1")).id;
    const cookie = await signIn(plain, sandboxEmail("sari", companyId), sandboxPassword(SECRET, companyId));
    const routes = [["GET", "/api/v1/demo"], ["POST", "/api/v1/demo/start"], ["POST", "/api/v1/demo/switch"], ["POST", "/api/v1/no-such-route"]] as const;
    for (const [method, path] of routes) {
      const [anonymous, signedIn] = [await ask(plain, path, { method, body: { as: "sari" } }), await ask(plain, path, { method, body: { as: "sari" }, cookie })];
      expect([path, anonymous.status, await anonymous.json()]).toEqual([path, 401, { error: "Sign in required" }]);
      expect([path, signedIn.status, await signedIn.json()]).toEqual([path, 404, { error: "API route not found" }]);
      expect(anonymous.headers.get("x-robots-tag")).toBeNull();
    }
    expect((await who(cookie))?.sandbox).toBe(companyId);
    expect((await ask(plain, "/api/v1/auth/logout", { method: "POST", cookie })).status).toBe(200);
    expect(await spares()).toBe(4);
  });
});

describe("coming in", () => {
  let first: Awaited<ReturnType<typeof start>>;
  let second: Awaited<ReturnType<typeof start>>;
  let third: { cookie: string; sandbox: string };
  let outsider: string;

  it("SITE-17: says when the site resets without a session, and every answer asks not to be indexed", async () => {
    const res = await ask(site, "/api/v1/demo");
    const { resetsAt } = (await res.json()) as { resetsAt: string };
    const now = new Date();
    expect([res.status, resetsAt]).toEqual([200, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString()]);
    for (const answer of [res, await ask(site, "/api/v1/workspace"), await ask(site, "/api/v1/no-such-route"), await ask(site, "/api/v1/health"), await ask(site, "/mcp", { method: "POST" }), await ask(site, "/")]) {
      expect(answer.headers.get("x-robots-tag")).toBe("noindex");
    }
  });

  it("SITE-02: takes no email, password or sandbox id from the caller", async () => {
    const sandbox = (await one<{ id: string }>("SELECT company_id AS id FROM ozeno_auth.demo_sandboxes ORDER BY started_at LIMIT 1")).id;
    for (const body of [{}, { as: "nobody" }, { as: "sari", email: sandboxEmail("sari", sandbox) }, { as: "sari", sandbox }, { as: "sari", companyId: sandbox }, { as: "sari", password: "x" }, { as: "sari", fresh: "yes" }]) {
      const res = await ask(site, "/api/v1/demo/start", { method: "POST", body, address: `192.0.2.${++visitors}` });
      expect([body, res.status, res.headers.get("set-cookie")]).toEqual([body, 400, null]);
    }
    const foreign = await site.request("/api/v1/demo/start", { method: "POST", headers: { origin: "https://elsewhere.example", "content-type": "application/json" }, body: JSON.stringify({ as: "sari" }) });
    expect(foreign.status).toBe(403);
    expect([await spares(), await count("ozeno_auth.sessions")]).toEqual([4, 0]);
  });

  it("SITE-03 and SITE-07: two visitors at the same moment get two companies, and no answer holds the password or the secret", async () => {
    const answers = await Promise.all([
      ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "sari" }, address: "198.51.100.201" }),
      ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "agus" }, address: "198.51.100.202" }),
    ]);
    const [a, b] = await Promise.all(answers.map(async (res, index) => ({ cookie: cookieOf(res), status: res.status, text: await res.text(), address: `198.51.100.${201 + index}` })));
    const [whoA, whoB] = [(await who(a!.cookie))!, (await who(b!.cookie))!];
    expect([a!.status, b!.status, whoA.sandbox !== whoB.sandbox]).toEqual([200, 200, true]);
    expect([whoA.email, whoB.email]).toEqual([sandboxEmail("sari", whoA.sandbox), sandboxEmail("agus", whoB.sandbox)]);
    for (const [answer, sandbox] of [[a!, whoA.sandbox], [b!, whoB.sandbox]] as const) {
      expect(JSON.parse(answer.text)).toEqual({ ok: true, as: sandbox === whoA.sandbox ? "sari" : "agus" });
      expect([answer.text.includes(sandboxPassword(SECRET, sandbox)), answer.text.includes(SECRET_TEXT), answer.text.includes(sandbox)]).toEqual([false, false, false]);
    }
    expect([await spares(), await count("ozeno_auth.demo_sandboxes WHERE claimed_at IS NOT NULL")]).toEqual([2, 2]);
    first = { ...a!, sandbox: whoA.sandbox };
    second = { ...b!, sandbox: whoB.sandbox };
  });

  it("SITE-04: switching answers 401 without a session and 403 from a session outside a sandbox, and opens nothing", async () => {
    // An ordinary account, and one that is in a sandbox and somewhere else as well: neither is "in a sandbox".
    await provisionCompany(test, SANDBOX_TENANT, "kayu-raya", "PT Kayu Raya");
    const user = await createUser(test, "owner@elsewhere.example", "correct horse battery");
    await grant(test, user, SANDBOX_TENANT, "kayu-raya", "owner");
    const both = await createUser(test, "both@elsewhere.example", "correct horse battery");
    await grant(test, both, SANDBOX_TENANT, "kayu-raya", "owner");
    await grant(test, both, SANDBOX_TENANT, first.sandbox, "viewer");
    outsider = await signIn(plain, "owner@elsewhere.example", "correct horse battery");
    const twice = await signIn(plain, "both@elsewhere.example", "correct horse battery");
    const sessions = await count("ozeno_auth.sessions");

    const anonymous = await ask(site, "/api/v1/demo/switch", { method: "POST", body: { as: "budi" } });
    expect([anonymous.status, anonymous.headers.get("set-cookie")]).toEqual([401, null]);
    for (const cookie of [outsider, twice]) {
      const res = await ask(site, "/api/v1/demo/switch", { method: "POST", body: { as: "budi" }, cookie });
      expect([res.status, await res.json(), res.headers.get("set-cookie")]).toEqual([403, { error: "Only for a demo company" }, null]);
    }
    expect(await count("ozeno_auth.sessions")).toBe(sessions);
    // Starting from such a session claims a company like any new visitor: the old session is not a way in.
    expect((await ask(plain, "/api/v1/auth/logout", { method: "POST", cookie: twice })).status).toBe(200);
    await test.owner.query("DELETE FROM ozeno_auth.memberships WHERE user_id = $1 AND company_id = $2", [both, first.sandbox]);
  });

  it("SITE-05: switching leaves one live session, in the same company, and claims nothing", async () => {
    const before = await spares();
    let cookie = first.cookie;
    for (const as of ["budi", "dewi", "rina"] as const) {
      const next = await switchTo(cookie, as);
      expect(await who(next)).toEqual({ email: sandboxEmail(as, first.sandbox), sandbox: first.sandbox });
      expect(await who(cookie)).toBeUndefined();
      cookie = next;
    }
    // Starting again from inside, without "fresh", is a switch.
    const again = await ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "sari" }, cookie, address: first.address });
    expect(again.status).toBe(200);
    const sari = cookieOf(again);
    expect([await who(sari), await who(cookie)]).toEqual([{ email: sandboxEmail("sari", first.sandbox), sandbox: first.sandbox }, undefined]);
    expect([await liveSessions(first.sandbox), await spares()]).toEqual([1, before]);
    first = { ...first, cookie: sari };
  });

  it("SITE-05: what is asked with the last person's cookie does not take the next one's away", async () => {
    const old = first.cookie;
    first = { ...first, cookie: await switchTo(old, "sari") };
    const late = await ask(site, "/api/v1/workspace", { cookie: old, company: first.sandbox });
    expect([late.status, late.headers.get("set-cookie")]).toEqual([401, null]);
    // Anywhere else a dead cookie is cleared, as before.
    expect((await ask(plain, "/api/v1/workspace", { cookie: old })).headers.get("set-cookie")).toMatch(/^ozeno_session=;/);
  });

  it("SITE-05: an error after the new session opened hands out no cookie", async () => {
    const query = test.app.query.bind(test.app) as (...args: unknown[]) => unknown;
    const spy = vi.spyOn(test.app, "query").mockImplementation(((...args: unknown[]) => (String(args[0]).includes("ozeno_auth.logout") ? Promise.reject(new Error("no connection")) : query(...args))));
    try {
      const res = await ask(site, "/api/v1/demo/switch", { method: "POST", body: { as: "budi" }, cookie: first.cookie });
      expect([res.status >= 500, res.headers.get("set-cookie")]).toEqual([true, null]);
    } finally {
      spy.mockRestore();
    }
    expect((await who(first.cookie))?.email).toBe(sandboxEmail("sari", first.sandbox));
    // The session nobody holds.
    await test.owner.query("DELETE FROM ozeno_auth.sessions s USING ozeno_auth.users u WHERE u.id = s.user_id AND u.email = $1", [sandboxEmail("budi", first.sandbox)]);
  });

  it("SITE-05: a switch that fails leaves the old session live", async () => {
    // This server holds another secret, so its password for the company is wrong.
    for (const path of ["/api/v1/demo/switch", "/api/v1/demo/start"]) {
      const res = await ask(stranger, path, { method: "POST", body: { as: "budi" }, cookie: first.cookie, address: "198.51.100.210" });
      expect([res.status, res.headers.get("set-cookie")]).toEqual([503, null]);
    }
    expect([(await who(first.cookie))?.email, await liveSessions(first.sandbox)]).toEqual([sandboxEmail("sari", first.sandbox), 1]);
    // The failed sign-ins are the site's own, and did not lock the account out.
    await test.owner.query("DELETE FROM ozeno_auth.login_failures");
  });

  it("SITE-05: \"fresh\" leaves one live session, in a new company", async () => {
    const res = await ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "dewi", fresh: true }, cookie: first.cookie, address: first.address });
    expect(res.status).toBe(200);
    const cookie = cookieOf(res);
    const now = (await who(cookie))!;
    expect([now.email, now.sandbox !== first.sandbox, now.sandbox !== second.sandbox]).toEqual([sandboxEmail("dewi", now.sandbox), true, true]);
    expect([await who(first.cookie), await liveSessions(first.sandbox, now.sandbox), await spares()]).toEqual([undefined, 1, 1]);
    third = { cookie, sandbox: now.sandbox };
  });

  it("SITE-06: the closed routes answer 403 for every role, and create, change or reveal nothing", async () => {
    const sandbox = second.sandbox;
    const member = (await one<{ id: string }>("SELECT id FROM ozeno_auth.users WHERE email = $1", [sandboxEmail("rina", sandbox)])).id;
    const open = [
      ["/api/v1/auth/login", { email: sandboxEmail("sari", sandbox), password: sandboxPassword(SECRET, sandbox) }],
      ["/api/v1/auth/login", { email: sandboxEmail("sari", sandbox), password: "a wrong password" }],
      ["/api/v1/auth/reset", { token: "t".repeat(43), newPassword: "correct horse battery" }],
      ["/api/v1/auth/invitations/inspect", { token: "t".repeat(43) }],
      ["/api/v1/auth/invitations/accept", { token: "t".repeat(43), password: "correct horse battery" }],
    ] as const;
    const closed = [
      ["/api/v1/auth/password", { currentPassword: sandboxPassword(SECRET, sandbox), newPassword: "correct horse battery" }],
      ["/api/v1/invitations", { email: "new@elsewhere.example", role: "viewer" }],
      ["/api/v1/invitations/some-id/revoke", {}],
      [`/api/v1/members/${member}/reset-link`, {}],
      [`/api/v1/members/${member}/role`, { role: "owner" }],
    ] as const;
    const state = async () =>
      one(
        `SELECT (SELECT count(*)::int FROM ozeno_auth.sessions) AS sessions, (SELECT count(*)::int FROM ozeno_auth.login_failures) AS failures,
                (SELECT count(*)::int FROM ozeno_auth.auth_events) AS events, (SELECT count(*)::int FROM ozeno_auth.invitations) AS invitations,
                (SELECT md5(string_agg(password_digest::text || role, ',' ORDER BY u.id)) FROM ozeno_auth.users u JOIN ozeno_auth.memberships m ON m.user_id = u.id) AS accounts`,
      );

    // Without a session: 403 where the route never needed one, 401 where it did.
    let before = await state();
    for (const [path, body] of open) {
      const res = await ask(site, path, { method: "POST", body, address: "198.51.100.220" });
      expect([path, res.status, await res.json(), res.headers.get("set-cookie")]).toEqual([path, 403, NOT_IN_DEMO, null]);
    }
    for (const [path, body] of closed) {
      const res = await ask(site, path, { method: "POST", body, address: "198.51.100.220", company: sandbox });
      expect([path, res.status]).toEqual([path, 401]);
    }
    expect(await state()).toEqual(before);

    // As each of the five, and as someone of an ordinary company.
    let cookie = second.cookie;
    for (const as of CAST_KEYS) {
      cookie = await switchTo(cookie, as);
      before = await state();
      for (const [path, body] of [...open, ...closed]) {
        const res = await ask(site, path, { method: "POST", body, cookie, company: sandbox });
        expect([as, path, res.status, await res.json(), res.headers.get("set-cookie")]).toEqual([as, path, 403, NOT_IN_DEMO, null]);
      }
      expect(await state()).toEqual(before);
    }
    for (const [path, body] of [...open, ...closed]) {
      const res = await ask(site, path, { method: "POST", body, cookie: outsider });
      expect([path, res.status, await res.json()]).toEqual([path, 403, NOT_IN_DEMO]);
    }
    // The same requests are ordinary ones where demo mode is off.
    expect((await ask(plain, "/api/v1/auth/login", { method: "POST", body: open[1][1] })).status).toBe(401);
    await test.owner.query("DELETE FROM ozeno_auth.login_failures");
    second = { ...second, cookie: await switchTo(cookie, "sari") };
  }, 120_000);

  let agentToken: string;

  it("SITE-16: a sandbox with three active agents refuses another, whatever their names", async () => {
    const create = (name: string) => ask(site, "/api/v1/agents", { method: "POST", body: { name, permissions: ["accounting:read"] }, cookie: second.cookie, company: second.sandbox });
    // The assistant is the first of the three.
    const [one_, two] = [await create("Mine"), await create(ASSISTANT_NAME)];
    expect([one_.status, two.status]).toEqual([201, 201]);
    const made = (await two.json()) as { id: string; token: string };
    agentToken = ((await one_.json()) as { token: string }).token;
    const refused = await create("One more");
    expect([refused.status, await refused.json()]).toEqual([403, { error: "A demo company has 3 agents at most. Revoke one first" }]);
    // Asked at the same moment, still none gets in.
    expect((await Promise.all([create("A"), create("B"), create("C")])).map((res) => res.status)).toEqual([403, 403, 403]);
    expect(await count("ozeno_auth.agents WHERE company_id = $1 AND revoked_at IS NULL", [second.sandbox])).toBe(3);
    // Revoking one makes room for one.
    expect((await ask(site, `/api/v1/agents/${made.id}/revoke`, { method: "POST", cookie: second.cookie, company: second.sandbox })).status).toBe(200);
    expect((await Promise.all([create("A"), create("B")])).map((res) => res.status).sort()).toEqual([201, 403]);
    // Someone who may not create agents gets the route's own answer, not the limit's.
    const budi = await switchTo(second.cookie, "budi");
    expect((await ask(site, "/api/v1/agents", { method: "POST", body: { name: "Budi's", permissions: ["accounting:read"] }, cookie: budi, company: second.sandbox })).status).toBe(403);
    second = { ...second, cookie: await switchTo(budi, "sari") };
    // An ordinary company on the same server has no such limit.
    for (const name of ["1", "2", "3", "4"]) {
      expect((await ask(site, "/api/v1/agents", { method: "POST", body: { name, permissions: ["accounting:read"] }, cookie: outsider, company: "kayu-raya" })).status).toBe(201);
    }
  });

  it("SITE-09: the 121st read of a minute is refused, a report and a read over /mcp count as reads, and the next minute starts again", async () => {
    const read = () => ask(site, "/api/v1/auth/me", { cookie: second.cookie });
    const mcp = await mcpClient(site, agentToken);
    later += MINUTE;
    const statuses: number[] = [];
    const withToken = (path: string, body?: unknown) =>
      site.request(path, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": "203.0.113.2" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    for (let n = 0; n < 113; n += 1) {
      statuses.push((await read()).status);
    }
    // A report is asked with POST and is a read: this one is refused as a question, and still counted.
    statuses.push((await ask(site, "/api/v1/reports", { method: "POST", body: {}, cookie: second.cookie, company: second.sandbox })).status);
    // So are listing the tools, a tool that does not exist, and a route an agent may not use.
    expect((await withToken("/mcp", listTools)).status).toBe(200);
    await expect(mcp.callTool({ name: "no.such.tool", arguments: {} })).rejects.toThrow("Unknown tool");
    expect((await withToken("/api/v1/workspace")).status).toBe(403);
    expect(await callTool(mcp, "accounting.invoice.list", { limit: 1 })).toHaveProperty("value");
    expect(await callTool(mcp, "accounting.invoice.list", { limit: 1 })).toHaveProperty("value");
    statuses.push((await read()).status);
    expect([statuses.length, statuses.filter((status) => status === 200).length, statuses[113]]).toEqual([115, 114, 400]);

    const over = await read();
    expect([over.status, await over.json(), Number(over.headers.get("retry-after")) > 0]).toEqual([429, { error: "Too many requests. Try again in a moment" }, true]);
    expect(await callTool(mcp, "accounting.invoice.list", { limit: 1 })).toEqual({ error: "Too many requests. Try again in a moment" });
    expect((await mcp.callTool({ name: "no.such.tool", arguments: {} })).isError).toBe(true);
    expect([(await withToken("/mcp", listTools)).status, (await withToken("/api/v1/workspace")).status]).toEqual([429, 429]);
    // Another sandbox is not held back, and neither is leaving or switching in this one.
    expect((await ask(site, "/api/v1/auth/me", { cookie: third.cookie })).status).toBe(200);
    second = { ...second, cookie: await switchTo(second.cookie, "sari") };
    expect((await read()).status).toBe(429);
    later += MINUTE;
    expect((await read()).status).toBe(200);
    await mcp.close();
  }, 120_000);

  it("SITE-09: a seventh request at once waits for a place and is answered, and one without a place to wait is refused", async () => {
    later += MINUTE;
    const key = JSON.stringify([SANDBOX_TENANT, second.sandbox]);
    const write = (app: AppHandle) => ask(app, "/api/v1/actions/crm.contact.create", { method: "POST", body: { id: randomUUID(), kind: "organization", name: "Toko Antre" }, cookie: second.cookie, company: second.sandbox });
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // One place and nowhere to wait.
    const narrow = createOzenoApp({ pool: test.app, demo: { secret: SECRET, trustedProxies: 1, limits: { atOnce: 1, waiting: 0 } } }).app;
    const mcp = await mcpClient(narrow, agentToken);
    // While the company is locked, a write stays in hand.
    const holder = await test.owner.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
      const six = Array.from({ length: 6 }, () => write(site));
      await pause(300);
      let answered = false;
      const seventh = ask(site, "/api/v1/workspace", { cookie: second.cookie, company: second.sandbox }).then((res) => {
        answered = true;
        return res.status;
      });
      // A read needs no lock, so only the limit holds it. Another sandbox goes on.
      await pause(300);
      expect([answered, (await ask(site, "/api/v1/workspace", { cookie: third.cookie, company: third.sandbox })).status]).toEqual([false, 200]);

      const only = write(narrow);
      await pause(300);
      const refused = await ask(narrow, "/api/v1/workspace", { cookie: second.cookie, company: second.sandbox });
      expect([refused.status, Number(refused.headers.get("retry-after")) > 0]).toEqual([429, true]);
      expect(await callTool(mcp, "accounting.invoice.list", { limit: 1 })).toEqual({ error: "Too many requests at once. Try again in a moment" });

      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
      expect([(await Promise.all(six)).map((res) => res.status), await seventh, (await only).status]).toEqual([[200, 200, 200, 200, 200, 200], 200, 200]);
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
      await mcp.close();
    }
  }, 60_000);

  it("SITE-09: the 31st switch of an hour is refused, and the session stays as it was", async () => {
    later += 60 * MINUTE;
    let cookie = second.cookie;
    for (let n = 0; n < 30; n += 1) {
      cookie = await switchTo(cookie, n % 2 === 0 ? "budi" : "sari");
    }
    for (const path of ["/api/v1/demo/switch", "/api/v1/demo/start"]) {
      const res = await ask(site, path, { method: "POST", body: { as: "dewi" }, cookie, address: "198.51.100.230" });
      expect([path, res.status, res.headers.get("set-cookie"), Number(res.headers.get("retry-after")) > 0]).toEqual([path, 429, null, true]);
    }
    expect((await who(cookie))?.email).toBe(sandboxEmail("sari", second.sandbox));
    later += 60 * MINUTE;
    second = { ...second, cookie: await switchTo(cookie, "sari") };
  }, 120_000);

  it("SITE-09: the 11th try to start in a minute from one address is refused, before anything is claimed", async () => {
    const tryOnce = (address: string) => ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "nobody" }, address });
    const statuses: number[] = [];
    for (let n = 0; n < 11; n += 1) {
      statuses.push((await tryOnce("2001:db8:7:7::1")).status);
    }
    expect(statuses).toEqual([...Array.from({ length: 10 }, () => 400), 429]);
    // The same /64 is the same caller, and a caller cannot name another address left of the proxy's.
    expect((await tryOnce("2001:db8:7:7:ffff::9")).status).toBe(429);
    expect((await tryOnce("203.0.113.99, 2001:db8:7:7::2")).status).toBe(429);
    expect((await tryOnce("2001:db8:7:8::1")).status).toBe(400);
    later += MINUTE;
    expect((await tryOnce("2001:db8:7:7::1")).status).toBe(400);
    expect(await spares()).toBe(1);
  });

  it("SITE-09: an address past 30 unknown cookies or tokens in a minute is refused without a query", async () => {
    const address = "203.0.113.50";
    // Shaped as true ones are, so that only the database can tell.
    const unknownCookie = () => `ozeno_session=${randomBytes(32).toString("base64url")}`;
    const statuses: number[] = [];
    for (let n = 0; n < 15; n += 1) {
      statuses.push((await ask(site, "/api/v1/workspace", { cookie: unknownCookie(), address })).status);
      statuses.push((await site.request("/mcp", { method: "POST", headers: { authorization: `Bearer ozeno_agent_${randomBytes(32).toString("base64url")}`, "content-type": "application/json", "x-forwarded-for": address }, body: "{}" })).status);
    }
    expect(statuses).toEqual(Array.from({ length: 30 }, () => 401));
    const queries = [vi.spyOn(test.app, "query"), vi.spyOn(test.app, "connect")];
    try {
      // A true session from that address is refused as well: the whole address waits out the minute.
      for (const res of [await ask(site, "/api/v1/workspace", { cookie: unknownCookie(), address }), await ask(site, "/api/v1/auth/me", { cookie: second.cookie, address }), await ask(site, "/api/v1/demo", { address })]) {
        expect([res.status, Number(res.headers.get("retry-after")) > 0, res.headers.get("x-robots-tag")]).toEqual([429, true, "noindex"]);
      }
      expect(queries.map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
    } finally {
      queries.forEach((spy) => spy.mockRestore());
    }
    // Sent at the same moment, no more than thirty reach the database.
    const burst = vi.spyOn(test.app, "query");
    try {
      const all = await Promise.all(Array.from({ length: 200 }, () => ask(site, "/api/v1/workspace", { cookie: unknownCookie(), address: "203.0.113.53" })));
      expect([all.filter((res) => res.status === 401).length, all.filter((res) => res.status === 429).length, burst.mock.calls.length]).toEqual([30, 170, 30]);
    } finally {
      burst.mockRestore();
    }
    // And a crowd with true cookies behind one address is answered, every one.
    const crowd = await Promise.all(Array.from({ length: 60 }, () => ask(site, "/api/v1/auth/me", { cookie: outsider, address: "203.0.113.54" })));
    expect(crowd.filter((res) => res.status !== 200)).toEqual([]);
    // Other callers are not held back, and a request with no cookie at all never counted.
    expect((await ask(site, "/api/v1/auth/me", { cookie: second.cookie, address: "203.0.113.51" })).status).toBe(200);
    for (let n = 0; n < 40; n += 1) {
      expect((await ask(site, "/api/v1/workspace", { address: "203.0.113.52" })).status).toBe(401);
    }
    later += MINUTE;
    expect((await ask(site, "/api/v1/auth/me", { cookie: second.cookie, address })).status).toBe(200);
  });

  it("SITE-15: five builds finish while four other sandboxes are written to without pause, and no write is refused", async () => {
    // Written to where demo mode is off, so that only the database decides: the limits of a sandbox are not what is measured.
    const fourth = await start("dewi");
    expect(await spares()).toBe(0);
    const writers = await Promise.all(
      [first.sandbox, second.sandbox, third.sandbox, fourth.sandbox].map(async (sandbox) => ({ sandbox, cookie: await signIn(plain, sandboxEmail("dewi", sandbox), sandboxPassword(SECRET, sandbox)) })),
    );
    let building = true;
    const writes: { status: number; ms: number }[] = [];
    const writing = writers.map(async ({ sandbox, cookie }) => {
      while (building) {
        const began = Date.now();
        const res = await ask(plain, "/api/v1/actions/crm.contact.create", { method: "POST", body: { id: randomUUID(), kind: "organization", name: `Toko ${writes.length}` }, cookie, company: sandbox });
        writes.push({ status: res.status, ms: Date.now() - began });
      }
    });
    const builds: number[] = [];
    try {
      for (let n = 0; n < 5; n += 1) {
        const began = Date.now();
        expect(await buildSandbox({ owner: test.owner, app: test.app }, SECRET, 1000)).toMatch(/^kr-/);
        builds.push(Date.now() - began);
      }
    } finally {
      building = false;
      await Promise.all(writing);
    }
    for (const { cookie } of writers) {
      await ask(plain, "/api/v1/auth/logout", { method: "POST", cookie });
    }
    const size = await one<{ kb: number }>(
      `SELECT (sum(pg_total_relation_size(c.oid)) / 1024)::int AS kb FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('ozeno', 'ozeno_auth') AND c.relkind = 'r'`,
    );
    console.log(`After ${await count("ozeno.companies")} companies and the writes, the tables take ${size.kb} kB`);
    const slowest = writes.reduce((most, write) => Math.max(most, write.ms), 0);
    console.log(`SITE-15: five builds took ${builds.map((ms) => (ms / 1000).toFixed(1)).join(", ")} s beside ${writes.length} writes to four sandboxes; the slowest write took ${slowest} ms`);
    expect(writes.length).toBeGreaterThan(100);
    expect([...new Set(writes.map((write) => write.status))]).toEqual([200]);
    expect(await spares()).toBe(5);
    // One of the five is needed further on.
    await test.owner.query("UPDATE ozeno_auth.demo_sandboxes SET claimed_at = now() WHERE company_id IN (SELECT company_id FROM ozeno_auth.demo_sandboxes WHERE claimed_at IS NULL LIMIT 4)");
  }, 300_000);

  it("SITE-09: a sandbox is full after 600 writes, over /mcp too, and can still be read, switched in, left and replaced", async () => {
    const { cookie, sandbox } = third;
    const sari = await switchTo(cookie, "sari");
    const agent = await ask(site, "/api/v1/agents", { method: "POST", body: { name: "Writer", permissions: ["crm:read", "crm:write"] }, cookie: sari, company: sandbox });
    expect(agent.status).toBe(201);
    const mcp = await mcpClient(site, ((await agent.json()) as { token: string }).token);
    // Counted when it arrives, whatever comes of it: these name an action that does not exist.
    const statuses = new Set<number>();
    for (let n = 0; n < 598; n += 1) {
      statuses.add((await ask(site, "/api/v1/actions/no.such.action", { method: "POST", cookie: sari, company: sandbox })).status);
      if (n % 100 === 99) {
        later += MINUTE;
      }
    }
    expect([...statuses]).toEqual([404]);
    // The 600th, over /mcp: a proposal that is taken in.
    const proposed = await callTool(mcp, "crm.contact.create", { input: { id: randomUUID(), kind: "organization", name: "Toko Enam Ratus" }, reason: "The six hundredth write of this demo company." });
    expect(proposed).toHaveProperty("value");

    const full = { error: "This demo company is full. Start a new one" };
    const over = await ask(site, "/api/v1/actions/no.such.action", { method: "POST", cookie: sari, company: sandbox });
    expect([over.status, await over.json(), over.headers.get("retry-after")]).toEqual([429, { ...full, full: true }, null]);
    expect(await callTool(mcp, "crm.contact.create", { input: { id: randomUUID(), kind: "organization", name: "Toko" }, reason: "One more than a demo company holds." })).toEqual({ error: full.error });
    // A day later it is still full: this limit has no period.
    later += 24 * 60 * MINUTE;
    expect((await ask(site, "/api/v1/proposals", { method: "POST", cookie: sari, company: sandbox })).status).toBe(429);
    // Reading, switching and signing out go on, and so does another sandbox.
    expect((await ask(site, "/api/v1/workspace", { cookie: sari, company: sandbox })).status).toBe(200);
    expect(await callTool(mcp, "crm.order.list", { limit: 1 })).toHaveProperty("value");
    expect((await ask(site, "/api/v1/actions/no.such.action", { method: "POST", cookie: second.cookie, company: second.sandbox })).status).toBe(404);
    const dewi = await switchTo(sari, "dewi");
    const fresh = await ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "sari", fresh: true }, cookie: dewi, address: "198.51.100.240" });
    expect(fresh.status).toBe(200);
    const next = (await who(cookieOf(fresh)))!;
    expect([next.sandbox !== sandbox, await who(dewi), await spares()]).toEqual([true, undefined, 0]);
    expect((await ask(site, "/api/v1/auth/logout", { method: "POST", cookie: cookieOf(fresh) })).status).toBe(200);
    await mcp.close();
  }, 300_000);

  it("SITE-08: with no spare, starting answers 503 and builds nothing", async () => {
    const companies = await count("ozeno.companies");
    const res = await ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "sari" }, address: "198.51.100.250" });
    expect([res.status, res.headers.get("retry-after"), res.headers.get("set-cookie"), await res.json()]).toEqual([503, "30", null, { error: "The demo is getting ready. Try again in a moment" }]);
    expect([await count("ozeno.companies"), await count("ozeno_auth.demo_sandboxes WHERE started_at > now() - interval '5 seconds'")]).toEqual([companies, 0]);
  });

  it("SITE-09: the 11th company claimed from one address in an hour is refused, and the 31st in a day", async () => {
    // Listed as ready, and not there: each start claims one, and then fails to sign in.
    const list = async (from: number, to: number) => {
      for (let n = from; n < to; n += 1) {
        await test.owner.query("INSERT INTO ozeno_auth.demo_sandboxes (company_id, ready_at) VALUES ($1, now())", [fake(n)]);
      }
    };
    await list(100, 140);
    const address = "203.0.113.77";
    const claimed = () => count("ozeno_auth.demo_sandboxes WHERE claimed_at IS NOT NULL AND company_id LIKE 'kr-00000000%'");
    const tryStart = async () => {
      later += 7 * MINUTE;
      return (await ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "sari" }, address })).status;
    };
    logged.length = 0;
    // Ten in the first hour and the eleventh refused; later hours bring the day to thirty.
    const firstHour = [];
    for (let n = 0; n < 8; n += 1) {
      firstHour.push(await tryStart());
    }
    later -= 8 * 7 * MINUTE - 10 * MINUTE;
    for (let n = 0; n < 3; n += 1) {
      firstHour.push((await ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "sari" }, address })).status);
      later += MINUTE;
    }
    expect([firstHour, await claimed()]).toEqual([[...Array.from({ length: 10 }, () => 500), 429], 10]);
    later += 60 * MINUTE;
    const restOfDay = [];
    for (let n = 0; n < 21; n += 1) {
      restOfDay.push(await tryStart());
    }
    expect([restOfDay, await claimed()]).toEqual([[...Array.from({ length: 20 }, () => 500), 429], 30]);
    // Another address starts as always.
    expect([(await ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "sari" }, address: "203.0.113.78" })).status, await claimed()]).toEqual([500, 31]);

    // Sent at the same moment, still no more than ten pass: six are left of this address's ten.
    const burst = "203.0.113.79";
    const from = (n: number) => Promise.all(Array.from({ length: n }, () => ask(site, "/api/v1/demo/start", { method: "POST", body: { as: "sari" }, address: burst })));
    await test.owner.query("UPDATE ozeno_auth.demo_sandboxes SET claimed_at = now() WHERE claimed_at IS NULL");
    // Starts that found no spare count toward nothing.
    expect((await from(4)).map((res) => res.status)).toEqual([503, 503, 503, 503]);
    await list(200, 220);
    later += MINUTE;
    await from(4);
    later += MINUTE;
    const before = await claimed();
    const statuses = (await from(9)).map((res) => res.status).sort();
    expect([statuses, (await claimed()) - before]).toEqual([[429, 429, 429, 500, 500, 500, 500, 500, 500], 6]);

    // SITE-07: what the server logged of these failures names neither a password nor the secret.
    const lines = logged.join("\n");
    expect(logged.length).toBeGreaterThan(20);
    expect([lines.includes(SECRET_TEXT), lines.includes(sandboxPassword(SECRET, fake(100))), lines.includes(sandboxPassword(SECRET, fake(110)))]).toEqual([false, false, false]);
  }, 120_000);
});
