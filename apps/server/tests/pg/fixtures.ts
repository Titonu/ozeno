import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { createOzenoApp } from "../../src/app.js";
import { createCompany, withCompanyTransaction } from "@ozeno/kernel/db";
import type { TestDatabase } from "@ozeno/kernel/db/testing";
import { hashNewPassword } from "../../src/password.js";

export type AppHandle = ReturnType<typeof createOzenoApp>["app"];

/** Provisions a company through the owner login (the same operation the admin tool performs). */
export async function provisionCompany(test: TestDatabase, tenantId: string, companyId: string, name: string): Promise<void> {
  const scope = { tenantId, companyId, actorType: "human" as const, actorId: "fixture" };
  await withCompanyTransaction(test.owner, scope, (db) => createCompany(db, scope, { name, functionalCurrency: "USD", scale: 2 }));
}

/** Creates an account with a real scrypt record. Returns the existing id when the email is taken. */
export async function createUser(test: TestDatabase, email: string, password: string): Promise<string> {
  const existing = await test.owner.query<{ id: string }>("SELECT id FROM ozeno_auth.users WHERE email = $1", [email]);
  if (existing.rows[0] !== undefined) {
    return existing.rows[0].id;
  }
  const record = await hashNewPassword(password);
  const inserted = await test.owner.query<{ id: string }>(
    "INSERT INTO ozeno_auth.users (email, password_salt, password_params, password_digest) VALUES ($1, $2, $3, sha256($4)) RETURNING id",
    [email, record.salt, record.params, record.key],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) {
    throw new Error("user not created");
  }
  return id;
}

export async function grant(test: TestDatabase, userId: string, tenantId: string, companyId: string, role: string): Promise<void> {
  await test.owner.query(
    "INSERT INTO ozeno_auth.memberships (user_id, tenant_id, company_id, role) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
    [userId, tenantId, companyId, role],
  );
}

export const TEST_ORIGIN = "http://localhost";

/** Signs in over HTTP and returns the cookie header value for the session. */
export async function signIn(app: AppHandle, email: string, password: string): Promise<string> {
  const res = await app.request("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: TEST_ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) {
    throw new Error(`sign-in failed for ${email}: ${res.status}`);
  }
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = /ozeno_session=([^;]+)/.exec(setCookie);
  if (match?.[1] === undefined) {
    throw new Error("no session cookie");
  }
  return `ozeno_session=${match[1]}`;
}

export interface CallOptions {
  readonly cookie?: string | undefined;
  readonly method?: "GET" | "POST" | undefined;
  readonly body?: unknown;
  readonly tenant?: string | undefined;
  readonly company?: string | undefined;
  readonly origin?: string | null | undefined;
  readonly contentType?: string | null | undefined;
}

export async function call(app: AppHandle, path: string, options: CallOptions = {}): Promise<Response> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  if (options.cookie !== undefined) {
    headers["cookie"] = options.cookie;
  }
  if (options.tenant !== undefined) {
    headers["x-tenant-id"] = options.tenant;
  }
  if (options.company !== undefined) {
    headers["x-company-id"] = options.company;
  }
  if (method !== "GET") {
    const origin = options.origin === undefined ? TEST_ORIGIN : options.origin;
    if (origin !== null) {
      headers["origin"] = origin;
    }
    const contentType = options.contentType === undefined ? "application/json" : options.contentType;
    if (contentType !== null) {
      headers["content-type"] = contentType;
    }
  }
  return app.request(path, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) }),
  });
}

/** A real MCP client, connected with an agent's token. `legacy` speaks a 2025 version of the protocol. */
export async function mcpClient(app: AppHandle, token: string, version: "current" | "legacy" = "current"): Promise<Client> {
  const client = new Client({ name: "test", version: "1" }, version === "legacy" ? {} : { versionNegotiation: { mode: "auto" } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${TEST_ORIGIN}/mcp`), {
      fetch: async (url, init) => app.request(new Request(url, init)),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

/** Calls a tool and returns its text, parsed when it is an answer and as written when it is an error. */
export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ readonly error: string } | { readonly value: unknown }> {
  const { content, isError } = await client.callTool({ name, arguments: args });
  const [first] = content;
  if (content.length !== 1 || first?.type !== "text") {
    throw new Error("expected one text");
  }
  return isError === true ? { error: first.text } : { value: JSON.parse(first.text) as unknown };
}
