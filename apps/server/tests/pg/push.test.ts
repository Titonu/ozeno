import { randomBytes } from "node:crypto";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS, ROLE_PERMISSIONS, type Role } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { proposalEngine } from "../../src/actions.js";
import { AGENT_PERMISSIONS, agentByToken, type KnownAgent } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { tokenHash } from "../../src/password.js";
import { createNotifier, rolesFor, type Notifier } from "../../src/push/notifier.js";
import { newDevice, type TestDevice } from "../push-device.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/phone.spec.md §6, §7 and §10. The push services are a function of the test, and so is the clock. */

const PASSWORD = "correct horse battery";
const HQ = { tenant: "tenant-a", company: "company-a" };
const BRANCH = { tenant: "tenant-a", company: "company-b" };
const OTHER = { tenant: "tenant-z", company: "company-z" };
const NAMES = { [HQ.company]: "Ozeno HQ", [BRANCH.company]: "Ozeno Branch", [OTHER.company]: "Other Co" };
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];
type Scope = typeof HQ;

let test: TestDatabase;
let app: AppHandle;
let notifier: Notifier;
let clock = Date.UTC(2027, 0, 2, 8);
const cookies: Record<string, string> = {};
const users: Record<string, string> = {};
const logLines: string[] = [];
const agents: Record<string, { readonly id: string; readonly token: string; readonly name: string }> = {};
let sent: { readonly url: string; readonly init: RequestInit }[] = [];
/** What the push service does with a request. */
let service: (url: string, init: RequestInit) => Promise<Response>;

const post = (who: string, path: string, body: unknown, scope: Scope = HQ) => call(app, `/api/v1/push/${path}`, { method: "POST", body, cookie: cookies[who], ...scope });
const turnOn = async (who: string, device: TestDevice, scope: Scope = HQ) => {
  const res = await post(who, "devices", device.body, scope);
  expect([res.status, await res.json()]).toEqual([201, { ok: true }]);
};
interface Status {
  readonly thisDevice: string | null;
  readonly others: readonly { readonly id: string; readonly name: string }[];
}
const status = async (who: string, endpoint?: string, scope: Scope = HQ, userAgent?: string): Promise<Status> => {
  const res = await call(app, "/api/v1/push/status", { method: "POST", body: endpoint === undefined ? {} : { endpoint }, cookie: cookies[who], ...scope, userAgent });
  expect(res.status).toBe(200);
  return (await res.json()) as Status;
};
/** "person|company|endpoint" of every row. */
const rows = async (): Promise<readonly string[]> =>
  (await test.owner.query<{ row: string }>("SELECT concat_ws('|', u.email, s.company_id, s.endpoint) AS row FROM ozeno_auth.push_subscriptions s JOIN ozeno_auth.users u ON u.id = s.user_id ORDER BY 1")).rows.map(({ row }) => row);
const row = (who: string, device: TestDevice, scope: Scope = HQ) => `${who}@x.test|${scope.company}|${device.endpoint}`;
const expectRows = async (...wanted: readonly string[]) => expect(await rows()).toEqual([...wanted].sort());
const wipe = () => test.owner.query("DELETE FROM ozeno_auth.push_subscriptions");
const age = (device: TestDevice, days: number) => test.owner.query("UPDATE ozeno_auth.push_subscriptions SET confirmed_at = now() - make_interval(days => $2) WHERE endpoint = $1", [device.endpoint, days]);
const events = async (since: string) =>
  (
    await test.owner.query<{ action: string; email: string; actor: string | null; company_id: string; session: boolean; device: boolean }>(
      "SELECT e.action, e.email, u.email AS actor, e.company_id, e.session_ref IS NOT NULL AS session, e.user_agent IS NOT NULL OR e.address IS NOT NULL AS device FROM ozeno_auth.auth_events e LEFT JOIN ozeno_auth.users u ON u.id = e.actor_user_id WHERE e.seq > $1 AND e.action LIKE 'push%' ORDER BY e.seq",
      [since],
    )
  ).rows;
const lastEvent = async () => (await test.owner.query<{ seq: string }>("SELECT COALESCE(max(seq), 0)::text AS seq FROM ozeno_auth.auth_events")).rows[0]!.seq;

