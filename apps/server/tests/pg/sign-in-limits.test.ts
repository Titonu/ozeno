import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { createUser, grant, provisionCompany, TEST_ORIGIN, type AppHandle } from "./fixtures.js";

/** Sign-in limits (specs/assurance.spec.md §6) on a real database. */

const PASSWORD = "correct horse battery";
const WRONG = "wrong wrong wrong";

let test: TestDatabase;
let app: AppHandle;
let behindProxy: AppHandle;

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app }).app;
  behindProxy = createOzenoApp({ pool: test.app, trustedProxies: 1 }).app;
  await provisionCompany(test, "t", "c", "Limits Co");
  for (const email of ["ana@c.test", "ben@c.test"]) {
    await grant(test, await createUser(test, email, PASSWORD), "t", "c", "viewer");
  }
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

beforeEach(async () => {
  await test.owner.query("DELETE FROM ozeno_auth.login_failures");
  await test.owner.query("DELETE FROM ozeno_auth.login_addresses");
  await test.owner.query("DELETE FROM ozeno_auth.refusal_counts");
});

/** The clock the test sets: everything the limits remember happened this much longer ago. */
async function pass(seconds: number): Promise<void> {
  await test.owner.query("UPDATE ozeno_auth.login_failures SET last_at = last_at - make_interval(secs => $1), wait_until = wait_until - make_interval(secs => $1)", [seconds]);
  await test.owner.query(
    `UPDATE ozeno_auth.login_addresses SET first_at = first_at - make_interval(secs => $1), last_at = last_at - make_interval(secs => $1),
            recent = ARRAY(SELECT at - make_interval(secs => $1) FROM unnest(recent) WITH ORDINALITY AS r (at, n) ORDER BY n)`,
    [seconds],
  );
}

interface From {
  readonly remote?: string;
  readonly forwarded?: string;
  readonly cookie?: string;
  readonly on?: AppHandle;
}

