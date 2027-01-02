import { spawnSync } from "node:child_process";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { sha256 } from "../../src/password.js";
import type { PasswordResetRow, SecurityEventRow } from "../../src/security-events.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, TEST_ORIGIN, type AppHandle } from "./fixtures.js";

/** Security events (specs/assurance.spec.md §7) on a real database. */

const PASSWORD = "correct horse battery";
const WRONG = "wrong wrong wrong";
const A = { tenant: "tenant-a", company: "company-a" };
const B = { tenant: "tenant-b", company: "company-b" };
/** A second company of tenant A. */
const A2 = { tenant: "tenant-a", company: "company-a2" };

let test: TestDatabase;
let app: AppHandle;
const logLines: string[] = [];

interface EventRow {
  readonly seq: string;
  readonly action: string;
  readonly email: string;
  readonly actor_user_id: string | null;
  readonly tenant_id: string | null;
  readonly address: string | null;
  readonly user_agent: string | null;
  readonly session_ref: string | null;
  readonly agent_id: string | null;
  readonly permission: string | null;
  readonly route: string | null;
}

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app, log: (line) => logLines.push(line) }).app;
  await provisionCompany(test, A.tenant, A.company, "Company A");
  await provisionCompany(test, B.tenant, B.company, "Company B");
  await provisionCompany(test, A2.tenant, A2.company, "Company A2");
  const people: readonly (readonly [string, readonly (typeof A)[], string])[] = [
    ["owner@a.test", [A], "owner"],
    ["second@a.test", [A], "owner"],
    ["sales@a.test", [A], "sales"],
    ["member@a.test", [A], "viewer"],
    ["both@x.test", [A, B], "viewer"],
    ["owner@b.test", [B], "owner"],
    ["group@a.test", [A, A2], "viewer"],
    ["owner@a2.test", [A2], "owner"],
    ["only@a2.test", [A2], "viewer"],
  ];
  for (const [email, companies, role] of people) {
    const id = await createUser(test, email, PASSWORD);
    for (const { tenant, company } of companies) {
      await grant(test, id, tenant, company, role);
    }
  }
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

const USER_AGENT = `Test browser ${"x".repeat(300)}`;