const contact = () => ({ action: "crm.contact.create", input: { kind: "organization", name: `Contact ${randomBytes(4).toString("hex")}` } });
const propose = (company = HQ.company, body: unknown = contact()) =>
  app.request("/api/v1/proposals", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${agents[company]!.token}` }, body: JSON.stringify(body) });
const known = async (company = HQ.company): Promise<KnownAgent> => (await agentByToken(test.app, agents[company]!.token))!;
const sentTo = () => sent.map(({ url }) => url).sort();
const nextMinute = () => (clock += 60_000);

async function addPerson(name: string, grants: readonly (readonly [Scope, Role])[]): Promise<void> {
  const id = await createUser(test, `${name}@x.test`, PASSWORD);
  for (const [scope, role] of grants) {
    await grant(test, id, scope.tenant, scope.company, role);
  }
  users[name] = id;
  cookies[name] = await signIn(app, `${name}@x.test`, PASSWORD);
}

beforeAll(async () => {
  test = await createTestDatabase();
  service = () => Promise.resolve(new Response(null, { status: 201 }));
  notifier = createNotifier({
    pool: test.app,
    contact: "mailto:admin@example.com",
    log: (line) => logLines.push(line),
    now: () => clock,
    fetch: (url, init) => {
      const address = url instanceof Request ? url.url : String(url);
      sent.push({ url: address, init: init ?? {} });
      return service(address, init ?? {});
    },
  });
  app = createOzenoApp({ pool: test.app, notifier, log: (line) => logLines.push(line) }).app;
  for (const scope of [HQ, BRANCH, OTHER]) {
    await provisionCompany(test, scope.tenant, scope.company, NAMES[scope.company]!);
  }
  for (const role of ROLES) {
    await addPerson(role, [[HQ, role]]);
  }
  await addPerson("both", [[HQ, "owner"], [BRANCH, "owner"]]);
  await addPerson("outsider", [[OTHER, "owner"]]);
  for (const [who, scope] of [["owner", HQ], ["both", BRANCH], ["outsider", OTHER]] as const) {
    const name = `Helper of ${scope.company}`;
    const res = await call(app, "/api/v1/agents", { method: "POST", cookie: cookies[who], ...scope, body: { name, permissions: AGENT_PERMISSIONS } });
    agents[scope.company] = { ...((await res.json()) as { id: string; token: string }), name };
  }
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

beforeEach(async () => {
  await notifier.settled();
  await wipe();
  sent = [];
  logLines.length = 0;
  nextMinute();
  service = () => Promise.resolve(new Response(null, { status: 201 }));
});

describe("I-PHONE-01: what a notification says", () => {
  it("names the company, the agent and the action, and carries three ids", async () => {
    const device = newDevice();
    await turnOn("owner", device);
    const proposal = (await (await propose()).json()) as { id: string };
    await notifier.settled();
    expect(sentTo()).toEqual([device.endpoint]);
    const { init } = sent[0]!;
    expect(JSON.parse(device.read(init.body as Uint8Array))).toEqual({
      title: "Ozeno HQ",
      body: `${agents[HQ.company]!.name} proposes: Add a contact`,
      tenantId: HQ.tenant,
      companyId: HQ.company,
      proposalId: proposal.id,
    });
    expect(init).toMatchObject({ method: "POST", redirect: "manual", headers: { TTL: "86400", "Content-Encoding": "aes128gcm" } });
  });

  it("holds nothing of the subject, the reason or the input", async () => {
    const device = newDevice();
    await turnOn("owner", device);
    const word = fc.string({ unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789"), minLength: 12, maxLength: 24 });
    await fc.assert(
      fc.asyncProperty(word, word, async (name, reason) => {
        nextMinute();
        sent = [];
        const res = await propose(HQ.company, { action: "crm.contact.create", input: { kind: "person", name }, reason });
        const { id } = (await res.json()) as { id: string };
        expect(res.status).toBe(201);
        await notifier.settled();
        const text = device.read(sent[0]!.init.body as Uint8Array);
        expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(["body", "companyId", "proposalId", "tenantId", "title"]);
        expect([text.includes(name), text.includes(reason), text.includes(id)]).toEqual([false, false, true]);
      }),
      { numRuns: 15 },
    );
    expect(logLines.every((line) => !line.includes("proposes") && !line.includes(device.endpoint))).toBe(true);
  });

  it("holds nothing of an amount, or of the other party", async () => {
    const device = newDevice();
    await turnOn("owner", device);
    const setUp = await call(app, "/api/v1/actions/company.setup", { method: "POST", cookie: cookies["owner"], ...HQ, body: { firstMonth: "2027-01", warehouseCode: "MAIN", warehouseName: "Main warehouse" } });
    expect(setUp.status).toBe(200);
    const word = fc.string({ unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"), minLength: 12, maxLength: 24 });
    await fc.assert(
      fc.asyncProperty(word, word, fc.integer({ min: 10_000_000, max: 99_999_999 }), async (customer, title, amount) => {
        const party = await call(app, "/api/v1/actions/crm.contact.create", { method: "POST", cookie: cookies["owner"], ...HQ, body: { kind: "organization", name: customer } });
        expect(party.status).toBe(200);
        const { rows: found } = await test.owner.query<{ id: string }>("SELECT id FROM ozeno.parties WHERE name = $1", [customer]);
        nextMinute();
        sent = [];
        const res = await propose(HQ.company, { action: "crm.opportunity.create", input: { title, partyId: found[0]!.id, expectedRevenueMinor: String(amount) }, reason: `Worth ${amount}` });
        const proposal = (await res.json()) as { id: string };
        expect([res.status, res.status === 201 ? "" : JSON.stringify(proposal)].join(" ")).toBe("201 ");
        await notifier.settled();
        const text = device.read(sent[0]!.init.body as Uint8Array).replace(proposal.id, "");
        expect([customer, title, String(amount), found[0]!.id].filter((each) => text.includes(each))).toEqual([]);
        // An agent may have 50 waiting, and the tests below need some of them.
        expect((await call(app, `/api/v1/proposals/${proposal.id}/reject`, { method: "POST", cookie: cookies["owner"], ...HQ, body: { reason: "Seen" } })).status).toBe(200);
      }),
      { numRuns: 8 },
    );
  });
});

describe("I-PHONE-02: who is told", () => {
  it("tells exactly the roles that may run the action, for every action", async () => {
    const devices = Object.fromEntries(ROLES.map((role) => [role, newDevice()])) as Record<Role, TestDevice>;
    for (const role of ROLES) {
      await turnOn(role, devices[role]);
    }
    const agent = await known();
    const every = proposalEngine.actionsFor({ ...agent.context, permissions: new Set(PERMISSIONS) });
    expect(every.length).toBeGreaterThan(20);
    for (const action of every) {
      nextMinute();
      sent = [];
      notifier.proposed({ agent, proposalId: "p", actionTitle: action.title, permissions: action.permissions });
      await notifier.settled();
      const wanted = ROLES.filter((role) => action.permissions.every((permission) => ROLE_PERMISSIONS[role].has(permission)));
      expect([action.name, sentTo()]).toEqual([action.name, wanted.map((role) => devices[role].endpoint).sort()]);
      expect([...rolesFor(action.permissions)].sort()).toEqual([...wanted].sort());
      expect(wanted).not.toContain("viewer");
    }
  });

  it("tells from both places that submit, and never another company", async () => {
    const [here, there, elsewhere] = [newDevice(), newDevice(), newDevice()];
    await turnOn("owner", here);
    await turnOn("both", there, BRANCH);
    await turnOn("outsider", elsewhere, OTHER);
    expect((await propose()).status).toBe(201);
    await notifier.settled();
    expect(sentTo()).toEqual([here.endpoint]);

    nextMinute();
    sent = [];
    const client = await mcpClient(app, agents[BRANCH.company]!.token);
    const answer = await callTool(client, "crm.contact.create", { input: contact().input });
    await client.close();
    expect(answer).toMatchObject({ value: { status: "pending" } });
    await notifier.settled();
    expect(sentTo()).toEqual([there.endpoint]);
    expect((JSON.parse(there.read(sent[0]!.init.body as Uint8Array)) as { title: string }).title).toBe("Ozeno Branch");
  });

  it("reads the role when it sends, and forgets a member who left", async () => {
    await addPerson("mover", [[HQ, "sales"]]);
    const device = newDevice();
    await turnOn("mover", device);
    const setRole = async (role: Role | null) => expect((await call(app, `/api/v1/members/${users["mover"]}/role`, { method: "POST", cookie: cookies["owner"], ...HQ, body: { role } })).status).toBe(200);
    const told = async () => {
      nextMinute();
      sent = [];
      await propose();
      await notifier.settled();
      return sentTo();
    };
    expect(await told()).toEqual([device.endpoint]);
    await setRole("viewer");
    expect(await told()).toEqual([]);
    await expectRows(row("mover", device));
    await setRole("sales");
    expect(await told()).toEqual([device.endpoint]);
    await setRole(null);
    expect(await told()).toEqual([]);
    await expectRows();
  });
});

describe("I-PHONE-03: what the application login can reach", () => {
  it("reads neither table, and has no internal function", async () => {
    for (const statement of [
      "SELECT * FROM ozeno_auth.push_subscriptions",
      "SELECT * FROM ozeno_auth.push_keys",
      "DELETE FROM ozeno_auth.push_subscriptions",
      "SELECT ozeno_auth.push_take_over('x', 'x')",
      "SELECT ozeno_auth.push_person('x')",
      "SELECT ozeno_auth.push_member('x', 'x', 'x')",
      "SELECT ozeno_auth.log_push_event('x', 'x', 'x', 'x', 'x')",
    ]) {
      await expect(test.app.query(statement)).rejects.toThrow(/permission denied/);
    }
  });

  it("returns no user id, email or, to a person, an endpoint", async () => {
    const { rows: found } = await test.owner.query<{ name: string; result: string }>(
      "SELECT p.proname AS name, pg_get_function_result(p.oid) AS result FROM pg_proc p WHERE p.pronamespace = 'ozeno_auth'::regnamespace AND p.proname LIKE 'push%' AND has_function_privilege('ozeno_app', p.oid, 'EXECUTE') ORDER BY 1",
    );
    expect(Object.fromEntries(found.map(({ name, result }) => [name, result]))).toEqual({
      push_confirm: "TABLE(id text, tenant_id text, company_id text)",
      push_devices: "TABLE(id text, name text, added_at timestamp with time zone)",
      push_key: "TABLE(public_key bytea, private_key bytea)",
      push_result: "void",
      push_sign_out: "void",
      push_subscribe: "text",
      push_targets: "TABLE(id text, endpoint text, p256dh bytea, auth_secret bytea)",
      push_unsubscribe: "boolean",
    });
  });

  it("gives targets only for a live agent token, of its own company", async () => {
    const [here, there] = [newDevice(), newDevice()];
    await turnOn("owner", here);
    await turnOn("both", there, BRANCH);
    const targets = async (hash: Buffer) => (await test.app.query<{ endpoint: string }>("SELECT endpoint FROM ozeno_auth.push_targets($1, $2)", [hash, ROLES])).rows.map(({ endpoint }) => endpoint);
    const made = await call(app, "/api/v1/agents", { method: "POST", cookie: cookies["owner"], ...HQ, body: { name: "Short-lived", permissions: ["crm:read"] } });
    const { id, token } = (await made.json()) as { id: string; token: string };
    const { tokenHash: hash } = (await agentByToken(test.app, token))!;
    expect(await targets(hash)).toEqual([here.endpoint]);
    expect(await targets(randomBytes(32))).toEqual([]);
    expect(await targets(tokenHash(cookies["owner"]!.replace("ozeno_session=", ""))!)).toEqual([]);

    await test.owner.query("UPDATE ozeno_auth.agents SET created_at = now() - interval '400 days', expires_at = now() - interval '1 day' WHERE id = $1", [id]);
    expect(await targets(hash)).toEqual([]);
    await test.owner.query("UPDATE ozeno_auth.agents SET created_at = now(), expires_at = now() + interval '1 day' WHERE id = $1", [id]);
    expect(await targets(hash)).toEqual([here.endpoint]);
    await call(app, `/api/v1/agents/${id}/revoke`, { method: "POST", cookie: cookies["owner"], ...HQ, body: {} });
    expect(await targets(hash)).toEqual([]);
  });
});

describe("I-PHONE-04: a person's devices are their own", () => {
  it("lists and removes only the caller's, and needs membership", async () => {
    const [mine, theirs] = [newDevice(), newDevice()];
    await turnOn("owner", mine);
    await turnOn("sales", theirs);
    const own = await status("owner", mine.endpoint);
    expect(own).toEqual({ enabled: true, publicKey: expect.stringMatching(/^[\w-]{87}$/) as unknown, thisDevice: expect.any(String) as unknown, others: [] });
    const { others } = await status("sales");
    expect(others).toEqual([{ id: expect.any(String) as unknown, name: "iPhone, Safari", addedAt: expect.any(String) as unknown }]);
    for (const who of ["owner", "both", "outsider"]) {
      const res = await post(who, `devices/${others[0]!.id}/remove`, {});
      expect([res.status, await res.json()]).toEqual([404, { error: "Device not found" }]);
    }
    await expectRows(row("owner", mine), row("sales", theirs));
    for (const path of ["status", "devices"]) {
      expect((await post("outsider", path, path === "status" ? {} : mine.body, HQ)).status).toBe(403);
    }
    const session = tokenHash(cookies["outsider"]!.replace("ozeno_session=", ""));
    await expect(test.app.query("SELECT * FROM ozeno_auth.push_devices($1, $2, $3)", [session, HQ.tenant, HQ.company])).rejects.toThrow(/Not a member/);
    await expect(test.app.query("SELECT ozeno_auth.push_subscribe($1, $2, $3, $4, $5, $6, 'x')", [session, HQ.tenant, HQ.company, mine.endpoint, Buffer.alloc(65, 4), Buffer.alloc(16)])).rejects.toThrow(/Not a member/);
    await expect(test.app.query("SELECT * FROM ozeno_auth.push_confirm($1, $2)", [randomBytes(32), mine.endpoint])).rejects.toThrow(/Sign in required/);
    await expectRows(row("owner", mine), row("sales", theirs));
  });

  it("holds 10 devices for a person in a company, also when they arrive together", async () => {
    const devices = Array.from({ length: 14 }, () => newDevice());
    const answers = await Promise.all(devices.map((device) => post("owner", "devices", device.body)));
    expect(answers.map((res) => res.status).sort()).toEqual([...Array<number>(10).fill(201), ...Array<number>(4).fill(409)]);
    expect(await rows()).toHaveLength(10);
    // Renewing one is not adding one.
    const kept = devices.find((device, index) => answers[index]!.status === 201)!;
    await turnOn("owner", kept);
    expect(await rows()).toHaveLength(10);
  });

  it("gives an agent 403 on all four, and refuses other origins", async () => {
    for (const path of ["status", "devices", "devices/x/remove", "sign-out"]) {
      const res = await app.request(`/api/v1/push/${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${agents[HQ.company]!.token}` }, body: "{}" });
      expect([path, res.status]).toEqual([path, 403]);
      expect((await call(app, `/api/v1/push/${path}`, { method: "POST", body: {}, cookie: cookies["owner"], ...HQ, origin: "https://evil.example" })).status).toBe(403);
      expect((await call(app, `/api/v1/push/${path}`, { method: "POST", body: {}, ...HQ })).status).toBe(401);
    }
  });
});

describe("I-PHONE-05: no address but a push service's is stored or called", () => {
  it("names the wrong field", async () => {
    const { body } = newDevice();
    for (const [field, value] of [
      ["endpoint", "https://127.0.0.1/x"],
      ["endpoint", "https://x.push.apple.com.evil.example/x"],
      ["p256dh", "AAAA"],
      ["p256dh", Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url")],
      ["auth", "AAAA"],
      ["name", " "],
      ["name", "x".repeat(81)],
    ] as const) {
      const res = await post("owner", "devices", { ...body, [field]: value });
      const { details } = (await res.json()) as { details: readonly { path: readonly string[] }[] };
      expect([res.status, details.map(({ path }) => path.join("."))]).toEqual([400, [field]]);
    }
    expect((await post("owner", "status", { endpoint: "https://evil.example/x" })).status).toBe(400);
    await expectRows();
  });

  it("never calls an address that is stored all the same, and follows no redirect", async () => {
    const [stored, moved] = [newDevice(), newDevice()];
    await turnOn("owner", stored);
    await turnOn("sales", moved);
    await test.owner.query("UPDATE ozeno_auth.push_subscriptions SET endpoint = 'https://10.0.0.5/admin' WHERE endpoint = $1", [stored.endpoint]);
    service = () => Promise.resolve(new Response(null, { status: 307, headers: { location: "https://10.0.0.5/admin" } }));
    await propose();
    await notifier.settled();
    expect(sentTo()).toEqual([moved.endpoint]);
    expect(sent[0]!.init.redirect).toBe("manual");
    expect((await test.owner.query("SELECT failures FROM ozeno_auth.push_subscriptions")).rows).toEqual([{ failures: 1 }, { failures: 1 }]);
  });
});

describe("I-PHONE-07: what goes wrong while telling stays there", () => {
  const snapshot = async () =>
    (await test.owner.query<{ n: string }>("SELECT concat_ws('|', (SELECT count(*) FROM ozeno.audit_events), (SELECT count(*) FROM ozeno_auth.auth_events), (SELECT count(*) FROM ozeno_auth.sessions), (SELECT count(*) FROM ozeno.parties)) AS n")).rows[0]!.n;

  it.each([
    ["throws", () => Promise.reject(new TypeError("fetch failed"))],
    ["throws at once", () => { throw new Error("no"); }],
    ["refuses", () => Promise.resolve(new Response("x".repeat(100_000), { status: 403 }))],
    ["answers nonsense", () => Promise.resolve(new Response(null, { status: 599 }))],
  ] as const)("when the service %s", async (_, behaviour) => {
    const device = newDevice();
    await turnOn("owner", device);
    service = behaviour;
    const res = await propose();
    expect([res.status, ((await res.json()) as { status: string }).status]).toEqual([201, "pending"]);
    const before = await snapshot();
    await notifier.settled();
    expect(sent).toHaveLength(1);
    expect(await snapshot()).toBe(before);
    expect((await test.owner.query("SELECT failures FROM ozeno_auth.push_subscriptions")).rows).toEqual([{ failures: 1 }]);
    const line = JSON.parse(logLines.at(-1)!) as Record<string, unknown>;
    expect(line).toMatchObject({ event: "notification", companyId: HQ.company, outcome: "failed" });
  });

  it("answers the agent while the service hangs, and gives up by a signal", async () => {
    await turnOn("owner", newDevice());
    let release = () => undefined as void;
    service = () => new Promise((_, reject) => { release = () => reject(new DOMException("timed out", "TimeoutError")); });
    expect((await propose()).status).toBe(201);
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]!.init.signal).toBeInstanceOf(AbortSignal);
    nextMinute();
    expect((await propose()).status).toBe(201);
    service = () => Promise.resolve(new Response(null, { status: 201 }));
    release();
    await notifier.settled();
  });

  it("waits ten seconds at most, and reads nothing of a long answer", async () => {
    await turnOn("owner", newDevice());
    const limit = vi.spyOn(AbortSignal, "timeout");
    let [given, ended] = [0, false];
    const endless = new ReadableStream<Uint8Array>(
      { pull: (stream) => { given += 1; stream.enqueue(new Uint8Array(1_024)); }, cancel: () => { ended = true; } },
      { highWaterMark: 0 },
    );
    service = () => Promise.resolve(new Response(endless, { status: 201 }));
    try {
      await propose();
      await notifier.settled();
      expect(limit.mock.calls).toEqual([[10_000]]);
      expect(sent[0]!.init.signal).toBe(limit.mock.results[0]!.value);
      expect([given, ended]).toEqual([0, true]);
    } finally {
      limit.mockRestore();
    }
  });

  it("survives a bad stored key and a database that is gone", async () => {
    const device = newDevice();
    await turnOn("owner", device);
    await test.owner.query("UPDATE ozeno_auth.push_subscriptions SET p256dh = $1", [Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)])]);
    expect((await propose()).status).toBe(201);
    await notifier.settled();
    expect(sent).toEqual([]);
    expect((await test.owner.query("SELECT failures FROM ozeno_auth.push_subscriptions")).rows).toEqual([{ failures: 1 }]);

    const broken = createNotifier({ pool: { query: () => Promise.reject(new Error("gone")) } as unknown as typeof test.app, contact: "mailto:a@b", log: (line) => logLines.push(line) });
    broken.proposed({ agent: await known(), proposalId: "p", actionTitle: "x", permissions: [] });
    await broken.settled();
    const mute = createNotifier({ pool: test.app, contact: "mailto:a@b", log: () => { throw new Error("no log"); }, fetch: () => Promise.resolve(new Response(null, { status: 500 })) });
    mute.proposed({ agent: await known(), proposalId: "p", actionTitle: "x", permissions: [] });
    await mute.settled();
  });

  it("is off without a notifier: no key is made, and a device cannot be added", async () => {
    await test.owner.query("DELETE FROM ozeno_auth.push_keys");
    const off = createOzenoApp({ pool: test.app }).app;
    const ask = (path: string, body: unknown) => call(off, `/api/v1/push/${path}`, { method: "POST", cookie: cookies["owner"], ...HQ, body });
    expect(await (await ask("status", {})).json()).toEqual({ enabled: false });
    expect((await ask("devices", newDevice().body)).status).toBe(409);
    expect((await test.owner.query("SELECT 1 FROM ozeno_auth.push_keys")).rowCount).toBe(0);
    await expectRows();
  });
});

describe("I-PHONE-08: nothing here decides a proposal", () => {
  it("leaves it pending after telling and after every push route", async () => {
    const device = newDevice();
    await turnOn("owner", device);
    const { id } = (await (await propose()).json()) as { id: string };
    await notifier.settled();
    for (const [path, body] of [["status", { endpoint: device.endpoint }], [`devices/${id}/remove`, {}], ["devices", device.body], ["sign-out", { endpoint: device.endpoint }]] as const) {
      await post("owner", path, body);
    }
    const proposal = (await (await call(app, `/api/v1/proposals/${id}`, { cookie: cookies["owner"], ...HQ })).json()) as { status: string; preview: { version: number } };
    expect([proposal.status, proposal.preview.version]).toEqual(["pending", 1]);
  });
});

describe("I-PHONE-09: every way a subscription ends, and nothing else with it", () => {
  /** Two devices of "both" in two companies, and a colleague's. */
  async function setUp() {
    const [phone, desk, colleague] = [newDevice(), newDevice(), newDevice()];
    await turnOn("both", phone, HQ);
    await turnOn("both", phone, BRANCH);
    await turnOn("both", desk, HQ);
    await turnOn("sales", colleague, HQ);
    return { phone, desk, colleague };
  }

  it("one company switched off, or one device removed", async () => {
    const { phone, desk, colleague } = await setUp();
    const { thisDevice, others } = await status("both", phone.endpoint, HQ);
    expect(others).toHaveLength(1);
    expect((await post("both", `devices/${thisDevice}/remove`, {})).status).toBe(200);
    await expectRows(row("both", phone, BRANCH), row("both", desk), row("sales", colleague));
    expect((await post("both", `devices/${others[0]!.id}/remove`, {})).status).toBe(200);
    await expectRows(row("both", phone, BRANCH), row("sales", colleague));
  });

  it("signing out on the device", async () => {
    const { phone, desk, colleague } = await setUp();
    expect((await post("both", "sign-out", { endpoint: phone.endpoint })).status).toBe(200);
    await expectRows(row("both", desk), row("sales", colleague));
  });

  it("another person signing in on the same browser, with an event that does not name an outsider", async () => {
    const { phone, desk, colleague } = await setUp();
    const since = await lastEvent();
    const shown = await status("owner", phone.endpoint, HQ, "Mozilla/5.0 (iPad)");
    expect(shown.thisDevice).toBeNull();
    await expectRows(row("both", desk), row("sales", colleague));
    expect(await events(since)).toEqual(
      expect.arrayContaining([
        { action: "push_taken_over", email: "both@x.test", actor: "owner@x.test", company_id: HQ.company, session: true, device: true },
        { action: "push_taken_over", email: "both@x.test", actor: null, company_id: BRANCH.company, session: false, device: false },
      ]),
    );
    await turnOn("outsider", colleague, OTHER);
    await expectRows(row("both", desk), row("outsider", colleague, OTHER));
  });

  it("a password change keeps the browser it was made on", async () => {
    const { phone, desk, colleague } = await setUp();
    const change = async (currentPassword: string, newPassword: string, endpoint?: string) =>
      (await call(app, "/api/v1/auth/password", { method: "POST", cookie: cookies["both"], body: { currentPassword, newPassword, ...(endpoint === undefined ? {} : { endpoint }) } })).status;
    expect(await change("not the password", "another correct horse", phone.endpoint)).toBe(403);
    await expectRows(row("both", phone), row("both", phone, BRANCH), row("both", desk), row("sales", colleague));
    expect(await change(PASSWORD, "another correct horse", phone.endpoint)).toBe(200);
    await expectRows(row("both", phone), row("both", phone, BRANCH), row("sales", colleague));
    expect(await change("another correct horse", PASSWORD)).toBe(200);
    await expectRows(row("sales", colleague));
  });

  it("a reset link", async () => {
    await addPerson("forgetful", [[HQ, "sales"]]);
    const [lost, colleague] = [newDevice(), newDevice()];
    await turnOn("forgetful", lost);
    await turnOn("sales", colleague);
    const made = await call(app, `/api/v1/members/${users["forgetful"]}/reset-link`, { method: "POST", cookie: cookies["owner"], ...HQ, body: {} });
    const token = new URL(((await made.json()) as { link: string }).link).hash.replace("#reset=", "");
    expect((await call(app, "/api/v1/auth/reset", { method: "POST", body: { token, password: "another correct horse" } })).status).toBe(200);
    await expectRows(row("sales", colleague));
  });

  it("leaving one company", async () => {
    await addPerson("leaver", [[HQ, "sales"], [BRANCH, "sales"]]);
    const [phone, colleague] = [newDevice(), newDevice()];
    await turnOn("leaver", phone, HQ);
    await turnOn("leaver", phone, BRANCH);
    await turnOn("sales", colleague);
    expect((await call(app, `/api/v1/members/${users["leaver"]}/role`, { method: "POST", cookie: cookies["owner"], ...HQ, body: { role: null } })).status).toBe(200);
    await expectRows(row("leaver", phone, BRANCH), row("sales", colleague));
  });

  it("the push service no longer knows it, or five failures in a row", async () => {
    for (const code of [404, 410]) {
      await wipe();
      const { phone, desk, colleague } = await setUp();
      service = (url) => Promise.resolve(new Response(null, { status: url === phone.endpoint ? code : 201 }));
      nextMinute();
      await propose();
      await notifier.settled();
      await expectRows(row("both", phone, BRANCH), row("both", desk), row("sales", colleague));
    }
    await wipe();
    const device = newDevice();
    await turnOn("owner", device);
    const told = async (code: number) => {
      service = () => Promise.resolve(new Response(null, { status: code }));
      nextMinute();
      await propose();
      await notifier.settled();
    };
    for (const code of [500, 500, 500, 500, 201, 500, 500, 500, 500]) {
      await told(code);
    }
    await expectRows(row("owner", device));
    await told(500);
    await expectRows();
  });

  it("a change of password waits for a device that is being added by another session", async () => {
    await addPerson("racer", [[HQ, "sales"]]);
    const second = await signIn(app, "racer@x.test", PASSWORD);
    const device = newDevice();
    const adding = await test.app.connect();
    try {
      await adding.query("BEGIN");
      await adding.query("SELECT ozeno_auth.push_subscribe($1, $2, $3, $4, $5, $6, 'x')", [tokenHash(second.replace("ozeno_session=", "")), HQ.tenant, HQ.company, device.endpoint, Buffer.from(device.body.p256dh, "base64url"), Buffer.from(device.body.auth, "base64url")]);
      let done = false;
      const changing = call(app, "/api/v1/auth/password", { method: "POST", cookie: cookies["racer"], body: { currentPassword: PASSWORD, newPassword: "another correct horse" } }).finally(() => { done = true; });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(done).toBe(false);
      await adding.query("COMMIT");
      expect((await changing).status).toBe(200);
    } finally {
      adding.release();
    }
    await expectRows();
  });
});

describe("I-PHONE-10: how often, and for how long", () => {
  it("tells nobody again about a repeated submit", async () => {
    await turnOn("owner", newDevice());
    const body = { ...contact(), idempotencyKey: "once" };
    expect((await propose(HQ.company, body)).status).toBe(201);
    await notifier.settled();
    nextMinute();
    expect((await propose(HQ.company, body)).status).toBe(200);
    await notifier.settled();
    expect(sent).toHaveLength(1);
  });

  it("sends a device at most one a minute for a company, and another company's all the same", async () => {
    const [phone, desk] = [newDevice(), newDevice()];
    await turnOn("both", phone, HQ);
    await turnOn("both", phone, BRANCH);
    await propose();
    await notifier.settled();
    clock += 59_999;
    await turnOn("both", desk, HQ);
    await propose();
    await propose(BRANCH.company);
    await notifier.settled();
    expect(sentTo()).toEqual([phone.endpoint, phone.endpoint, desk.endpoint].sort());
    clock += 1;
    await propose();
    await notifier.settled();
    // The desk had its own 1 ms ago.
    expect(sentTo()).toEqual([phone.endpoint, phone.endpoint, phone.endpoint, desk.endpoint].sort());
  });

  it("does not send to a row nobody confirmed for 30 days, and removes it", async () => {
    const [stale, fresh] = [newDevice(), newDevice()];
    await turnOn("owner", stale);
    await turnOn("owner", fresh);
    await age(stale, 30);
    await age(fresh, 29);
    await propose();
    await notifier.settled();
    expect(sentTo()).toEqual([fresh.endpoint]);
    expect((await status("owner", fresh.endpoint)).others).toEqual([]);
    await expectRows(row("owner", fresh));
    expect((await test.owner.query("SELECT confirmed_at > now() - interval '1 minute' AS now FROM ozeno_auth.push_subscriptions")).rows).toEqual([{ now: true }]);
    await age(fresh, 31);
    expect((await status("owner", fresh.endpoint)).thisDevice).toBeNull();
    await expectRows();
  });
});

describe("the install's key", () => {
  it("is made once, also when many ask together, and again after it was removed", async () => {
    await test.owner.query("DELETE FROM ozeno_auth.push_keys");
    const keyOf = async () => ((await (await post("owner", "status", {})).json()) as { publicKey: string }).publicKey;
    const keys = new Set(await Promise.all(Array.from({ length: 8 }, keyOf)));
    expect(keys.size).toBe(1);
    await test.owner.query("DELETE FROM ozeno_auth.push_keys");
    expect(keys.has(await keyOf())).toBe(false);
  });
});

describe("events", () => {
  it("records on, off and sign-out with the session, and no renewal", async () => {
    const since = await lastEvent();
    const device = newDevice();
    await turnOn("owner", device);
    await turnOn("owner", device);
    const { thisDevice } = await status("owner", device.endpoint);
    await post("owner", `devices/${thisDevice}/remove`, {});
    await turnOn("owner", device);
    await post("owner", "sign-out", { endpoint: device.endpoint });
    const event = (action: string) => ({ action, email: "owner@x.test", actor: "owner@x.test", company_id: HQ.company, session: true, device: true });
    expect(await events(since)).toEqual(["push_on", "push_off", "push_on", "push_off"].map(event));
  });
});
