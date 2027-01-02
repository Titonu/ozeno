import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOzenoApp } from "../src/app.js";
import { mapDomainError } from "../src/errors.js";
import { RecordNotFoundError, WorkspaceNotFoundError } from "@ozeno/kernel/db";

/** A pool that never connects: these tests must not need a database. */
const unreachablePool = new Pool({ connectionString: "postgresql://nobody:nothing@127.0.0.1:1/none", connectionTimeoutMillis: 500 });

const scope = { "x-tenant-id": "tenant-demo", "x-company-id": "company-hq" };

afterAll(async () => {
  await unreachablePool.end();
});

describe("I-AUTH-01 (no database): routes refuse anonymous callers before any work", () => {
  const { app } = createOzenoApp({ pool: unreachablePool });

  it("answers 401 to every protected route without a session cookie, including unknown ones", async () => {
    expect((await app.request("/api/v1/workspace", { headers: scope })).status).toBe(401);
    expect((await app.request("/api/v1/auth/me")).status).toBe(401);
    expect((await app.request("/api/v1/members", { headers: scope })).status).toBe(401);
    expect((await app.request("/api/v1/nonexistent")).status).toBe(401);
  });

  it("refuses a state change from a foreign origin or a non-JSON body before the session check", async () => {
    const foreign = await app.request("/api/v1/actions/crm.opportunity.advance", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: "{}",
    });
    expect(foreign.status).toBe(403);
    const form = await app.request("/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "http://localhost" },
      body: "x",
    });
    expect(form.status).toBe(403);
  });

  it("answers the login route with a JSON 400 for a malformed body, not a server error", async () => {
    const res = await app.request("/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON request body" });
  });
});

