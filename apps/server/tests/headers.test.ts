import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOzenoApp, type OzenoAppOptions } from "../src/app.js";
import { HostSettingError, hostRules, parseAllowedHosts, parsePublicOrigin, refusedHostLog } from "../src/hosts.js";

/** specs/assurance.spec.md section 5. No database: none of this may need one. */

const pool = new Pool({ connectionString: "postgresql://nobody:nothing@127.0.0.1:1/none", connectionTimeoutMillis: 500 });
const PUBLIC = "https://erp.example.test";
let staticDir: string;

beforeAll(async () => {
  staticDir = await mkdtemp(path.join(os.tmpdir(), "ozeno-headers-"));
  await mkdir(path.join(staticDir, "assets"));
  await writeFile(path.join(staticDir, "index.html"), "<!doctype html><title>Ozeno</title>");
  await writeFile(path.join(staticDir, "assets", "app.js"), "export {};");
});
afterAll(async () => {
  await pool.end();
  await rm(staticDir, { recursive: true, force: true });
});

const create = (options: Partial<OzenoAppOptions> = {}) => createOzenoApp({ pool, staticDir, log: () => undefined, ...options }).app;
type App = ReturnType<typeof create>;

const POLICY: Readonly<Record<string, string>> = {
  "default-src": "'none'",
  "script-src": "'self'",
  "style-src": "'self'",
  "font-src": "'self'",
  "img-src": "'self' data:",
  "connect-src": "'self'",
  "worker-src": "'self'",
  "manifest-src": "'self'",
  "object-src": "'none'",
  "base-uri": "'none'",
  "form-action": "'self'",
  "frame-ancestors": "'none'",
};

function expectHeaders(res: Response, where: string): void {
  const sent: Record<string, string> = Object.fromEntries((res.headers.get("content-security-policy") ?? "").split("; ").map((part): [string, string] => [part.split(" ")[0]!, part.split(" ").slice(1).join(" ")]));
  expect(sent, where).toEqual(POLICY);
  expect([res.headers.get("x-content-type-options"), res.headers.get("referrer-policy"), res.headers.get("x-frame-options")], where).toEqual(["nosniff", "no-referrer", "DENY"]);
}

