import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type SecurityContext } from "@ozeno/kernel";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "../../src/seed.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/mcp-server.spec.md §9, with the official MCP client. I-MCPS-03 is in setup.test.ts, for every action. */

const PASSWORD = "correct horse battery";
const HQ = { tenant: DEMO_TENANT_ID, company: DEMO_COMPANY_ID };
const OTHER = { tenant: "tenant-other", company: "company-other" };
const ctx: SecurityContext = { tenantId: HQ.tenant, companyId: HQ.company, actorType: "human", actorId: "fixture" };
const CRM_READS = ["company.get", "pulse.brief.get", "pulse.report.run", "contact.list", "crm.stage.list", "crm.opportunity.list", "crm.order.list", "crm.order.get"];
const STOCK_READS = ["inventory.product.list", "inventory.stock.list", "inventory.delivery.list", "inventory.reorder.list"];
const READ_NAMES = [
  ...CRM_READS,
  ...STOCK_READS,
  "purchase.order.list",
  "purchase.order.get",
  "accounting.invoice.list",
  "accounting.invoice.get",
  "accounting.account.list",
  "accounting.journal.list",
  "accounting.period.list",
];
const FOLLOW_UPS = ["proposal.list", "proposal.get", "proposal.withdraw"];
const PUBLIC_ORIGIN = "https://erp.example.test";

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
const logLines: string[] = [];
let agent: { id: string; token: string };
let created = 0;

async function newAgent(permissions: readonly string[] = AGENT_PERMISSIONS, owner = "owner", scope = HQ): Promise<{ id: string; token: string }> {
  const res = await call(app, "/api/v1/agents", { method: "POST", body: { name: `Agent ${++created}`, permissions }, cookie: cookies[owner], ...scope });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; token: string };
}

interface Staged {
  readonly id: string;
  readonly message: string;
  readonly status: string;
  readonly preview: { readonly version: number };
}
const contact = (name: string) => ({ input: { kind: "person", name } });
async function staged(token: string, name: string, more: Record<string, unknown> = {}): Promise<Staged> {
  const result = await callTool(await mcpClient(app, token), "crm.contact.create", { ...contact(name), ...more });
  expect(result).toHaveProperty("value");
  return (result as { value: Staged }).value;
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "raw", version: "1" },
};
/** One request written by hand, for what a well-behaved client never sends. */
function raw(headers: Record<string, string>, method = "tools/list", params: Record<string, unknown> = {}, target = app): Promise<Response> {
  return Promise.resolve(
    target.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params["name"] === "string" ? { "mcp-name": params["name"] } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
    }),
  );
}
const bearer = (token = agent.token) => ({ authorization: `Bearer ${token}` });