async function send(path: string, body: unknown, { cookie, scope, remote = "203.0.113.5", token }: { cookie?: string; scope?: typeof A; remote?: string; token?: string } = {}): Promise<Response> {
  return app.request(
    `/api/v1/${path}`,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        ...(token === undefined ? { origin: TEST_ORIGIN } : { authorization: `Bearer ${token}` }),
        ...(cookie === undefined ? {} : { cookie }),
        ...(scope === undefined ? {} : { "x-tenant-id": scope.tenant, "x-company-id": scope.company }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { incoming: { socket: { remoteAddress: remote } } },
  );
}

async function signedIn(email: string, password = PASSWORD): Promise<string> {
  const res = await send("auth/login", { email, password });
  expect(res.status).toBe(200);
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

const lastSeq = async (): Promise<string> => (await test.owner.query<{ n: string }>("SELECT COALESCE(max(seq), 0)::text AS n FROM ozeno_auth.auth_events")).rows[0]!.n;
const since = async (seq: string): Promise<readonly EventRow[]> => (await test.owner.query<EventRow>("SELECT * FROM ozeno_auth.auth_events WHERE seq > $1 ORDER BY seq", [seq])).rows;
const noWaits = () => test.owner.query("DELETE FROM ozeno_auth.login_failures");

async function resetBy(ownerEmail: string, email: string): Promise<void> {
  const owner = await signedIn(ownerEmail);
  const id = await createUser(test, email, PASSWORD);
  const link = (await (await send(`members/${id}/reset-link`, {}, { cookie: owner, scope: A })).json()) as { link: string };
  expect((await send("auth/reset", { token: link.link.split("reset=")[1], password: PASSWORD })).status).toBe(200);
}

function admin(...args: readonly string[]) {
  const url = new URL(env["DATABASE_URL"]!);
  url.pathname = `/${test.dbName}`;
  const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const { status, stdout, stderr } = spawnSync(file("../../node_modules/.bin/tsx"), [file("../../src/admin.ts"), ...args], {
    encoding: "utf8",
    env: Object.assign({}, env, { DATABASE_OWNER_URL: url.toString() }),
    input: `${PASSWORD}\n`,
    timeout: 60_000,
  });
  return { status, stdout, stderr };
}

describe("I-ASR-10: every event is written, and none can be changed", () => {
  it("records sign-in, failure, the first attempt in a wait, sign-out and a session ended by wrong passwords", async () => {
    const start = await lastSeq();
    const cookie = await signedIn("member@a.test");
    await send("auth/login", { email: "member@a.test", password: WRONG });
    await send("auth/login", { email: "member@a.test", password: PASSWORD });
    await send("auth/login", { email: "member@a.test", password: PASSWORD });
    await noWaits();
    await send("auth/logout", {}, { cookie });
    const other = await signedIn("member@a.test");
    for (let attempt = 0; attempt < 5; attempt++) {
      await send("auth/password", { currentPassword: WRONG, newPassword: "another correct horse" }, { cookie: other });
    }
    const events = await since(start);
    expect(events.map(({ action }) => action)).toEqual(["login", "login_failed", "login_waiting", "logout", "login", "session_ended:wrong_passwords"]);
    expect(events.every((event) => event.address === "203.0.113.5" && event.user_agent === USER_AGENT.slice(0, 200) && event.email === "member@a.test" && event.tenant_id === A.tenant)).toBe(true);
    // Who tried is unknown for a failure, and a session keeps one name from sign-in to its end.
    expect(events.map(({ actor_user_id, session_ref }) => [actor_user_id !== null, session_ref !== null])).toEqual([[true, true], [false, false], [false, false], [true, true], [true, true], [true, true]]);
    expect(events[3]!.session_ref).toBe(events[0]!.session_ref);
    expect(events[5]!.session_ref).toBe(events[4]!.session_ref);
    expect(events[4]!.session_ref).not.toBe(events[0]!.session_ref);
    const text = JSON.stringify(events);
    for (const secret of [PASSWORD, WRONG, cookie.split("=")[1]!, sha256(Buffer.from(cookie.split("=")[1]!, "base64url")).toString("hex")]) {
      expect(text).not.toContain(secret);
    }
  }, 60_000);

  it("records who was refused which permission on which route, once a minute, and never the input", async () => {
    const cookie = await signedIn("sales@a.test");
    const start = await lastSeq();
    const close = () => send("actions/accounting.period.close", { periodId: "canary-period" }, { cookie, scope: A });
    for (const res of [await close(), await close(), await send("trial-balance", undefined, { cookie, scope: A }), await send("members", undefined, { cookie, scope: A })]) {
      expect(res.status).toBe(403);
    }
    const events = await since(start);
    expect(events.map(({ action, permission, route }) => [action, permission, route])).toEqual([
      ["permission_refused", "accounting:close_period", "POST /api/v1/actions/:name"],
      ["permission_refused", "accounting:read", "GET /api/v1/trial-balance"],
      ["permission_refused", "members:manage", "GET /api/v1/members"],
    ]);
    expect(events.every((event) => event.email === "sales@a.test" && event.tenant_id === A.tenant && event.session_ref !== null && event.address === "203.0.113.5")).toBe(true);
    expect(JSON.stringify(events)).not.toContain("canary");
    expect(logLines).toEqual([]);
  });

  it("records the same refusal again after a minute, and in each company", async () => {
    const cookie = await signedIn("group@a.test");
    const start = await lastSeq();
    const members = (scope: typeof A) => send("members", undefined, { cookie, scope });
    await test.owner.query(
      `INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id, permission, route, at)
       SELECT 'permission_refused', email, id, $1, $2, 'members:manage', 'GET /api/v1/members', now() - interval '61 seconds' FROM ozeno_auth.users WHERE email = 'group@a.test'`,
      [A.tenant, A.company],
    );
    for (const scope of [A, A, A2, A2]) {
      expect((await members(scope)).status).toBe(403);
    }
    const found = await test.owner.query("SELECT company_id FROM ozeno_auth.auth_events WHERE seq > $1 ORDER BY seq", [start]);
    expect(found.rows).toEqual([A, A, A2].map(({ company }) => ({ company_id: company })));
  });

  it("says what was refused when it is a note", async () => {
    const [viewer, sales] = [await signedIn("member@a.test"), await signedIn("sales@a.test")];
    const start = await lastSeq();
    expect(viewer).not.toBe(sales);
    const res = await send("records/sales_order/none/notes", { id: "01890a5d-ac96-774b-bcce-b302099a8057", body: "canary" }, { cookie: viewer, scope: A });
    expect(res.status).toBe(403);
    const events = await since(start);
    expect(events.map(({ permission }) => permission)).toEqual(["notes:write"]);
    expect(JSON.stringify(events)).not.toContain("canary");
  });

  it("records the address and browser of changes to members, links and agents", async () => {
    const owner = await signedIn("owner@a.test");
    const id = await createUser(test, "changed@a.test", PASSWORD);
    await grant(test, id, A.tenant, A.company, "viewer");
    const as = { cookie: owner, scope: A };
    const start = await lastSeq();
    const made: number[] = [];
    made.push((await send("invitations", { email: "new@a.test", role: "viewer" }, as)).status);
    made.push((await send(`members/${id}/role`, { role: "sales" }, as)).status);
    made.push((await send(`members/${id}/reset-link`, {}, as)).status);
    const agent = await send("agents", { name: "Brief", permissions: ["crm:read"] }, as);
    made.push(agent.status);
    made.push((await send(`agents/${((await agent.json()) as { id: string }).id}/revoke`, {}, as)).status);
    expect(made.every((status) => status < 300)).toBe(true);
    const events = await since(start);
    expect(events.map(({ action }) => action.split(":")[0])).toEqual(["invited", "member_role", "reset_link_created", "agent_created", "agent_revoked"]);
    expect(events.every((event) => event.address === "203.0.113.5" && event.user_agent?.startsWith("Test browser") === true && event.session_ref !== null)).toBe(true);
  }, 60_000);

  it("records an agent's refused route and tool under the agent, over both versions of the protocol", async () => {
    const owner = await signedIn("owner@a.test");
    const made = (await (await send("agents", { name: "Scout", permissions: ["crm:read"] }, { cookie: owner, scope: A })).json()) as { id: string; token: string };
    const start = await lastSeq();
    expect((await send("proposals", { action: "crm.opportunity.advance", input: {} }, { token: made.token })).status).toBe(403);
    // Routes no agent may use.
    expect((await send("trial-balance", undefined, { token: made.token })).status).toBe(403);
    expect((await send("members/some-person/role", { role: "owner" }, { token: made.token })).status).toBe(403);
    for (const version of ["current", "legacy"] as const) {
      const client = await mcpClient(app, made.token, version);
      await expect(callTool(client, version === "current" ? "purchase.order.receive_line" : "crm.opportunity.advance", { input: {} })).rejects.toThrow("Unknown tool");
      await expect(callTool(client, "no.such.tool")).rejects.toThrow("Unknown tool");
      await client.close();
    }
    const events = await since(start);
    expect(events.map(({ permission, route }) => [permission, route])).toEqual([
      ["crm:write", "POST /api/v1/proposals"],
      [null, "GET /api/v1/trial-balance"],
      [null, "POST /api/v1/members/:userId/role"],
      ["purchase:receive", "purchase.order.receive_line"],
      ["crm:write", "crm.opportunity.advance"],
    ]);
    expect(events.every((event) => event.agent_id === made.id && event.actor_user_id === null && event.email === "owner@a.test")).toBe(true);
  });

  it("refuses to change, empty or shorten the table, as either login", async () => {
    await signedIn("member@a.test");
    for (const statement of ["UPDATE ozeno_auth.auth_events SET address = 'x'", "TRUNCATE ozeno_auth.auth_events", "DELETE FROM ozeno_auth.auth_events"]) {
      await expect(test.owner.query(statement)).rejects.toThrow(/Security events cannot be changed|kept for 400 days/);
      await expect(test.app.query(statement)).rejects.toThrow(/permission denied/);
    }
    await expect(test.app.query("INSERT INTO ozeno_auth.auth_events (action, email, at) VALUES ('login', 'x', now() - interval '500 days')")).rejects.toThrow(/permission denied/);
  });

  it("lets the command line remove what is older than 400 days and nothing else, and read the rest", async () => {
    await test.owner.query("INSERT INTO ozeno_auth.auth_events (action, email, at) VALUES ('login', 'old@x.test', now() - interval '401 days'), ('login', 'kept@x.test', now() - interval '399 days')");
    await send("auth/login", { email: "nobody@x.test", password: WRONG });
    expect(admin("prune-events")).toMatchObject({ status: 0, stdout: "Removed 1 security events older than 400 days\n" });
    expect((await test.owner.query("SELECT email FROM ozeno_auth.auth_events WHERE email IN ('old@x.test', 'kept@x.test')")).rows).toEqual([{ email: "kept@x.test" }]);
    const listed = admin("security-events", "--email", "kept@x.test").stdout.trim().split("\n").map((line) => JSON.parse(line) as { email: string });
    expect(listed.map(({ email }) => email)).toEqual(["kept@x.test"]);
    expect(admin("refusal-counts").stdout).toContain('"kind": "unknown_email"');
  }, 60_000);

  it("answers the refusal even when the event cannot be written, and logs that", async () => {
    await test.owner.query("ALTER FUNCTION ozeno_auth.count_refused_token() RENAME TO count_refused_token_away");
    try {
      expect((await send("actions", undefined, { token: "ozeno_agent_made-up" })).status).toBe(401);
    } finally {
      await test.owner.query("ALTER FUNCTION ozeno_auth.count_refused_token_away() RENAME TO count_refused_token");
    }
    expect(logLines.splice(0).map((line) => (JSON.parse(line) as { event: string }).event)).toEqual(["refused agent token not recorded"]);
  });
});

describe("I-ASR-11: an owner reads the events of their own company only", () => {
  interface Page {
    readonly rows: readonly SecurityEventRow[];
    readonly nextCursor?: string;
  }

  it("shows what a member of several companies of the same tenant does to the owner of each, and nobody else", async () => {
    await signedIn("group@a.test");
    await signedIn("only@a2.test");
    const list = async (email: string, scope: typeof A) => ((await (await send("security-events", undefined, { cookie: await signedIn(email), scope })).json()) as Page).rows;
    const [a, a2, b] = [await list("owner@a.test", A), await list("owner@a2.test", A2), await list("owner@b.test", B)];
    expect([a, a2, b].map((rows) => rows.some(({ email, action }) => email === "group@a.test" && action === "login"))).toEqual([true, true, false]);
    expect([a, a2, b].map((rows) => rows.some(({ email }) => email === "only@a2.test"))).toEqual([false, true, false]);
    for (const rows of [a, a2]) {
      expect(rows.map(({ id }) => Number(id))).toEqual(rows.map(({ id }) => Number(id)).sort((x, y) => y - x));
    }
  });

  it("names the agent that was created, and gives as many rows as asked for, 100 at most", async () => {
    const cookie = await signedIn("owner@a.test");
    const as = { cookie, scope: A };
    expect((await send("agents", { name: "Ledger clerk", permissions: ["crm:read"] }, as)).status).toBe(201);
    const page = (await (await send("security-events?limit=1", undefined, as)).json()) as Page;
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({ agent: "Ledger clerk", actor: "owner@a.test" });
    expect(page.nextCursor).toBe(page.rows[0]!.id);
    expect((await send("security-events?limit=101", undefined, as)).status).toBe(400);
  });

  it("does not say that a member reset their own password when the command line did", async () => {
    expect(admin("reset-password", "--email", "sales@a.test").status).toBe(0);
    const page = (await (await send("security-events", undefined, { cookie: await signedIn("owner@a.test"), scope: A })).json()) as Page;
    expect(page.rows.find(({ action }) => action === "password_reset_admin")).toMatchObject({ email: "sales@a.test", actor: null });
  }, 60_000);

  it("shows no other company's events, and none of what a member of two tenants does", async () => {
    await signedIn("both@x.test");
    await send("auth/login", { email: "both@x.test", password: WRONG });
    await noWaits();
    const [ownerA, ownerB] = [await signedIn("owner@a.test"), await signedIn("owner@b.test")];
    const a = (await (await send("security-events", undefined, { cookie: ownerA, scope: A })).json()) as Page;
    const b = (await (await send("security-events", undefined, { cookie: ownerB, scope: B })).json()) as Page;
    expect(new Set(b.rows.map(({ email }) => email))).toEqual(new Set(["owner@b.test"]));
    expect(a.rows[0]).toMatchObject({ action: "login", email: "owner@a.test", actor: "owner@a.test", address: "203.0.113.5" });
    expect(a.rows.some(({ email }) => email.endsWith("b.test") || email === "both@x.test")).toBe(false);
  });

  it("pages newest first without a gap or a repeat", async () => {
    const cookie = await signedIn("owner@a.test");
    await test.owner.query(`INSERT INTO ozeno_auth.auth_events (action, email, tenant_id, company_id) SELECT 'login', 'many@a.test', $1, $2 FROM generate_series(1, 120)`, [A.tenant, A.company]);
    const ids: string[] = [];
    for (let cursor: string | undefined = ""; cursor !== undefined; ) {
      const page = (await (await send(`security-events${cursor === "" ? "" : `?before=${cursor}`}`, undefined, { cookie, scope: A })).json()) as Page;
      expect(page.rows.length).toBeLessThanOrEqual(50);
      ids.push(...page.rows.map(({ id }) => id));
      cursor = page.nextCursor;
    }
    const all = await test.owner.query<{ id: string }>("SELECT seq::text AS id FROM ozeno_auth.auth_events e WHERE company_id = $1 OR (company_id IS NULL AND tenant_id = $2 AND email = 'group@a.test') ORDER BY e.seq DESC", [A.company, A.tenant]);
    expect(ids).toEqual(all.rows.map(({ id }) => id));
  });

  it("refuses anyone who is not an owner of that company, in the server and in the database", async () => {
    const [member, ownerB] = [await signedIn("member@a.test"), await signedIn("owner@b.test")];
    expect((await send("security-events", undefined, { cookie: member, scope: A })).status).toBe(403);
    expect((await send("security-events", undefined, { cookie: ownerB, scope: A })).status).toBe(403);
    expect((await call(app, "/api/v1/security-events")).status).toBe(401);
    const hash = sha256(Buffer.from(ownerB.split("=")[1]!, "base64url"));
    await expect(test.app.query("SELECT * FROM ozeno_auth.company_events($1, $2, $3, NULL, 50)", [hash, A.tenant, A.company])).rejects.toThrow(/Only an owner/);
  });
});

describe("I-ASR-22: a member sees every reset of their password that they did not make", () => {
  const resets = async (cookie: string) => ((await (await send("auth/resets", undefined, { cookie })).json()) as { resets: PasswordResetRow[] }).resets;
  const notices = async (cookie: string) => ((await (await send("auth/me", undefined, { cookie })).json()) as { resetNotices: PasswordResetRow[] }).resetNotices;

  it("shows a notice until it is confirmed, and keeps the reset on the list", async () => {
    const quiet = await signedIn("member@a.test");
    expect([await resets(quiet), await notices(quiet)]).toEqual([[], []]);
    await resetBy("owner@a.test", "member@a.test");

    const cookie = await signedIn("member@a.test");
    const [shown] = await notices(cookie);
    expect(shown).toMatchObject({ by: "link", madeBy: "owner@a.test", confirmed: false });
    expect(await resets(cookie)).toEqual([shown]);
    expect((await send("auth/resets/confirm", { upTo: shown!.id }, { cookie })).status).toBe(200);
    expect(await notices(cookie)).toEqual([]);
    expect(await resets(cookie)).toEqual([{ ...shown, confirmed: true }]);

    // A later one, by the command line, is not confirmed by confirming the first.
    expect(admin("reset-password", "--email", "member@a.test").status).toBe(0);
    const again = await signedIn("member@a.test");
    await send("auth/resets/confirm", { upTo: shown!.id }, { cookie: again });
    expect(await notices(again)).toMatchObject([{ by: "command_line", madeBy: null }]);
    expect((await resets(again)).map(({ by }) => by)).toEqual(["command_line", "link"]);
    expect((await send("auth/resets/confirm", { upTo: "999999999999" }, { cookie: again })).status).toBe(200);
    await resetBy("second@a.test", "member@a.test");
    expect(await notices(await signedIn("member@a.test"))).toMatchObject([{ by: "link", madeBy: "second@a.test" }]);
  }, 60_000);

  it("lists the resets of the last 400 days", async () => {
    await test.owner.query(
      `INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, at) SELECT 'password_reset_admin', email, id, now() - make_interval(days => days)
         FROM ozeno_auth.users, unnest(ARRAY[401, 399]) AS days WHERE email = 'only@a2.test'`,
    );
    expect(await resets(await signedIn("only@a2.test"))).toHaveLength(1);
  });

  it("lists neither a person's own change nor a link they made for themselves, nor anyone else's reset", async () => {
    await resetBy("second@a.test", "second@a.test");
    const cookie = await signedIn("second@a.test");
    expect((await send("auth/password", { currentPassword: PASSWORD, newPassword: PASSWORD }, { cookie })).status).toBe(200);
    expect(await resets(cookie)).toEqual([]);
  }, 60_000);
});