async function post(path: string, body: unknown, { remote = "203.0.113.5", forwarded, cookie, on = app }: From = {}): Promise<Response> {
  return on.request(
    `/api/v1/auth/${path}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: TEST_ORIGIN,
        "user-agent": "Test browser",
        ...(forwarded === undefined ? {} : { "x-forwarded-for": forwarded }),
        ...(cookie === undefined ? {} : { cookie }),
      },
      body: JSON.stringify(body),
    },
    { incoming: { socket: { remoteAddress: remote } } },
  );
}
const login = (email: string, password: string, from?: From): Promise<Response> => post("login", { email, password }, from);
const cookieOf = (res: Response): string => (res.headers.get("set-cookie") ?? "").split(";")[0]!;

/** As if this address had failed `count` times just now. */
async function failedBefore(address: string, count: number): Promise<void> {
  await test.owner.query("INSERT INTO ozeno_auth.login_addresses (address, recent) VALUES ($1, array_fill(now(), ARRAY[$2::int]))", [address, count]);
}

describe("I-ASR-05: an address that failed 50 times is refused, and others are not", () => {
  it("counts real failures, unknown emails and attempts inside a wait, and refuses the right password after the 50th", async () => {
    await failedBefore("203.0.113.5", 46);
    expect((await login("nobody@c.test", WRONG)).status).toBe(401);
    expect((await login("nobody@c.test", WRONG)).status).toBe(429);
    expect((await login("ben@c.test", WRONG)).status).toBe(401);
    expect((await login("ana@c.test", PASSWORD)).status).toBe(200);
    expect((await login("nobody-else@c.test", WRONG)).status).toBe(401);

    const refused = await login("ana@c.test", PASSWORD);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("set-cookie")).toBeNull();
    const wait = Number(refused.headers.get("retry-after"));
    expect(wait).toBeGreaterThan(14 * 60);
    expect(wait).toBeLessThanOrEqual(15 * 60);
    expect(((await refused.json()) as { error: string }).error).toBe("Too many failed sign-ins. Try again in 15 minutes");
    expect((await login("ana@c.test", PASSWORD, { remote: "203.0.113.6" })).status).toBe(200);

    await pass(15 * 60 + 1);
    expect((await login("ana@c.test", PASSWORD)).status).toBe(200);
  });

  it("does not count a refused attempt, so the limit ends 15 minutes after the failures", async () => {
    await failedBefore("203.0.113.5", 50);
    await pass(14 * 60);
    expect((await login("ana@c.test", PASSWORD)).status).toBe(429);
    await pass(61);
    expect((await login("ana@c.test", PASSWORD)).status).toBe(200);
  });

  it("counts two IPv6 addresses in one /64 as one, and a mapped IPv4 address as itself", async () => {
    await failedBefore("2001:db8:1:2::/64", 49);
    await failedBefore("198.51.100.7", 50);
    expect((await login("nobody@c.test", WRONG, { remote: "2001:db8:1:2::1" })).status).toBe(401);
    expect((await login("ana@c.test", PASSWORD, { remote: "2001:db8:1:2:ffff::9" })).status).toBe(429);
    expect((await login("ana@c.test", PASSWORD, { remote: "2001:db8:1:3::1" })).status).toBe(200);
    expect((await login("ana@c.test", PASSWORD, { remote: "::ffff:198.51.100.7" })).status).toBe(429);
  });
});

describe("I-ASR-06: X-Forwarded-For counts only as far as proxies are configured", () => {
  it("is ignored without a proxy, and read from the right with one", async () => {
    await failedBefore("203.0.113.5", 50);
    await failedBefore("198.51.100.1", 50);
    expect((await login("ana@c.test", PASSWORD, { forwarded: "192.0.2.1" })).status).toBe(429);
    expect((await login("ana@c.test", PASSWORD, { remote: "203.0.113.9", forwarded: "198.51.100.1" })).status).toBe(200);
    const proxied = { on: behindProxy, remote: "172.18.0.1" };
    expect((await login("ana@c.test", PASSWORD, { ...proxied, forwarded: "192.0.2.1, 198.51.100.1" })).status).toBe(429);
    expect((await login("ana@c.test", PASSWORD, { ...proxied, forwarded: "198.51.100.1, 192.0.2.1" })).status).toBe(200);
  });

  it("has no limit per address for a private connection, and the wait then belongs to the email alone", async () => {
    await failedBefore("172.18.0.1", 50);
    expect((await login("ana@c.test", WRONG, { remote: "172.18.0.1" })).status).toBe(401);
    expect((await login("ana@c.test", PASSWORD, { remote: "10.1.2.3" })).status).toBe(429);
    expect((await login("ben@c.test", PASSWORD, { remote: "172.18.0.1" })).status).toBe(200);
    expect((await test.owner.query("SELECT address FROM ozeno_auth.login_failures")).rows).toEqual([{ address: "" }]);
  });
});

describe("I-ASR-21: the growing wait", () => {
  it("doubles to 15 minutes, is not lengthened by attempts inside it, and ends with a correct sign-in", async () => {
    for (const seconds of [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 900, 900]) {
      expect((await login("ana@c.test", WRONG)).status).toBe(401);
      for (let again = 0; again < 2; again++) {
        const inside = await login("ana@c.test", PASSWORD);
        expect(inside.status).toBe(429);
        const wait = Number(inside.headers.get("retry-after"));
        expect(wait).toBeLessThanOrEqual(seconds);
        expect(wait).toBeGreaterThanOrEqual(Math.max(1, seconds - 2));
      }
      await pass(seconds);
    }
    expect((await login("ana@c.test", PASSWORD)).status).toBe(200);
    expect((await login("ana@c.test", WRONG)).status).toBe(401);
    expect(Number((await login("ana@c.test", WRONG)).headers.get("retry-after"))).toBe(1);
  }, 60_000);

  it("answers the same for an email with an account and one without, and stores no typed email", async () => {
    const answers = async (email: string, remote: string) => {
      const out = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await login(email, WRONG, { remote });
        out.push([res.status, res.headers.get("retry-after"), await res.text()]);
      }
      return out;
    };
    expect(await answers("ana@c.test", "203.0.113.20")).toEqual(await answers("nobody@c.test", "203.0.113.21"));
    for (const table of ["login_failures", "login_addresses", "refusal_counts"]) {
      const { rows } = await test.owner.query<{ row: string }>(`SELECT t::text AS row FROM ozeno_auth.${table} t`);
      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toContain("c.test");
    }
  });

  it("leaves the same email free at another address", async () => {
    expect((await login("ana@c.test", WRONG)).status).toBe(401);
    expect((await login("ana@c.test", PASSWORD)).status).toBe(429);
    expect((await login("ana@c.test", PASSWORD, { remote: "203.0.113.6" })).status).toBe(200);
  });

  it("lets one guess through when many are sent at the same moment", async () => {
    const guesses = Array.from({ length: 4 }, () => login("ana@c.test", WRONG, { remote: "172.18.0.1" }));
    expect((await Promise.all(guesses)).map((res) => res.status).sort()).toEqual([401, 429, 429, 429]);
    expect((await test.owner.query("SELECT failures FROM ozeno_auth.login_failures")).rows).toEqual([{ failures: 1 }]);
  });

  it("forgets a wait 24 hours after its last failure", async () => {
    await login("ana@c.test", WRONG);
    await pass(60);
    await login("ana@c.test", WRONG);
    await pass(24 * 3600 + 1);
    await login("ben@c.test", WRONG);
    expect((await test.owner.query("SELECT failures FROM ozeno_auth.login_failures")).rows).toEqual([{ failures: 1 }]);
    expect((await test.owner.query("SELECT 1 FROM ozeno_auth.login_addresses")).rowCount).toBe(1);
  });
});

describe("I-ASR-08: wrong current passwords end the session", () => {
  const change = (cookie: string, currentPassword: string) => post("password", { currentPassword, newPassword: "another correct horse" }, { cookie });
  const me = (cookie: string) => app.request("/api/v1/auth/me", { headers: { cookie } });

  it("ends it at the fifth in a row, changes nothing, and is never refused by a wait", async () => {
    const other = cookieOf(await login("ben@c.test", PASSWORD));
    const cookie = cookieOf(await login("ben@c.test", PASSWORD));
    expect((await login("ben@c.test", WRONG)).status).toBe(401);
    for (let attempt = 0; attempt < 4; attempt++) {
      expect((await change(cookie, WRONG)).status).toBe(403);
    }
    const last = await change(cookie, WRONG);
    expect(last.status).toBe(401);
    expect(last.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await me(cookie)).status).toBe(401);
    expect((await me(other)).status).toBe(200);
    await pass(2);
    expect((await login("ben@c.test", PASSWORD)).status).toBe(200);
  }, 60_000);

  it("counts only failures in a row, and a wait on the email does not refuse the right one", async () => {
    const id = await createUser(test, "cai@c.test", PASSWORD);
    await grant(test, id, "t", "c", "viewer");
    const cookie = cookieOf(await login("cai@c.test", PASSWORD));
    await login("cai@c.test", WRONG);
    // Still waiting a minute from now: the hashes below take a while.
    await pass(-60);
    for (let attempt = 0; attempt < 4; attempt++) {
      expect((await change(cookie, WRONG)).status).toBe(403);
    }
    expect((await login("cai@c.test", PASSWORD)).status).toBe(429);
    expect((await change(cookie, PASSWORD)).status).toBe(200);
    expect((await change(cookie, WRONG)).status).toBe(403);
    expect((await me(cookie)).status).toBe(200);
  }, 60_000);
});

describe("I-ASR-09: a flood adds counts, not rows", () => {
  const counts = async () =>
    (await test.owner.query<{ kind: string; rows: number; count: number }>("SELECT kind, count(*)::int AS rows, sum(count)::int AS count FROM ozeno_auth.refusal_counts GROUP BY kind ORDER BY kind")).rows;

  it("adds one event per wait and one count per kind for a thousand attempts from one address", async () => {
    const before = (await test.owner.query<{ n: string }>("SELECT COALESCE(max(seq), 0)::text AS n FROM ozeno_auth.auth_events")).rows[0]!.n;
    const remote = "203.0.113.77";
    expect((await login("ana@c.test", WRONG, { remote })).status).toBe(401);
    expect((await login("nobody@c.test", WRONG, { remote })).status).toBe(401);
    for (let batch = 0; batch < 20; batch++) {
      await Promise.all(
        Array.from({ length: 50 }, async (_, n) => {
          const res = n % 2 === 0 ? await login("ana@c.test", WRONG, { remote }) : await app.request("/api/v1/actions", { headers: { authorization: "Bearer ozeno_agent_made-up" } }, { incoming: { socket: { remoteAddress: remote } } });
          expect([401, 429]).toContain(res.status);
        }),
      );
    }
    const events = (await test.owner.query<{ action: string; n: number }>("SELECT action, count(*)::int AS n FROM ozeno_auth.auth_events WHERE seq > $1 GROUP BY action ORDER BY action", [before])).rows;
    const byAction = Object.fromEntries(events.map(({ action, n }) => [action, n]));
    expect(Object.keys(byAction).every((action) => ["login_failed", "login_waiting"].includes(action))).toBe(true);
    expect(byAction["login_waiting"]!).toBeLessThanOrEqual(byAction["login_failed"]!);
    const totals = await counts();
    expect(totals.map(({ kind, rows }) => [kind, rows])).toEqual([["address_limited", 1], ["agent_token", 1], ["unknown_email", 1]]);
    expect(totals.find(({ kind }) => kind === "agent_token")?.count).toBe(500);
  }, 60_000);

  it("holds at most 1,000 addresses an hour and one shared entry, for counts and for waits", async () => {
    const address = "'198.' || (n / 62500) || '.' || (n / 250 % 250) || '.' || (n % 250)";
    await test.app.query(
      `SELECT set_config('app.caller_address', ${address}, false), ozeno_auth.count_refused_token(), ozeno_auth.login('flood' || n || '@x.test', $1, $2, true) FROM generate_series(1, 2000) n`,
      [randomBytes(32), randomBytes(32)],
    );
    expect((await counts()).every(({ rows }) => rows <= 1001)).toBe(true);
    expect((await counts()).find(({ kind }) => kind === "agent_token")).toEqual({ kind: "agent_token", rows: 1001, count: 2000 });
    const stored = async (table: string) => (await test.owner.query<{ n: number }>(`SELECT count(DISTINCT address)::int AS n FROM ozeno_auth.${table}`)).rows[0]!.n;
    expect([await stored("login_addresses"), await stored("login_failures")]).toEqual([1001, 1001]);

    // Someone new shares the flood's entry, and someone known before keeps their own.
    expect((await login("ana@c.test", PASSWORD, { remote: "203.0.113.200" })).status).toBe(429);
    expect((await login("ana@c.test", PASSWORD, { remote: "198.0.0.5" })).status).toBe(200);
    await pass(3601);
    expect((await login("ana@c.test", PASSWORD, { remote: "203.0.113.200" })).status).toBe(200);
  }, 60_000);

  it("removes counts older than 30 days with the next write", async () => {
    await test.owner.query("INSERT INTO ozeno_auth.refusal_counts (hour, kind, address, count) VALUES (now() - interval '31 days', 'agent_token', 'old', 9), (now() - interval '29 days', 'agent_token', 'kept', 9)");
    await app.request("/mcp", { method: "POST", headers: { authorization: "Bearer made-up" } }, { incoming: { socket: { remoteAddress: "203.0.113.5" } } });
    expect((await test.owner.query("SELECT address FROM ozeno_auth.refusal_counts ORDER BY address")).rows).toEqual([{ address: "203.0.113.5" }, { address: "kept" }]);
  });

  it("removes what is older than a day with the next failure, and leaves a row that another attempt holds", async () => {
    await test.owner.query(
      `INSERT INTO ozeno_auth.login_addresses (address, first_at, last_at, recent)
       SELECT a, now() - age, now() - age, ARRAY[now() - age] FROM (VALUES ('old', interval '25 hours'), ('held', interval '25 hours'), ('kept', interval '23 hours')) AS v (a, age)`,
    );
    await test.owner.query(
      `INSERT INTO ozeno_auth.login_failures (email_hash, address, failures, last_at, wait_until)
       SELECT sha256(convert_to(a, 'UTF8')), a, 1, now() - age, now() - age FROM (VALUES ('old', interval '25 hours'), ('held', interval '25 hours'), ('kept', interval '23 hours')) AS v (a, age)`,
    );
    const stored = async (table: string) => (await test.owner.query<{ address: string }>(`SELECT address FROM ozeno_auth.${table} ORDER BY address`)).rows.map(({ address }) => address);
    const other = await test.owner.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM ozeno_auth.login_addresses WHERE address = 'held' FOR UPDATE");
      await other.query("SELECT 1 FROM ozeno_auth.login_failures WHERE address = 'held' FOR UPDATE");
      expect((await login("ana@c.test", WRONG)).status).toBe(401);
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
    expect(await stored("login_addresses")).toEqual(["203.0.113.5", "held", "kept"]);
    expect(await stored("login_failures")).toEqual(["203.0.113.5", "held", "kept"]);
  });
});