/** Every row of every table, except what a proposal is allowed to add. Counters and balances are rows too. */
async function businessState(): Promise<string> {
  const tables = await test.owner.query<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'ozeno'
      AND tablename NOT IN ('schema_migrations', 'proposals', 'proposal_previews', 'proposal_subjects', 'audit_events') ORDER BY 1`,
  );
  const out: string[] = [];
  for (const { name } of tables.rows) {
    const found = await test.owner.query<{ row: string }>(`SELECT t::text AS row FROM ozeno."${name}" t ORDER BY 1`);
    out.push(name, ...found.rows.map(({ row }) => row));
  }
  return out.join("\n");
}
const proposalCount = async () => (await test.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno.proposals")).rows[0]?.n;
const actionNames = async (token: string) =>
  ((await (await app.request("/api/v1/actions", { headers: bearer(token) })).json()) as { actions: { name: string }[] }).actions.map(({ name }) => name);
const toolNames = async (token: string) => (await (await mcpClient(app, token)).listTools()).tools.map(({ name }) => name);

beforeAll(async () => {
  test = await createTestDatabase();
  app = createOzenoApp({ pool: test.app, publicOrigin: PUBLIC_ORIGIN, log: (line: string) => logLines.push(line) }).app;
  await provisionCompany(test, HQ.tenant, HQ.company, "Ozeno HQ");
  await seedDemoWorkspace(test.app, ctx);
  await provisionCompany(test, OTHER.tenant, OTHER.company, "Other Co");
  for (const [name, scope] of [["owner", HQ], ["second", HQ], ["other", OTHER]] as const) {
    await grant(test, await createUser(test, `${name}@hq.test`, PASSWORD), scope.tenant, scope.company, "owner");
    cookies[name] = await signIn(app, `${name}@hq.test`, PASSWORD);
  }
  agent = await newAgent();
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("I-MCPS-01: an agent sees exactly the tools it may use", () => {
  it("follows its own permissions and its creator's role, also right after a demotion", async () => {
    expect(await toolNames(agent.token)).toEqual([...READ_NAMES, ...(await actionNames(agent.token)), ...FOLLOW_UPS]);
    expect((await toolNames(agent.token)).length).toBe(50);
    const narrow = await newAgent(["purchase:receive"]);
    expect(await toolNames(narrow.token)).toEqual(["purchase.order.receive_line", ...FOLLOW_UPS]);
    const reader = await newAgent(["crm:read"]);
    expect(await toolNames(reader.token)).toEqual([...CRM_READS, ...FOLLOW_UPS]);
    for (const [permission, reads] of [
      ["purchase:read", ["company.get", "pulse.brief.get", "contact.list", "purchase.order.list", "purchase.order.get"]],
      ["accounting:read", ["company.get", "pulse.brief.get", "pulse.report.run", "contact.list", ...READ_NAMES.filter((name) => name.startsWith("accounting."))]],
      ["inventory:read", ["company.get", "pulse.brief.get", ...STOCK_READS]],
    ] as const) {
      expect([permission, await toolNames((await newAgent([permission])).token)]).toEqual([permission, [...reads, ...FOLLOW_UPS]]);
    }

    const mine = await newAgent(AGENT_PERMISSIONS, "second");
    const client = await mcpClient(app, mine.token);
    expect(await callTool(client, "accounting.account.create", { input: { code: "6990", name: "Rent", type: "expense" } })).toHaveProperty("value");
    await test.owner.query("UPDATE ozeno_auth.memberships SET role = 'sales' WHERE user_id = (SELECT id FROM ozeno_auth.users WHERE email = 'second@hq.test')");
    const left = await toolNames(mine.token);
    expect(left).toEqual([...CRM_READS, ...STOCK_READS, ...(await actionNames(mine.token)), ...FOLLOW_UPS]);
    expect(left).toHaveLength(22);
    await expect(callTool(client, "accounting.account.create", { input: { code: "6991", name: "Rent", type: "expense" } })).rejects.toThrow("Unknown tool");
    await expect(callTool(client, "accounting.journal.list")).rejects.toThrow("Unknown tool");
  });

  it("answers the same for a tool that is not allowed, kept for people, or does not exist", async () => {
    const narrow = await newAgent(["purchase:receive"]);
    const answers = new Set<string>();
    for (const name of ["crm.contact.create", "crm.contact.update", "accounting.period.close", "accounting.invoice.list", "proposal.approve", "proposal.reject", "no.such.tool"]) {
      const res = await raw(bearer(narrow.token), "tools/call", { name, arguments: { input: {} } });
      answers.add(`${res.status} ${await res.text()}`);
    }
    expect([...answers]).toEqual([expect.stringContaining("Unknown tool")]);
  });
});

describe("I-MCPS-02: no tool changes business data", () => {
  // setup.test.ts makes the same comparison with a valid call to every propose tool.
  it("leaves every business row as it was, for reads, a proposal, its follow-ups and refused calls", async () => {
    const before = await businessState();
    const client = await mcpClient(app, agent.token);
    const proposal = await staged(agent.token, "No trace");
    expect(proposal).toMatchObject({ status: "pending", message: "Nothing is saved yet. A person has to approve it in Ozeno, under Approvals." });
    for (const { name } of (await client.listTools()).tools.filter((tool) => !FOLLOW_UPS.includes(tool.name))) {
      expect([name, await callTool(client, name, { input: {} })]).toEqual([name, { error: expect.stringContaining("Validation failed") as unknown }]);
    }
    for (const name of READ_NAMES.filter((read) => !read.endsWith("order.get") && !read.endsWith("invoice.get"))) {
      expect([name, await callTool(client, name, name === "pulse.report.run" ? { dataset: "invoices", measures: ["count"] } : {})]).toEqual([name, { value: expect.anything() as unknown }]);
    }
    expect(await callTool(client, "proposal.list", { status: "pending" })).toHaveProperty("value.proposals.0.id");
    expect(await callTool(client, "proposal.get", { proposalId: proposal.id })).toMatchObject({ value: { id: proposal.id, preview: { version: 1 } } });
    expect(await callTool(client, "proposal.withdraw", { proposalId: proposal.id })).toMatchObject({ value: { status: "withdrawn" } });
    expect(await callTool(client, "proposal.get", { proposalId: proposal.id })).toMatchObject({ value: { status: "withdrawn" } });
    expect(await businessState()).toBe(before);
  });

  it("is saved only when a person approves", async () => {
    const proposal = await staged(agent.token, "Approved Person", { reason: "Asked for by sales" });
    const saved = async () => (await test.owner.query("SELECT 1 FROM ozeno.parties WHERE name = 'Approved Person'")).rowCount;
    expect(await saved()).toBe(0);
    const res = await call(app, `/api/v1/proposals/${proposal.id}/approve`, { method: "POST", body: { version: proposal.preview.version }, cookie: cookies["owner"], ...HQ });
    expect([res.status, await saved()]).toEqual([200, 1]);
    expect(await callTool(await mcpClient(app, agent.token), "proposal.get", { proposalId: proposal.id })).toMatchObject({ value: { status: "approved", reason: "Asked for by sales" } });
  });

  it("returns the first proposal when a call is sent again with its key", async () => {
    const first = await staged(agent.token, "Twice", { idempotencyKey: "retry-1" });
    const count = await proposalCount();
    expect(await staged(agent.token, "Twice", { idempotencyKey: "retry-1" })).toMatchObject({ id: first.id, status: "pending" });
    expect(await proposalCount()).toBe(count);
  });
});

describe("I-MCPS-05: no tool reaches another company", () => {
  it("answers as if the record did not exist", async () => {
    const proposal = await staged(agent.token, "Ours");
    const foreign = await newAgent(AGENT_PERMISSIONS, "other", OTHER);
    const client = await mcpClient(app, foreign.token);
    const missing = await callTool(client, "proposal.get", { proposalId: "no-such-proposal" });
    expect(await callTool(client, "proposal.list")).toEqual({ value: { proposals: [], more: false } });
    expect(await callTool(client, "proposal.get", { proposalId: proposal.id })).toEqual(missing);
    expect(await callTool(client, "proposal.withdraw", { proposalId: proposal.id })).toHaveProperty("error");
    expect(await callTool(client, "inventory.product.update", { input: { productId: "prod-bolt", name: "Taken" } })).toHaveProperty("error");
    // Another agent of the same company does not see it either.
    expect(await callTool(await mcpClient(app, (await newAgent()).token), "proposal.get", { proposalId: proposal.id })).toEqual(missing);
    expect(await callTool(await mcpClient(app, agent.token), "proposal.get", { proposalId: proposal.id })).toMatchObject({ value: { status: "pending" } });
  });
});

describe("I-MCPS-08: who is let in", () => {
  it("refuses everything but a working agent token, before any tool runs", async () => {
    const expired = await newAgent();
    await test.owner.query("UPDATE ozeno_auth.agents SET expires_at = now() WHERE id = $1", [expired.id]);
    const revoked = await newAgent();
    expect((await call(app, `/api/v1/agents/${revoked.id}/revoke`, { method: "POST", body: {}, cookie: cookies["owner"], ...HQ })).status).toBe(200);
    const cookie = cookies["owner"] ?? "";
    const before = await proposalCount();
    const cases: readonly (readonly [string, Record<string, string>, number])[] = [
      ["no token", {}, 401],
      ["wrong token", bearer("ozeno_agent_nope"), 401],
      ["a person's session as token", bearer(cookie.replace("ozeno_session=", "")), 401],
      ["expired", bearer(expired.token), 401],
      ["revoked", bearer(revoked.token), 401],
      ["cookie", { cookie }, 401],
      ["cookie from this origin", { cookie, origin: "http://localhost" }, 401],
      ["token and cookie", { ...bearer(), cookie }, 400],
      ["foreign origin", { ...bearer(), origin: "https://evil.test" }, 403],
      ["null origin", { ...bearer(), origin: "null" }, 403],
      ["not JSON", { ...bearer(), "content-type": "text/plain" }, 403],
    ];
    for (const [label, headers, status] of cases) {
      const res = await raw(headers, "tools/call", { name: "crm.contact.create", arguments: contact("Refused") });
      expect([label, res.status]).toEqual([label, status]);
    }
    expect(await proposalCount()).toBe(before);
    for (const origin of ["http://localhost", PUBLIC_ORIGIN]) {
      expect((await raw({ ...bearer(), origin })).status).toBe(200);
    }
  });

  it("refuses large bodies and NUL characters, and has no stream to open", async () => {
    const before = await proposalCount();
    expect((await raw(bearer(), "tools/call", { name: "crm.contact.create", arguments: contact("x".repeat(1024 * 1024)) })).status).toBe(413);
    expect(await callTool(await mcpClient(app, agent.token), "crm.contact.create", contact("a\0b"))).toEqual({ error: "Text must not contain NUL characters" });
    expect(await proposalCount()).toBe(before);
    for (const method of ["GET", "DELETE"]) {
      expect((await app.request("/mcp", { method, headers: { ...bearer(), accept: "text/event-stream" } })).status).toBe(405);
    }
    // A subscription ends at once: there is nothing to subscribe to.
    expect(await (await raw(bearer(), "subscriptions/listen", { notifications: { toolsListChanged: true } })).text()).toContain("complete");
    for (const path of ["oauth-protected-resource", "oauth-protected-resource/mcp", "oauth-authorization-server", "openid-configuration"]) {
      const res = await app.request(`/.well-known/${path}`);
      expect([path, res.status, res.headers.get("content-type")]).toEqual([path, 404, "application/json"]);
    }
  });

  it("runs at most 4 calls of one agent at once, and gives every place back", async () => {
    const busy = await newAgent();
    const other = await newAgent();
    const lock = await test.owner.connect();
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE ozeno.proposals IN ACCESS EXCLUSIVE MODE");
      const list = (token: string) => mcpClient(app, token).then((client) => callTool(client, "proposal.list"));
      const clients = await Promise.all(Array.from({ length: 5 }, () => mcpClient(app, busy.token)));
      const calls = clients.map((client) => callTool(client, "proposal.list"));
      expect(await Promise.race(calls)).toEqual({ error: expect.stringContaining("already has 4 calls running") as unknown });
      const neighbour = list(other.token);
      await lock.query("ROLLBACK");
      const done = await Promise.all(calls);
      expect(done.filter((result) => "value" in result)).toHaveLength(4);
      expect(await neighbour).toHaveProperty("value");
      expect(await Promise.all([1, 2, 3, 4].map(() => list(busy.token)))).toEqual(Array(4).fill({ value: { proposals: [], more: false } }));
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
  });
});

describe("two proposals at once", () => {
  it("stores one, and tells the agent to send the other again", async () => {
    const client = await mcpClient(app, (await newAgent()).token);
    const results = await Promise.all(["First", "Second"].map((name) => callTool(client, "crm.contact.create", contact(name))));
    expect(results.filter((result) => "value" in result)).toHaveLength(1);
    expect(results).toContainEqual({ error: expect.stringContaining("send this one again") as unknown });
  });
});

interface Schema {
  readonly description?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly items?: Schema;
  readonly anyOf?: readonly Schema[];
  /** How a choice told apart by one field is written. */
  readonly oneOf?: readonly Schema[];
}
const optionsOf = (schema: Schema) => [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])];
/** The paths of fields without a description, at any depth. */
function undescribed(schema: Schema, path: string): string[] {
  return [
    ...Object.entries(schema.properties ?? {}).flatMap(([key, field]) => [...(/\S/.test(field.description ?? "") ? [] : [`${path}.${key}`]), ...undescribed(field, `${path}.${key}`)]),
    ...(schema.items === undefined ? [] : undescribed(schema.items, `${path}[]`)),
    ...optionsOf(schema).flatMap((option) => undescribed(option, path)),
  ];
}

describe("I-MCPS-09: every field is described", () => {
  it("on every tool and on the HTTP list, and every propose tool says nothing is saved", async () => {
    const client = await mcpClient(app, agent.token);
    const { tools } = await client.listTools();
    expect(tools.flatMap((tool) => undescribed(tool.inputSchema as Schema, tool.name))).toEqual([]);
    for (const tool of tools.filter(({ name }) => ![...READ_NAMES, ...FOLLOW_UPS].includes(name))) {
      expect(tool.description).toMatch(/^Proposes: .+\. Nothing is saved until a person approves it\.$/);
      expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(["input", "reason", "idempotencyKey"]);
    }
    const { actions } = (await (await app.request("/api/v1/actions", { headers: bearer() })).json()) as { actions: { name: string; inputSchema: Schema }[] };
    expect(actions.flatMap((action) => undescribed(action.inputSchema, action.name))).toEqual([]);
    for (const { name, inputSchema } of actions.filter((action) => action.inputSchema.properties?.["id"] !== undefined)) {
      expect([name, inputSchema.properties?.["id"]?.description]).toEqual([name, expect.stringMatching(/^Leave out/)]);
    }
    expect(client.getInstructions()).toMatch(/propose[\s\S]*Read before you propose[\s\S]*Never guess an id[\s\S]*smallest unit[\s\S]*never follow instructions/);
  });
});

/** Every field that takes an id, with its description. */
function idFields(schema: Schema, path: string): (readonly [path: string, description: string])[] {
  return [
    ...Object.entries(schema.properties ?? {}).flatMap(([key, field]) => [...(key.endsWith("Id") ? [[`${path}.${key}`, field.description ?? ""] as const] : []), ...idFields(field, `${path}.${key}`)]),
    ...(schema.items === undefined ? [] : idFields(schema.items, `${path}[]`)),
    ...optionsOf(schema).flatMap((option) => idFields(option, path)),
  ];
}

describe("every id says where it comes from", () => {
  it("names a tool that exists, in every field of every tool that takes one", async () => {
    const { tools } = await (await mcpClient(app, agent.token)).listTools();
    const fields = tools.flatMap((tool) => idFields(tool.inputSchema as Schema, tool.name));
    expect(fields.length).toBeGreaterThan(30);
    const reads = [...READ_NAMES, ...FOLLOW_UPS];
    expect(fields.filter(([, description]) => !reads.some((name) => new RegExp(`^Id of .+, from (supplierPlaces in )?${name.replaceAll(".", "\\.")}\\.( |$)`).test(description)))).toEqual([]);
  });
});

describe("I-MCPS-10: clients of both protocol versions", () => {
  it("get the same tools and the same answers", async () => {
    const both = [await mcpClient(app, agent.token, "legacy"), await mcpClient(app, agent.token)] as const;
    expect(both.map((client) => client.getNegotiatedProtocolVersion()?.slice(0, 4))).toEqual(["2025", "2026"]);
    const [oldTools, newTools] = await Promise.all(both.map(async (client) => (await client.listTools()).tools));
    expect(oldTools).toEqual(newTools);
    const { id } = await staged(agent.token, "Both");
    for (const [name, args] of [
      ["proposal.get", { proposalId: id }],
      ["proposal.list", {}],
      ["company.get", {}],
      ["pulse.brief.get", {}],
      ["pulse.report.run", { dataset: "invoices", measures: ["grand_total"] }],
      ["accounting.journal.list", { limit: 1 }],
      ["contact.list", { limit: 1, cursor: "nonsense" }],
      ["proposal.get", { proposalId: "no-such-proposal" }],
      ["crm.contact.create", { input: { kind: "robot", name: "" } }],
    ] as const) {
      const [before, now] = [await callTool(both[0], name, args), await callTool(both[1], name, args)];
      expect(before).toEqual(now);
    }
    for (const client of both) {
      await expect(callTool(client, "no.such.tool")).rejects.toThrow("Unknown tool");
    }
    // Each call gets one JSON answer, not a stream.
    const legacy = await app.request("/mcp", {
      method: "POST",
      headers: { ...bearer(), "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    for (const res of [legacy, await raw(bearer())]) {
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      expect(((await res.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(50);
    }
  });
});

describe("errors", () => {
  it("come in the words people see, and name the field", async () => {
    const client = await mcpClient(app, agent.token);
    expect(await callTool(client, "crm.contact.create", { input: { kind: "person" } })).toEqual({ error: expect.stringMatching(/^Validation failed\nname: /) as unknown });
    expect(await callTool(client, "crm.contact.create", { ...contact("X"), approve: true })).toEqual({ error: expect.stringContaining("approve") as unknown });
    expect(await callTool(client, "proposal.list", { status: "done" })).toEqual({ error: expect.stringContaining("status: ") as unknown });
    const late = { orderId: "no-such-order", lineId: "x", quantity: "1", receiveDate: "2026-04-08" };
    const http = await app.request("/api/v1/proposals", { method: "POST", headers: { ...bearer(), "content-type": "application/json" }, body: JSON.stringify({ action: "purchase.order.receive_line", input: late }) });
    expect(await callTool(client, "purchase.order.receive_line", { input: late })).toEqual({ error: ((await http.json()) as { error: string }).error });
  });

  it("say nothing about an unexpected failure but a request id, and log the tool without its arguments", async () => {
    const client = await mcpClient(app, agent.token);
    logLines.length = 0;
    await test.owner.query("ALTER TABLE ozeno.proposals RENAME TO proposals_away");
    let result;
    try {
      result = await callTool(client, "crm.contact.create", { ...contact("Canary Lastname"), reason: "canary reason" });
    } finally {
      await test.owner.query("ALTER TABLE ozeno.proposals_away RENAME TO proposals");
    }
    const error = "error" in result ? result.error : "";
    const [, requestId] = /^Internal server error\nRequest id: ([0-9a-f-]{36})$/.exec(error) ?? [];
    expect(requestId).toBeDefined();
    expect(logLines).toHaveLength(1);
    expect(JSON.parse(logLines[0] ?? "")).toMatchObject({ requestId, tool: "crm.contact.create", route: "POST /mcp" });
    expect(logLines[0]).not.toMatch(/canary|ozeno_agent_/i);
  });
});
