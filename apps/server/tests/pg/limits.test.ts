import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { serve } from "@hono/node-server";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SecurityContext } from "@ozeno/kernel";
import { withCompanyTransaction } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { openPool } from "../../src/pool.js";
import { DEMO_COMPANY_ID, DEMO_TENANT_ID, seedDemoWorkspace } from "../../src/seed.js";
import { call, createUser, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/hardening.spec.md §10: I-HRD-05 to 07, with the pool and limits the server runs with. */

const PASSWORD = "correct horse battery";
const A = { tenant: DEMO_TENANT_ID, company: DEMO_COMPANY_ID };
const B = { tenant: "tenant-b", company: "company-b" };
type Company = typeof A;

let test: TestDatabase;
let pool: Pool;
let app: AppHandle;
let cookie: string;
const logLines: string[] = [];

function advance(company: Company, targetStageId: string): Promise<Response> {
  return call(app, "/api/v1/crm/opportunities/opp-demo-1/advance", { method: "POST", body: { targetStageId }, cookie, ...company });
}

const read = (company: Company) => call(app, "/api/v1/dashboard", { cookie, ...company });

async function state(company: Company): Promise<string> {
  const result = await test.owner.query(
    `SELECT (SELECT count(*) FROM ozeno.audit_events WHERE company_id = $1) AS events,
            (SELECT stage_id FROM ozeno.opportunities WHERE company_id = $1 AND id = 'opp-demo-1') AS stage`,
    [company.company],
  );
  return JSON.stringify(result.rows[0]);
}

/** Holds the company's write lock from outside the server, as another server process would. */
async function holdLock(company: Company): Promise<() => Promise<void>> {
  const client: PoolClient = await test.owner.connect();
  const key = JSON.stringify([company.tenant, company.company]);
  await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
  return async () => {
    await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
    client.release();
  };
}

beforeAll(async () => {
  test = await createTestDatabase();
  const { connectionString } = test.app.options;
  if (connectionString === undefined) {
    throw new Error("the test pool has no connection string");
  }
  pool = openPool(connectionString, 10, (line) => logLines.push(line));
  app = createOzenoApp({ pool, log: (line) => logLines.push(line) }).app;
  const user = await createUser(test, "owner@limits.test", PASSWORD);
  for (const company of [A, B]) {
    const ctx: SecurityContext = { tenantId: company.tenant, companyId: company.company, actorType: "system", actorId: "fixture", grantedPermissions: new Map() };
    await provisionCompany(test, company.tenant, company.company, company.company);
    await seedDemoWorkspace(test.app, ctx);
    await grant(test, user, company.tenant, company.company, "owner");
  }
  cookie = await signIn(app, "owner@limits.test", PASSWORD);
}, 180_000);

afterAll(async () => {
  await pool.end();
  await disposeTestDatabase(test);
}, 180_000);

describe("I-HRD-05 and I-HRD-06: one company's backlog", () => {
  it("is refused beyond 20 waiting writes, while another company still reads and writes at once", async () => {
    const release = await holdLock(A);
    const before = await state(A);
    const writes = Array.from({ length: 30 }, () => advance(A, "negotiation"));
    const settled: number[] = [];
    for (const write of writes) {
      void write.then((res) => settled.push(res.status));
    }
    const started = Date.now();
    while (settled.length < 9 && Date.now() - started < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(settled).toEqual(Array.from({ length: 9 }, () => 503));
    expect(await state(A)).toBe(before);

    const other = Date.now();
    expect((await read(B)).status).toBe(200);
    expect((await advance(B, "negotiation")).status).toBe(200);
    expect((await read(A)).status).toBe(200);
    expect(Date.now() - other).toBeLessThan(2_000);

    await release();
    const statuses = (await Promise.all(writes)).map((res) => res.status);
    // The first of the 21 that ran moved the stage; the rest found it already there.
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 400)).toHaveLength(20);
    const refused = (await Promise.all(writes)).find((res) => res.status === 503);
    expect(refused?.headers.get("retry-after")).toBe("5");
  }, 60_000);

  it("is refused after 10 seconds of waiting, and the refused writes changed nothing later either", async () => {
    const release = await holdLock(A);
    const before = await state(A);
    const started = Date.now();
    const statuses = (await Promise.all([advance(A, "won"), advance(A, "won"), advance(A, "won")])).map((res) => res.status);
    const waited = Date.now() - started;
    await release();
    expect(statuses).toEqual([503, 503, 503]);
    expect(waited).toBeGreaterThanOrEqual(9_000);
    expect(waited).toBeLessThan(13_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await state(A)).toBe(before);
    expect((await advance(A, "qualified")).status).toBe(200);
  }, 60_000);

  it("leaves connections for reads when many companies write at once", async () => {
    const companies = Array.from({ length: 8 }, (_, i) => ({ tenant: "tenant-many", company: `company-${i}` }));
    const user = await createUser(test, "owner@limits.test", PASSWORD);
    for (const company of companies) {
      await provisionCompany(test, company.tenant, company.company, company.company);
      await grant(test, user, company.tenant, company.company, "owner");
    }
    // The owner pool has 4 connections, so the locks are taken on one of its own.
    const client = await test.owner.connect();
    for (const company of companies) {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [JSON.stringify([company.tenant, company.company])]);
    }
    const writes = companies.map((company) => advance(company, "won"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const waiting = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
    expect(waiting.rows[0]?.n).toBe(6);
    const started = Date.now();
    expect((await read(A)).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2_000);
    await client.query("SELECT pg_advisory_unlock_all()");
    client.release();
    expect((await Promise.all(writes)).map((res) => res.status)).toEqual(companies.map(() => 404));
  }, 60_000);
});

describe("§5: database limits", () => {
  it("gives a connection its own lock limit back after a write, and applies the statement limit", async () => {
    const single = openPool(test.app.options.connectionString ?? "", 1);
    try {
      const scope = { tenantId: A.tenant, companyId: A.company };
      await withCompanyTransaction(single, scope, async () => undefined);
      const limits = await single.query("SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement");
      expect(limits.rows[0]).toEqual({ lock: "10s", statement: "30s" });
    } finally {
      await single.end();
    }
  });
});

describe("I-HRD-07: PostgreSQL drops its connections", () => {
  const drop = () => test.owner.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'ozeno_app' AND datname = $1", [test.dbName]);

  it("keeps serving after idle connections are dropped, and logs the loss", async () => {
    expect((await read(A)).status).toBe(200);
    logLines.length = 0;
    await drop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines[0]).toContain("idle database connection lost");
    expect((await read(A)).status).toBe(200);
  });

  it("fails only the request that was running, and the server goes on", async () => {
    const release = await holdLock(A);
    const before = await state(A);
    const running = advance(A, "won");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await drop();
    expect((await running).status).toBe(500);
    await release();
    expect(await state(A)).toBe(before);
    expect((await advance(A, "proposal")).status).toBe(200);
  });
});

describe("§5: large bodies over a real connection", () => {
  it("answers 413 before the body has arrived, also without a declared length", async () => {
    const server = serve({ fetch: app.fetch, port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const head = `POST /api/v1/auth/login HTTP/1.1\r\nHost: localhost:${port}\r\nOrigin: http://localhost:${port}\r\nContent-Type: application/json\r\n`;
    const answer = (request: string, chunk?: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(request);
          for (let i = 0; chunk !== undefined && i < 20; i++) {
            socket.write(chunk);
          }
        });
        socket.once("data", (data) => {
          resolve(data.toString().split("\r\n")[0] ?? "");
          socket.destroy();
        });
        socket.once("error", reject);
      });
    try {
      // 60 MB is declared and never sent: an answer proves that the server did not wait for it.
      expect(await answer(`${head}Content-Length: 62914560\r\n\r\n{`)).toContain("413");
      const size = 100_000;
      // The final chunk is never sent here either.
      expect(await answer(`${head}Transfer-Encoding: chunked\r\n\r\n`, `${size.toString(16)}\r\n${"x".repeat(size)}\r\n`)).toContain("413");
    } finally {
      server.close();
    }
  }, 30_000);
});