describe("health reports PostgreSQL, and a down database is a 503", () => {
  it("answers 503 with postgres unavailable when the pool cannot connect", async () => {
    const { app } = createOzenoApp({ pool: unreachablePool });
    const res = await app.request("/api/v1/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; postgres: string; persistence: string };
    expect(body).toMatchObject({ status: "degraded", postgres: "unavailable", persistence: "postgres" });
  }, 20_000);

  it("answers 503 with Retry-After and logs it when the session cannot be looked up", async () => {
    const lines: string[] = [];
    const { app } = createOzenoApp({ pool: unreachablePool, log: (line) => lines.push(line) });
    const token = "A".repeat(43);
    const res = await app.request("/api/v1/auth/me", { headers: { cookie: `ozeno_session=${token}` } });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(res.headers.get("x-request-id") ?? "no request id");
    expect(lines[0]).not.toContain(token);
  }, 20_000);
});

describe("static SPA serving is safe and keeps /api JSON", () => {
  let staticDir: string;
  let outsideDir: string;

  beforeAll(async () => {
    staticDir = await mkdtemp(path.join(os.tmpdir(), "ozeno-static-test-"));
    outsideDir = await mkdtemp(path.join(os.tmpdir(), "ozeno-outside-secret-"));
    await writeFile(path.join(outsideDir, "secret.txt"), "TOP_SECRET_VALUE");
    await mkdir(path.join(staticDir, "assets"), { recursive: true });
    await writeFile(path.join(staticDir, "index.html"), "<!doctype html><html><body>Ozeno SPA</body></html>");
    await writeFile(path.join(staticDir, "assets", "app.js"), "console.log('ozeno');");
    await writeFile(path.join(staticDir, "manifest.webmanifest"), '{"name":"Ozeno"}');
    await writeFile(path.join(staticDir, "sw.js"), "self.addEventListener('push', () => undefined);");
    await writeFile(path.join(staticDir, "assets", "sw.js"), "console.log('not the worker');");
    await symlink(path.join(outsideDir, "secret.txt"), path.join(staticDir, "leak.txt"));
  });

  afterAll(async () => {
    await rm(staticDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("sends the manifest as a manifest, and never lets the service worker be cached (specs/phone.spec.md §5)", async () => {
    const { app } = createOzenoApp({ pool: unreachablePool, staticDir });

    const manifest = await app.request("/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
    expect(manifest.headers.get("x-content-type-options")).toBe("nosniff");

    const worker = await app.request("/sw.js");
    expect(worker.status).toBe(200);
    expect(worker.headers.get("content-type")).toContain("text/javascript");
    expect(worker.headers.get("cache-control")).toBe("no-cache");

    // Only the file at the root is the worker. A script of the same name elsewhere is cached like any other.
    expect((await app.request("/assets/sw.js")).headers.get("cache-control")).toContain("immutable");
    expect((await app.request("/")).headers.get("cache-control")).toBe("no-cache");
  });

  it("serves assets and SPA routes, blocks traversal and symlink escape, and returns JSON 404 for unknown /api", async () => {
    const { app } = createOzenoApp({ pool: unreachablePool, staticDir });

    const home = await app.request("/");
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/html");
    expect(await home.text()).toContain("Ozeno SPA");

    const asset = await app.request("/assets/app.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");

    const spaRoute = await app.request("/accounting");
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain("Ozeno SPA");

    for (const traversal of ["/../package.json", "/%2e%2e/package.json", "/assets/..%2f..%2fpackage.json"]) {
      const res = await app.request(traversal);
      expect([400, 403, 404]).toContain(res.status);
      expect(await res.text()).not.toContain("dependencies");
    }

    expect((await app.request("/missing.js")).status).toBe(404);

    const leak = await app.request("/leak.txt");
    expect(leak.status).toBe(403);
    expect(await leak.text()).not.toContain("TOP_SECRET_VALUE");

    const rootApi = await app.request("/api");
    expect(rootApi.status).toBe(404);
    expect(rootApi.headers.get("content-type")).toContain("application/json");

    const unknownApi = await app.request("/api/nonexistent");
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.headers.get("content-type")).toContain("application/json");

    expect(home.headers.get("x-content-type-options")).toBe("nosniff");
    expect(asset.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("domain errors map to HTTP without leaking SQL text", () => {
  function respond(err: unknown): Promise<Response> {
    const probe = new Hono();
    probe.get("/", (c) => mapDomainError(c, err));
    return Promise.resolve(probe.request("/"));
  }

  it("answers insufficient_privilege (42501) with a generic 403", async () => {
    const res = await respond(Object.assign(new Error("Only an owner can manage members"), { code: "42501" }));
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("owner");
  });

  it("answers a class-23 driver error with a generic 409 that omits the SQL and constraint text", async () => {
    const driverError = Object.assign(new Error('duplicate key value violates unique constraint "invoices_pkey" DETAIL: Key (id)=(secret-id)'), { code: "23505" });
    const res = await respond(driverError);
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).not.toContain("invoices_pkey");
    expect(text).not.toContain("secret-id");
  });

  it("answers a serialization failure with 409 and a retry message", async () => {
    const res = await respond(Object.assign(new Error("could not serialize access"), { code: "40001" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "A concurrent change was in progress; retry the request" });
  });

  it("reads the code of a driver error that Drizzle has wrapped", async () => {
    const wrapped = (code: string) => new Error("Failed query: select secret", { cause: Object.assign(new Error("driver"), { code }) });
    expect((await respond(wrapped("42501"))).status).toBe(403);
    expect((await respond(wrapped("23505"))).status).toBe(409);
    const serialization = await respond(wrapped("40001"));
    expect(serialization.status).toBe(409);
    expect(await serialization.text()).not.toContain("secret");
  });

  it("maps an unprovisioned company to 403 and a missing record to 404", async () => {
    expect((await respond(new WorkspaceNotFoundError())).status).toBe(403);
    expect((await respond(new RecordNotFoundError("Invoice \"x\" not found"))).status).toBe(404);
  });

  it("answers an unexpected error with a generic 500 that hides its message", async () => {
    const res = await respond(new Error("connection string postgresql://user:hunter2@db"));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("hunter2");
  });
});