describe("I-ASR-03: every answer carries the security headers", () => {
  it("does so on every route there is, and no answer of /api or /mcp can be kept", async () => {
    const app = create();
    const routes = [...new Set(app.routes.filter(({ path: route }) => route.startsWith("/api") || route === "/mcp").map(({ method, path: route }) => `${method === "ALL" ? "GET" : method} ${route}`))];
    expect(routes.length).toBeGreaterThan(40);
    for (const route of routes) {
      const [method, pattern] = route.split(" ") as [string, string];
      const res = await app.request(pattern.replace(/:[A-Za-z]+(\{[^}]*\})?/g, "x").replaceAll("*", "none"), { method });
      expectHeaders(res, route);
      expect(res.headers.get("cache-control"), route).toBe("no-store");
    }
  }, 60_000);

  it("does so on the page, its files and every kind of refusal", async () => {
    const app = create({ allowCorsOrigin: "http://localhost:5173" });
    const json = { "content-type": "application/json", origin: "http://localhost" };
    const cases: readonly (readonly [number, string, RequestInit?])[] = [
      [200, "/"],
      [200, "/assets/app.js"],
      [200, "/some/page"],
      [404, "/missing.js"],
      [400, "/a%00b"],
      [404, "/.well-known/oauth-protected-resource/mcp"],
      [404, "/api"],
      [401, "/api/v1/workspace"],
      [503, "/api/v1/health"],
      [400, "/api/v1/auth/login", { method: "POST", headers: json, body: "{not json" }],
      [403, "/api/v1/auth/login", { method: "POST", headers: { ...json, origin: "http://evil.example" }, body: "{}" }],
      [413, "/api/v1/auth/login", { method: "POST", headers: json, body: " ".repeat(1024 * 1024 + 1) }],
      [204, "/api/v1/auth/login", { method: "OPTIONS", headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" } }],
      // The database cannot be reached, which is an unexpected failure.
      [503, "/api/v1/auth/me", { headers: { cookie: `ozeno_session=${"a".repeat(43)}` } }],
      [401, "/mcp", { method: "POST" }],
    ];
    for (const [status, url, init] of cases) {
      const res = await app.request(url, init);
      expect(res.status, url).toBe(status);
      expectHeaders(res, url);
      expect(res.headers.get("cache-control") === "no-store", url).toBe(/^\/(api|mcp)/.test(url));
    }
    expect((await app.request("/assets/app.js")).headers.get("cache-control")).toContain("immutable");
    // The router decodes a path before it looks, and so must the rule.
    expect((await app.request("/%61pi/v1/health")).headers.get("cache-control")).toBe("no-store");
  });

  it("asks for https only when the public origin is https", async () => {
    const hsts = async (options: Partial<OzenoAppOptions>) => (await create(options).request("/")).headers.get("strict-transport-security");
    expect(await hsts({ publicOrigin: PUBLIC })).toBe("max-age=31536000");
    expect(await hsts({ publicOrigin: "http://erp.example.test" })).toBeNull();
    expect(await hsts({})).toBeNull();
  });
});

describe("I-ASR-04: only Ozeno's own names are answered", () => {
  const statusOf = async (app: App, url: string, init?: RequestInit) => (await app.request(url, init)).status;
  /** What a state change from `origin` gets: 400 past the origin check (the body is no JSON), 403 when it is refused there. */
  const change = (app: App, url: string, origin: string) =>
    statusOf(app, `${url}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json", origin }, body: "{not json" });

  it("refuses another name on every path before anything else, and logs it", async () => {
    const lines: string[] = [];
    const app = create({ publicOrigin: PUBLIC, log: (line) => lines.push(line) });
    for (const url of ["/", "/assets/app.js", "/api/v1/health", "/api/v1/workspace", "/mcp"]) {
      const res = await app.request(`http://evil.example${url}`);
      expect(res.status, url).toBe(421);
      expectHeaders(res, url);
    }
    expect(await change(app, "http://evil.example", "http://evil.example")).toBe(421);
    for (const near of ["http://erp.example.test.evil.example", "http://xerp.example.test", "http://localhost.evil.example", "http://127.0.0.1.evil.example", "http://10.0.0.5"]) {
      expect(await statusOf(app, `${near}/`), near).toBe(421);
    }
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "host refused", host: "evil.example" });
  });

  it("answers the public name, the allowed ones and loopback on any port", async () => {
    const app = create({ publicOrigin: PUBLIC, allowedHosts: parseAllowedHosts("ozeno, erp.internal:4000") });
    for (const url of [PUBLIC, "http://erp.example.test:4000", "http://ozeno:4000", "http://ERP.internal", "http://localhost:4100", "http://127.0.0.1:4000", "http://[::1]:4000"]) {
      expect(await statusOf(app, `${url}/`), url).toBe(200);
    }
  });

  it("believes an outside request's own address no more, only the configured origin", async () => {
    const app = create({ publicOrigin: PUBLIC, allowedHosts: ["ozeno"], allowCorsOrigin: "http://localhost:5173" });
    // Behind a proxy that ends TLS, the request itself arrives as http.
    expect(await change(app, "http://erp.example.test", PUBLIC)).toBe(400);
    expect(await change(app, "http://erp.example.test", "http://erp.example.test")).toBe(403);
    expect(await change(app, "http://erp.example.test", "http://localhost:5173")).toBe(403);
    expect(await change(app, "http://ozeno:4000", "http://ozeno:4000")).toBe(403);
    // Loopback: another port, the development server, and a proxy that puts its own target in Host.
    expect(await change(app, "http://localhost:4100", "http://localhost:4100")).toBe(400);
    expect(await change(app, "http://localhost:4100", "http://localhost:5173")).toBe(400);
    expect(await change(app, "http://127.0.0.1:4000", PUBLIC)).toBe(400);
    expect(await change(app, "http://localhost:4100", "http://localhost:4200")).toBe(403);
  });

  it("holds /mcp to the same origins", async () => {
    const app = create({ publicOrigin: PUBLIC });
    const mcp = (url: string, origin: string) => statusOf(app, `${url}/mcp`, { method: "POST", headers: { origin } });
    expect(await mcp("http://erp.example.test", PUBLIC)).toBe(401);
    expect(await mcp("http://erp.example.test", "http://erp.example.test")).toBe(403);
    expect(await mcp("http://localhost:4100", "http://localhost:4100")).toBe(401);
  });

  it("without a public origin answers every name, as before", async () => {
    expect(await change(create(), "http://anything.example", "http://anything.example")).toBe(400);
    expect(hostRules(undefined).own(new URL("http://a.test:1/x"))).toEqual(["http://a.test:1"]);
  });

  it("reads the settings strictly", () => {
    for (const [raw, origin] of [[undefined, undefined], ["  ", undefined], [`${PUBLIC}/`, PUBLIC], ["HTTPS://ERP.example.test:443", PUBLIC], ["http://10.0.0.5:4000", "http://10.0.0.5:4000"]] as const) {
      expect(parsePublicOrigin(raw)).toBe(origin);
    }
    for (const raw of ["erp.example.test", "localhost:4000", "ftp://erp.example.test", `${PUBLIC}/app`, `${PUBLIC}/?x=1`, `${PUBLIC}/#x`, "https://me:secret@erp.example.test", "null"]) {
      expect(() => parsePublicOrigin(raw), raw).toThrow(HostSettingError);
    }
    expect(parseAllowedHosts(undefined)).toEqual([]);
    expect(parseAllowedHosts("")).toEqual([]);
    for (const raw of ["http://ozeno", "ozeno/x", "ozeno/", "*.example.test", "*", "me@ozeno", "ozeno?x"]) {
      expect(() => parseAllowedHosts(raw), raw).toThrow(HostSettingError);
    }
  });

  it("writes at most one line a minute, and says how many it left out", () => {
    const lines: string[] = [];
    let clock = 0;
    const report = refusedHostLog((line) => lines.push(line), () => clock);
    for (let i = 0; i < 500; i++) report("evil.example", "r");
    clock = 60_000;
    report("other.example", "r");
    expect(lines.map((line) => { const { host, alsoRefused } = JSON.parse(line) as Record<string, unknown>; return [host, alsoRefused]; })).toEqual([["evil.example", 0], ["other.example", 499]]);
  });
});
