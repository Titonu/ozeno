/**
 * @ozeno/server — Hono API over PostgreSQL (AGPLv3)
 *
 * Every route except health and login needs a session cookie, or an agent's token on the few routes
 * agents may use and on /mcp, which serves agents only. The company is chosen from the signed-in user's
 * memberships (an agent has one), and every command and read declares the permissions it needs.
 * Routes call commands and reads only; none writes SQL.
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { matchedRoutes, routePath } from "hono/route";
import { z } from "zod";
import {
  ACCOUNTING_BANK_RECON_ZENBLOCK,
  ACCOUNTING_FX_ZENBLOCK,
  ACCOUNTING_INVOICE_ZENBLOCK,
} from "@ozeno/accounting";
import { CRM_SALES_ZENBLOCK } from "@ozeno/crm";
import { INVENTORY_ZENBLOCK } from "@ozeno/inventory";
import { PURCHASE_ZENBLOCK } from "@ozeno/purchase";
import { loadPurchaseSettings } from "@ozeno/purchase/pg";
import { PermissionDeniedError, type ZenblockDefinition } from "@ozeno/kernel";
import {
  assertPermitted,
  authorizedRead,
  checkAuditChain,
  executeCommand,
  getCompany,
  type AuthorizedContext,
} from "@ozeno/kernel/db";
import { sessionHash, acceptAsNewUser, acceptAsSignedIn, changeOwnPassword, createInvitation, createPasswordReset, inspectInvitation, listInvitations, listMembers, logoutSession, permissionsOf, redeemPasswordReset, revokeInvitation, sessionUser, setMemberRole, signIn, type SessionMembership, type SessionUser } from "./auth.js";
import { proposalEngine, runAction } from "./actions.js";
import { CHAIN_KINDS, CHAIN_PERMISSION, chainRecords, readChain, withProposed } from "./chain.js";
import { describeKind, KINDS } from "./kinds.js";
import { NOTE_COMMANDS } from "./notes.js";
import { readTrail, TRAIL_FILTERS } from "./trail.js";
import { AGENT_PERMISSIONS, agentByToken, createAgent, listAgents, revokeAgent, type KnownAgent } from "./agents.js";
import { BRIEF_PERMISSIONS, briefQuery, readBrief } from "./brief.js";
import { callerOf, type Caller } from "./caller.js";
import { confirmOwnResets, countRefusedToken, listOwnResets, listSecurityEvents, logRefusedPermission } from "./security-events.js";
import { ANY_REPORT, reportQuestion, runReport } from "./reports.js";
import { savePurchasingSettings } from "./commands.js";
import { LISTS, readAuditLog, readProposalNames, readTrialBalance, readWorkspace, RECORDS, WORKSPACE_READ_PERMISSIONS } from "./pages.js";
import { answerMcp, SERVER_VERSION, submission, type SubmitProposal } from "./mcp.js";
import { InvalidTextError, mapDomainError } from "./errors.js";
import { logFailure, type Log } from "./log.js";
import { answerHeaders } from "./headers.js";
import { hostRules, refusedHostLog } from "./hosts.js";
import { assertNewPassword } from "./password.js";
import type { Notifier } from "./push/notifier.js";
import { anyEndpoint, registerPushRoutes } from "./push/routes.js";
import { createDemoSite, type DemoSiteOptions } from "./site/routes.js";
import { registerStaticRoutes } from "./static.js";

export interface OzenoAppOptions {
  readonly pool: Pool;
  readonly staticDir?: string;
  /** The one cross-origin caller allowed, with credentials (local web dev server). */
  readonly allowCorsOrigin?: string;
  /**
   * The address people open (OZENO_PUBLIC_ORIGIN), as an origin. Set, other host names are refused. Left out, every
   * name is answered and the request's own origin is believed.
   */
  readonly publicOrigin?: string;
  /** Host names answered besides the public one and the loopback names (OZENO_ALLOWED_HOSTS). */
  readonly allowedHosts?: readonly string[];
  /** Defaults to true. False only for plain-HTTP local use (OZENO_INSECURE_COOKIES). */
  readonly secureCookies?: boolean;
  /** How many proxies in front may be believed about the caller's address (OZENO_TRUSTED_PROXIES). Defaults to 0. */
  readonly trustedProxies?: number;
  /** Receives one JSON line per unexpected failure. Defaults to stderr. */
  readonly log?: Log;
  /** Tells people on their devices that a proposal waits (specs/phone.spec.md §6). Left out, notifications are off. */
  readonly notifier?: Notifier;
  /** Demo mode, for the public demo site only (specs/demo-site.spec.md). Left out, none of it exists. */
  readonly demo?: DemoSiteOptions;
}

const SESSION_COOKIE = "ozeno_session";
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const P1_ZENBLOCKS: readonly ZenblockDefinition[] = [
  ACCOUNTING_INVOICE_ZENBLOCK,
  ACCOUNTING_BANK_RECON_ZENBLOCK,
  ACCOUNTING_FX_ZENBLOCK,
  CRM_SALES_ZENBLOCK,
  INVENTORY_ZENBLOCK,
  PURCHASE_ZENBLOCK,
];
const MAX_BODY_BYTES = 1024 * 1024;
const SCOPE_ID_REGEX = /^[\x21-\x7E]{1,128}$/;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const PUBLIC_ROUTES = new Set([
  "/api/v1/health",
  "/api/v1/auth/login",
  "/api/v1/auth/invitations/inspect",
  "/api/v1/auth/invitations/accept",
  "/api/v1/auth/reset",
]);
const INVALID_LINK = "This link is invalid or has expired";

/** Everything an agent's token opens besides /mcp, where it reads (specs/proposals.spec.md §3). Any other request is refused. */
const AGENT_ROUTES: readonly (readonly [method: string, path: RegExp])[] = [
  ["GET", /^\/api\/v1\/actions$/],
  ["GET", /^\/api\/v1\/proposals(\/[^/]+)?$/],
  ["POST", /^\/api\/v1\/proposals$/],
  ["POST", /^\/api\/v1\/proposals\/[^/]+\/withdraw$/],
];

/** A refused permission, recorded once the answer is made. */
interface Refusal {
  readonly permissions: readonly string[];
  readonly route: string;
}

/**
 * `session` and `token` are set for a signed-in person, `agent` for an agent's token, never both. `context`
 * is the company the request works in, once it is known.
 */
type Variables = { session: SessionUser; token: string; agent?: KnownAgent; requestId: string; context?: AuthorizedContext; refusal?: Refusal };
export type AppVariables = Variables;
type AppContext = Context<{ Variables: Variables }>;

/** Converts bigint to decimal strings and drops undefined, so payloads are plain JSON. */
export function toJsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonSafe(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = toJsonSafe(v);
    }
  }
  return out;
}

/** Walks without recursion: a deeply nested body must not exhaust the stack. */
function assertNoNul(body: unknown): void {
  const pending: unknown[] = [body];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string" && value.includes("\0")) {
      throw new InvalidTextError();
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        pending.push(key, item);
      }
    }
  }
}

/** Parsed JSON body as an object; anything else is left to the command's strict schema to reject. */
async function readBody(c: Context): Promise<Record<string, unknown>> {
  const body: unknown = await c.req.json();
  assertNoNul(body);
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function isJsonContentType(value: string | undefined): boolean {
  return value !== undefined && value.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** The token of `Authorization: Bearer`. Other schemes, such as a reverse proxy's Basic login, are not ours. */
function bearerToken(c: Context): string | undefined {
  return /^Bearer +(\S+) *$/i.exec(c.req.header("authorization") ?? "")?.[1];
}

/**
 * The membership named by X-Tenant-Id and X-Company-Id, as an authorized context, or a response. An
 * agent belongs to one company, so it may leave the headers out but not name another company.
 */
function companyContext(c: AppContext): AuthorizedContext | Response {
  const tenantHeader = c.req.header("x-tenant-id");
  const companyHeader = c.req.header("x-company-id");
  const agent = c.get("agent");
  if (agent !== undefined) {
    const { context } = agent;
    const named = (tenantHeader ?? context.tenantId).trim() === context.tenantId && (companyHeader ?? context.companyId).trim() === context.companyId;
    return named ? context : c.json({ error: "Not a member of this company" }, 403);
  }
  if (tenantHeader === undefined || companyHeader === undefined) {
    return c.json({ error: "Missing or blank X-Tenant-Id / X-Company-Id header" }, 400);
  }
  const tenantId = tenantHeader.trim();
  const companyId = companyHeader.trim();
  if (!SCOPE_ID_REGEX.test(tenantId) || !SCOPE_ID_REGEX.test(companyId)) {
    return c.json({ error: "Invalid X-Tenant-Id / X-Company-Id header (must be 1-128 printable ASCII chars)" }, 400);
  }
  const session = c.get("session");
  const membership = session.memberships.find((m) => m.tenantId === tenantId && m.companyId === companyId);
  if (membership === undefined) {
    return c.json({ error: "Not a member of this company" }, 403);
  }
  const context = authorizedFor(session, membership);
  c.set("context", context);
  return context;
}

function authorizedFor(session: SessionUser, membership: SessionMembership): AuthorizedContext {
  return {
    tenantId: membership.tenantId,
    companyId: membership.companyId,
    actorType: "human",
    actorId: session.userId,
    permissions: permissionsOf(membership.role),
  };
}

/** "1 second", "40 seconds", "3 minutes": never less than there is to wait. */
function inTime(seconds: number): string {
  const [count, unit] = seconds < 60 ? [seconds, "second"] : [Math.ceil(seconds / 60), "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function sessionCookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: "Strict" as const, path: "/", maxAge: SESSION_MAX_AGE_SECONDS, secure };
}

export function createOzenoApp(options: OzenoAppOptions): { readonly app: Hono<{ Variables: Variables }> } {
  const app = new Hono<{ Variables: Variables }>();
  const secure = options.secureCookies !== false;
  const { pool } = options;
  const log: Log = options.log ?? console.error;

  const hosts = hostRules(options.publicOrigin, options.allowedHosts);
  const logRefusedHost = refusedHostLog(log);

  const callerFor = (c: AppContext): Caller => callerOf(c, options.trustedProxies ?? 0);

  /** Writes one security event. The answer stays what it was when that fails; the failure is logged. */
  async function recorded(c: AppContext, event: string, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (err) {
      logFailure(log, { requestId: c.get("requestId"), event: `${event} not recorded` }, err);
    }
  }

  const tokenRefused = (c: AppContext): Promise<void> => recorded(c, "refused agent token", () => countRefusedToken(pool, callerFor(c)));

  function permissionRefused(c: AppContext, permissions: readonly string[], route: string): Promise<void> {
    const context = c.get("agent")?.context ?? c.get("context");
    return context === undefined
      ? Promise.resolve()
      : recorded(c, "refused permission", () => logRefusedPermission(pool, callerFor(c), { context, token: c.get("token"), permissions, route }));
  }

  /** The response for an error. A refused permission is recorded before the response leaves. */
  function failed(c: AppContext, err: unknown): Response {
    if (err instanceof PermissionDeniedError) {
      c.set("refusal", { permissions: err.permissions, route: `${c.req.method} ${routePath(c)}` });
    }
    return responseFor(c, err);
  }

  /** Unexpected errors are logged under the request id the caller also gets. */
  function responseFor(c: AppContext, err: unknown, tool?: string): Response {
    return mapDomainError(c, err, (reported) => {
      const requestId = c.get("requestId");
      // The route pattern, not the path: a path can carry record ids.
      logFailure(log, { requestId, route: `${c.req.method} ${routePath(c)}`, ...(tool === undefined ? {} : { tool }) }, reported);
      return requestId;
    });
  }

  /** The same answer in words, for a tool call. Input errors name the field. */
  async function explain(c: AppContext, err: unknown, tool: string): Promise<string> {
    if (err instanceof PermissionDeniedError) {
      await permissionRefused(c, err.permissions, tool);
    }
    const { error, field, details, requestId } = (await responseFor(c, err, tool).json()) as {
      readonly error: string;
      readonly field?: string;
      readonly details?: readonly { readonly path: readonly (string | number)[]; readonly message: string }[];
      readonly requestId?: string;
    };
    const issues = (details ?? []).map(({ path, message }) => (path.length === 0 ? message : `${path.join(".")}: ${message}`));
    return [error, ...issues, ...(field === undefined ? [] : [`Field: ${field}`]), ...(requestId === undefined ? [] : [`Request id: ${requestId}`])].join("\n");
  }

  app.onError((err, c) => failed(c, err));

  /** The one way a proposal is submitted. People are told once it is saved, and a repeated submit tells nobody. */
  const submit: SubmitProposal = async (agent, request) => {
    const result = await proposalEngine.submit(pool, agent.context, agent.name, request);
    const action = proposalEngine.actionsFor(agent.context).find(({ name }) => name === request.action);
    if (result.created && action !== undefined) {
      options.notifier?.proposed({ agent, proposalId: result.proposal.id, actionTitle: action.title, permissions: action.permissions });
    }
    return result;
  };

  const site =
    options.demo === undefined
      ? undefined
      : createDemoSite(options.demo, {
          pool,
          sessionToken: (c) => getCookie(c, SESSION_COOKIE),
          setSession: (c, token) => setCookie(c, SESSION_COOKIE, token, sessionCookieOptions(secure)),
          hasCredential: (c) => getCookie(c, SESSION_COOKIE) !== undefined || bearerToken(c) !== undefined,
          readBody,
          failed,
        });
  const publicRoutes = site === undefined ? PUBLIC_ROUTES : new Set([...PUBLIC_ROUTES, ...site.publicRoutes]);

  app.use("*", async (c: AppContext, next) => {
    const requestId = randomUUID();
    c.set("requestId", requestId);
    await next();
    const refusal = c.get("refusal");
    if (refusal !== undefined) {
      await permissionRefused(c, refusal.permissions, refusal.route);
    }
    c.header("X-Request-Id", requestId);
    for (const [name, value] of Object.entries(answerHeaders(c.req.path, options.publicOrigin))) {
      c.header(name, value);
    }
  });
  // Before anything reads the request. A page that points its own name at this server gets no answer.
  app.use("*", async (c: AppContext, next) => {
    const url = new URL(c.req.url);
    if (hosts.answers(url)) {
      return next();
    }
    logRefusedHost(url.hostname, c.get("requestId"));
    return c.json({ error: "Ozeno does not answer under this address. Open the address it was set up with" }, 421);
  });
  if (site !== undefined) {
    app.use("*", site.guard);
  }

  if (options.allowCorsOrigin) {
    app.use(
      "/api/*",
      cors({
        origin: options.allowCorsOrigin,
        credentials: true,
        allowMethods: ["GET", "POST", "OPTIONS"],
        allowHeaders: ["Content-Type", "X-Tenant-Id", "X-Company-Id"],
      }),
    );
  }

  /*
   * State-changing requests: JSON only, and from this origin only. A token needs no Origin, because a
   * browser never adds one by itself; so it must not come with a cookie, which a browser does add.
   */
  app.use("/api/*", async (c: AppContext, next) => {
    const isAgent = bearerToken(c) !== undefined;
    if (isAgent && getCookie(c, SESSION_COOKIE) !== undefined) {
      return c.json({ error: "Send an agent token or a session cookie, not both" }, 400);
    }
    if (SAFE_METHODS.has(c.req.method)) {
      return next();
    }
    if (isAgent) {
      return isJsonContentType(c.req.header("content-type")) ? next() : c.json({ error: "Request content type refused" }, 403);
    }
    const url = new URL(c.req.url);
    const trustedOrigins = [...hosts.own(url), ...(options.allowCorsOrigin !== undefined && hosts.trustsCors(url) ? [options.allowCorsOrigin] : [])];
    const origin = c.req.header("origin");
    if (!isJsonContentType(c.req.header("content-type")) || origin === undefined || !trustedOrigins.includes(origin)) {
      return c.json({ error: "Request origin or content type refused" }, 403);
    }
    return next();
  });

  /* ---- MCP: an agent's token only, with the same gates as /api (specs/mcp-server.spec.md §3) ---- */
  app.use("/mcp", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "Request body is larger than 1 MB" }, 413) }));
  app.all("/mcp", async (c: AppContext) => {
    try {
      const origin = c.req.header("origin");
      if (origin !== undefined && !hosts.own(new URL(c.req.url)).includes(origin)) {
        return c.json({ error: "Request origin refused" }, 403);
      }
      const token = bearerToken(c);
      if (token !== undefined && getCookie(c, SESSION_COOKIE) !== undefined) {
        return c.json({ error: "Send an agent token or a session cookie, not both" }, 400);
      }
      const agent = token === undefined ? undefined : await agentByToken(pool, token);
      if (agent === undefined) {
        if (token !== undefined) {
          await tokenRefused(c);
        }
        return c.json({ error: "Agent token refused" }, 401, { "WWW-Authenticate": "Bearer" });
      }
      c.set("agent", agent);
      if (c.req.method === "POST" && !isJsonContentType(c.req.header("content-type"))) {
        return c.json({ error: "Request content type refused" }, 403);
      }
      const refusal = await site?.countMcp(c, agent);
      if (refusal !== undefined) {
        return refusal;
      }
      return await answerMcp(c.req.raw, agent, { pool, submit, explain: (error, tool) => explain(c, error, tool), refused: (permissions, tool) => permissionRefused(c, permissions, tool), assertText: assertNoNul, ...(site === undefined ? {} : { around: site.aroundMcp }) });
    } catch (err) {
      return failed(c, err);
    }
  });
  // An MCP client that was refused looks here for a sign-in service. There is none, and the web app is not an answer.
  app.all("/.well-known/:name{oauth-protected-resource|oauth-authorization-server|openid-configuration}/*", (c) => c.json({ error: "Not found" }, 404));

  app.use("/api/*", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "Request body is larger than 1 MB" }, 413) }));
  app.use("/api/*", async (c, next) => {
    if (new URL(c.req.url).pathname.includes("%00")) {
      throw new InvalidTextError();
    }
    return next();
  });

  /* ---- An agent's token opens the agent routes and nothing else, public routes included ---- */
  app.use("/api/*", async (c: AppContext, next) => {
    const token = bearerToken(c);
    if (token === undefined) {
      return next();
    }
    const agent = await agentByToken(pool, token);
    if (agent === undefined) {
      await tokenRefused(c);
      return c.json({ error: "Agent token refused" }, 401);
    }
    if (!AGENT_ROUTES.some(([method, path]) => method === c.req.method && path.test(c.req.path))) {
      const limited = site?.countAgentRead(c, agent);
      if (limited !== undefined) {
        return limited;
      }
      c.set("agent", agent);
      // The pattern of the route it asked for, which this middleware answers in place of.
      const asked = matchedRoutes(c).findLast(({ path }) => !path.includes("*"))?.path ?? routePath(c);
      c.set("refusal", { permissions: [], route: `${c.req.method} ${asked}` });
      return c.json({ error: "Not allowed for an agent" }, 403);
    }
    c.set("agent", agent);
    return next();
  });

  /* ---- Every other /api/v1 route except health and login needs a session ---- */
  app.use("/api/v1/*", async (c: Context<{ Variables: Variables }>, next) => {
    if (c.get("agent") !== undefined || publicRoutes.has(new URL(c.req.url).pathname)) {
      return next();
    }
    const token = getCookie(c, SESSION_COOKIE);
    const session = token === undefined ? undefined : await sessionUser(pool, token);
    // On the demo site a request sent just before the person changed can arrive after it. Its answer must not
    // take the new person's cookie away.
    if (token !== undefined && session === undefined && site === undefined) {
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
    }
    if (token === undefined || session === undefined) {
      return c.json({ error: "Sign in required" }, 401);
    }
    c.set("session", session);
    c.set("token", token);
    return next();
  });
  if (site !== undefined) {
    app.use("/api/v1/*", site.gate);
    site.register(app);
  }

  app.get("/api/v1/health", async (c) => {
    let postgres: "ok" | "unavailable" = "ok";
    try {
      await pool.query("SELECT 1");
    } catch {
      postgres = "unavailable";
    }
    return c.json(
      {
        status: postgres === "ok" ? "ok" : "degraded",
        version: SERVER_VERSION,
        persistence: "postgres",
        postgres,
        zenblocks: P1_ZENBLOCKS.map((zb) => zb.name),
      },
      postgres === "ok" ? 200 : 503,
    );
  });

  /* ---- Authentication ---- */
  const loginBody = z.object({ email: z.string().trim().min(3).max(254), password: z.string().min(1).max(1024) }).strict();
  app.post("/api/v1/auth/login", async (c) => {
    try {
      const body = loginBody.parse(await readBody(c));
      const token = await signIn(pool, body.email, body.password, callerFor(c));
      if (token === undefined) {
        return c.json({ error: "Invalid email or password" }, 401);
      }
      if (typeof token !== "string") {
        return c.json({ error: `Too many failed sign-ins. Try again in ${inTime(token.retryAfter)}` }, 429, { "Retry-After": String(token.retryAfter) });
      }
      setCookie(c, SESSION_COOKIE, token, sessionCookieOptions(secure));
      return c.json({ ok: true });
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/auth/logout", async (c) => {
    await logoutSession(pool, c.get("token"), callerFor(c));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/v1/auth/me", async (c) => {
    try {
      const session = c.get("session");
      const memberships = [];
      for (const membership of session.memberships) {
        const authorized = authorizedFor(session, membership);
        const companyName = await authorizedRead(pool, authorized, [...permissionsOf(membership.role)], "any", async (db) =>
          (await getCompany(db, authorized)).name,
        );
        memberships.push({
          tenantId: membership.tenantId,
          companyId: membership.companyId,
          companyName,
          role: membership.role,
          permissions: [...permissionsOf(membership.role)],
        });
      }
      const resetNotices = (await listOwnResets(pool, c.get("token"))).filter((reset) => !reset.confirmed);
      return c.json({ user: { id: session.userId, email: session.email }, memberships, resetNotices });
    } catch (err) {
      return failed(c, err);
    }
  });

  const passwordChangeBody = z.object({ currentPassword: z.string().min(1).max(1024), newPassword: z.string().min(1).max(1024), endpoint: anyEndpoint.optional() }).strict();
  app.post("/api/v1/auth/password", async (c) => {
    try {
      const body = passwordChangeBody.parse(await readBody(c));
      assertNewPassword(body.newPassword);
      const session = c.get("session");
      const outcome = await changeOwnPassword(pool, c.get("token"), session.email, body.currentPassword, body.newPassword, callerFor(c), body.endpoint);
      if (outcome === "signed_out") {
        deleteCookie(c, SESSION_COOKIE, { path: "/" });
        return c.json({ error: "Sign in required" }, 401);
      }
      if (outcome === "wrong") {
        return c.json({ error: "Current password is incorrect" }, 403);
      }
      return c.json({ ok: true });
    } catch (err) {
      return failed(c, err);
    }
  });

  /** Resets of the reader's own password that somebody else made. Confirming stops the notice and never shortens the list. */
  app.get("/api/v1/auth/resets", async (c) => c.json({ resets: await listOwnResets(pool, c.get("token")) }));

  const eventId = z.string().regex(/^[1-9][0-9]{0,17}$/);
  const confirmBody = z.object({ upTo: eventId }).strict();
  app.post("/api/v1/auth/resets/confirm", async (c) => {
    await confirmOwnResets(pool, c.get("token"), confirmBody.parse(await readBody(c)).upTo);
    return c.json({ ok: true });
  });

  /* ---- One-time links. Tokens travel in the body, never in a URL path or query. ---- */
  const linkToken = z.string().min(1).max(128);
  const inspectBody = z.object({ token: linkToken }).strict();
  const acceptBody = z.object({ token: linkToken, password: z.string().min(1).max(1024).optional() }).strict();
  const resetBody = z.object({ token: linkToken, password: z.string().min(1).max(1024) }).strict();

  app.post("/api/v1/auth/invitations/inspect", async (c) => {
    try {
      const body = inspectBody.parse(await readBody(c));
      const info = await inspectInvitation(pool, body.token);
      return info === undefined ? c.json({ error: INVALID_LINK }, 404) : c.json(info);
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/auth/invitations/accept", async (c) => {
    try {
      const body = acceptBody.parse(await readBody(c));
      const info = await inspectInvitation(pool, body.token);
      if (info === undefined) {
        return c.json({ error: INVALID_LINK }, 404);
      }
      if (info.hasAccount) {
        const session = getCookie(c, SESSION_COOKIE);
        const accepted = session !== undefined && (await acceptAsSignedIn(pool, session, body.token, callerFor(c)));
        return accepted ? c.json({ ok: true }) : c.json({ error: `Sign in as ${info.email} to accept` }, 401);
      }
      assertNewPassword(body.password);
      const token = await acceptAsNewUser(pool, body.token, body.password, callerFor(c));
      if (token === undefined) {
        return c.json({ error: INVALID_LINK }, 404);
      }
      setCookie(c, SESSION_COOKIE, token, sessionCookieOptions(secure));
      return c.json({ ok: true });
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/auth/reset", async (c) => {
    try {
      const body = resetBody.parse(await readBody(c));
      assertNewPassword(body.password);
      const done = await redeemPasswordReset(pool, body.token, body.password, callerFor(c));
      return done ? c.json({ ok: true }) : c.json({ error: INVALID_LINK }, 404);
    } catch (err) {
      return failed(c, err);
    }
  });

  /* ---- Members (owners only; the database enforces the same check) ---- */
  const roleName = z.enum(["owner", "accountant", "sales", "warehouse", "viewer"]);
  const inviteBody = z.object({ email: z.string().trim().min(3).max(254), role: roleName }).strict();
  const memberRole = z.object({ role: roleName.nullable() }).strict();

  /** The web page that redeems a link. The token sits in the fragment, which is never sent to a server. */
  function linkTo(c: AppContext, kind: "invite" | "reset", token: string): string {
    const origin = options.publicOrigin ?? options.allowCorsOrigin ?? new URL(c.req.url).origin;
    return `${origin}/#${kind}=${token}`;
  }

  /** A membership context that may manage members, or the refusal to send back. */
  function memberContext(c: AppContext): AuthorizedContext | Response {
    const ctx = companyContext(c);
    if (ctx instanceof Response) {
      return ctx;
    }
    assertPermitted(ctx, ["members:manage"]);
    return ctx;
  }

  app.get("/api/v1/members", async (c) => {
    try {
      const ctx = memberContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const members = await listMembers(pool, c.get("token"), ctx);
      return c.json({ members, invitations: await listInvitations(pool, c.get("token"), ctx) });
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/invitations", async (c) => {
    try {
      const ctx = memberContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const body = inviteBody.parse(await readBody(c));
      const token = await createInvitation(pool, c.get("token"), ctx, body.email, body.role, callerFor(c));
      return c.json({ link: linkTo(c, "invite", token) }, 201);
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/invitations/:id/revoke", async (c) => {
    try {
      const ctx = memberContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const revoked = await revokeInvitation(pool, c.get("token"), ctx, c.req.param("id"), callerFor(c));
      return revoked ? c.json({ ok: true }) : c.json({ error: "Invitation not found" }, 404);
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/members/:userId/role", async (c) => {
    try {
      const ctx = memberContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const body = memberRole.parse(await readBody(c));
      const { role } = body;
      const changed = await setMemberRole(pool, c.get("token"), ctx, c.req.param("userId"), role, callerFor(c));
      return changed ? c.json({ ok: true }) : c.json({ error: "Member not found" }, 404);
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/members/:userId/reset-link", async (c) => {
    try {
      const ctx = memberContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const token = await createPasswordReset(pool, c.get("token"), ctx, c.req.param("userId"), callerFor(c));
      return token === undefined ? c.json({ error: "Member not found" }, 404) : c.json({ link: linkTo(c, "reset", token) }, 201);
    } catch (err) {
      return failed(c, err);
    }
  });

  /** One page of the company's security events, newest first. */
  const eventsQuery = z.object({ before: eventId.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).strict();
  app.get("/api/v1/security-events", async (c) => {
    try {
      const ctx = memberContext(c);
      return ctx instanceof Response ? ctx : c.json(await listSecurityEvents(pool, c.get("token"), ctx, eventsQuery.parse(c.req.query())));
    } catch (err) {
      return failed(c, err);
    }
  });

  /* ---- Reads ---- */
  const chainParams = z.object({ kind: z.enum(CHAIN_KINDS), id: z.string().min(1).max(200) }).strict();
const trailQuery = z
  .object({ before: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(), show: z.enum(TRAIL_FILTERS).default("all") })
  .strict();
  /** What every page needs. Each page reads the rest for itself (specs/page-loading.spec.md §3). */
  app.get("/api/v1/workspace", (c) =>
    inCompany(c, async (ctx) => {
      const workspace = await authorizedRead(pool, ctx, WORKSPACE_READ_PERMISSIONS, "any", (db) => readWorkspace(db, ctx));
      const role = c.get("session").memberships.find((m) => m.tenantId === ctx.tenantId && m.companyId === ctx.companyId)?.role;
      return c.json(toJsonSafe({ ...workspace, role }));
    }),
  );

  app.get("/api/v1/trial-balance", (c) =>
    inCompany(c, async (ctx) => c.json(toJsonSafe(await authorizedRead(pool, ctx, ["accounting:read"], "all", (db) => readTrialBalance(db, ctx))))),
  );

  app.get("/api/v1/lists/:list", (c) =>
    inCompany(c, async (ctx) => {
      const list = Object.hasOwn(LISTS, c.req.param("list")) ? LISTS[c.req.param("list")] : undefined;
      if (list === undefined) {
        return c.json({ error: "There is no such list" }, 404);
      }
      const query = c.req.query();
      assertNoNul(query);
      return c.json(toJsonSafe(await authorizedRead(pool, ctx, list.permissions, list.needsAll === true ? "all" : "any", (db) => list.run(db, ctx, query))));
    }),
  );

  app.get("/api/v1/records/:kind/:id", (c) =>
    inCompany(c, async (ctx) => {
      const record = Object.hasOwn(RECORDS, c.req.param("kind")) ? RECORDS[c.req.param("kind")] : undefined;
      if (record === undefined) {
        return c.json({ error: "There is no such kind of record" }, 404);
      }
      return c.json(toJsonSafe(await authorizedRead(pool, ctx, record.permissions, "all", (db) => record.run(db, ctx, c.req.param("id")))));
    }),
  );

  /** What a form needs to know about a declared kind of record (specs/declared-records.spec.md §5). */
  app.get("/api/v1/kinds/:kind", (c) =>
    inCompany(c, (ctx) => {
      const kind = KINDS.get(c.req.param("kind"));
      if (kind === undefined) {
        return c.json({ error: "There is no such kind of record" }, 404);
      }
      assertPermitted(ctx, kind.readable, "any");
      return c.json(describeKind(kind, ctx));
    }),
  );

  /** One page of the audit log, newest first. */
  app.get("/api/v1/audit-log", (c) =>
    inCompany(c, async (ctx) => c.json(toJsonSafe(await authorizedRead(pool, ctx, ["accounting:read"], "all", (db) => readAuditLog(db, ctx, c.req.query()))))),
  );

  /** Whether the log's chain holds, checked a batch at a time in one snapshot. */
  app.get("/api/v1/audit-log/check", (c) =>
    inCompany(c, async (ctx) => c.json(await authorizedRead(pool, ctx, ["accounting:read"], "all", (db) => checkAuditChain(db, ctx)))),
  );

  /** The figures and what needs a look, holding only what the reader may see. */
  app.get("/api/v1/brief", async (c) => {
    try {
      const ctx = companyContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const { today } = briefQuery.parse(c.req.query());
      return c.json(toJsonSafe(await authorizedRead(pool, ctx, BRIEF_PERMISSIONS, "any", (db) => readBrief(db, ctx, today))));
    } catch (err) {
      return failed(c, err);
    }
  });

  /** One question from fixed lists. It changes nothing; it is a POST because a question does not fit in an address. */
  app.post("/api/v1/reports", (c) =>
    inCompany(c, async (ctx) => {
      const question = reportQuestion.parse(await readBody(c));
      return c.json(toJsonSafe(await authorizedRead(pool, ctx, ANY_REPORT, "any", (db) => runReport(db, ctx, question))));
    }),
  );

  /** Where a record stands: its order, what moved, what was invoiced and what was paid (specs/record-page.spec.md §3). */
  app.get("/api/v1/records/:kind/:id/chain", (c) =>
    inCompany(c, async (ctx) => {
      const { kind, id } = chainParams.parse(c.req.param());
      return c.json(
        toJsonSafe(
          await authorizedRead(pool, ctx, [CHAIN_PERMISSION[kind]], "all", async (db) => {
            const chain = await readChain(db, ctx, kind, id);
            const records = await chainRecords(db, ctx, kind, id);
            // Only the proposals this person may see: for anyone else the strip is as it would be without them.
            return withProposed(chain, records, await proposalEngine.onRecords(db, ctx, { records }));
          }),
        ),
      );
    }),
  );

  /** The Trail: what happened to the record's chain, newest first (specs/record-page.spec.md §4). */
  app.get("/api/v1/records/:kind/:id/trail", (c) =>
    inCompany(c, async (ctx) => {
      const { kind, id } = chainParams.parse(c.req.param());
      const { before, show } = trailQuery.parse(c.req.query());
      const hash = sessionHash(c.get("token"));
      return c.json(toJsonSafe(await authorizedRead(pool, ctx, [CHAIN_PERMISSION[kind]], "all", (db) => readTrail(db, ctx, { kind, id, before, show, sessionHash: hash }))));
    }),
  );

  app.post("/api/v1/records/:kind/:id/notes", (c) =>
    inCompany(c, async (ctx) => {
      const { kind, id } = chainParams.parse(c.req.param());
      return c.json(await executeCommand(pool, ctx, NOTE_COMMANDS[kind].add, { ...(await readBody(c)), recordId: id }), 201);
    }),
  );

  app.post("/api/v1/records/:kind/:id/notes/:noteId/remove", (c) =>
    inCompany(c, async (ctx) => {
      const { kind, id } = chainParams.parse({ kind: c.req.param("kind"), id: c.req.param("id") });
      return c.json(await executeCommand(pool, ctx, NOTE_COMMANDS[kind].remove, { recordId: id, noteId: c.req.param("noteId") }));
    }),
  );

  app.get("/api/v1/settings/purchasing", async (c) => {
    try {
      const ctx = companyContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      return c.json(await authorizedRead(pool, ctx, ["purchase:read"], "all", (db) => loadPurchaseSettings(db, ctx)));
    } catch (err) {
      return failed(c, err);
    }
  });

  /* ---- Agents (owners only; the database enforces the same check) ---- */
  const agentBody = z.object({ name: z.string().trim().min(1).max(80), permissions: z.array(z.enum(AGENT_PERMISSIONS)).min(1) }).strict();

  app.get("/api/v1/agents", async (c) => {
    try {
      const ctx = memberContext(c);
      return ctx instanceof Response ? ctx : c.json({ agents: await listAgents(pool, c.get("token"), ctx) });
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/agents", async (c) => {
    try {
      const ctx = memberContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const body = agentBody.parse(await readBody(c));
      return c.json(await createAgent(pool, c.get("token"), ctx, body.name, body.permissions, callerFor(c)), 201);
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/agents/:id/revoke", async (c) => {
    try {
      const ctx = memberContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const revoked = await revokeAgent(pool, c.get("token"), ctx, c.req.param("id"), callerFor(c));
      return revoked ? c.json({ ok: true }) : c.json({ error: "Agent not found" }, 404);
    } catch (err) {
      return failed(c, err);
    }
  });

  /* ---- Proposals: an agent submits an action, a person decides (specs/proposals.spec.md) ---- */
  const note = z.string().trim().min(1).max(2_000).optional();
  const submitBody = z
    .object({
      action: z.string().min(1).max(200),
      input: z.record(z.string(), z.unknown()),
      ...submission,
    })
    .strict();
  const approveBody = z.object({ version: z.number().int().min(1) }).strict();
  const rejectBody = z.object({ reason: note }).strict();
  const proposalQuery = z.object({ status: z.enum(["pending", "approved", "rejected", "withdrawn", "expired"]).optional() }).strict();

  /** Runs one proposal operation in the caller's company, with the usual error answers. */
  async function inCompany(c: AppContext, run: (ctx: AuthorizedContext) => Promise<Response> | Response): Promise<Response> {
    try {
      const ctx = companyContext(c);
      return ctx instanceof Response ? ctx : await run(ctx);
    } catch (err) {
      return failed(c, err);
    }
  }

  /** A proposal's detail with what the reader may call the records its preview points to (specs/page-loading.spec.md §3). */
  async function withNames<P extends { readonly preview: { readonly changes: Parameters<typeof readProposalNames>[2] } }>(ctx: AuthorizedContext, proposal: P) {
    return { ...proposal, names: await authorizedRead(pool, ctx, [], "all", (db) => readProposalNames(db, ctx, proposal.preview.changes)) };
  }

  app.get("/api/v1/actions", (c) =>
    inCompany(c, (ctx) =>
      c.json({
        actions: proposalEngine.actionsFor(ctx).map(({ name, title, module, permissions, inputSchema }) => ({ name, title, module, permissions, inputSchema })),
      }),
    ),
  );

  app.get("/api/v1/proposals", (c) =>
    inCompany(c, async (ctx) => c.json(await proposalEngine.list(pool, ctx, proposalQuery.parse(c.req.query()).status))),
  );

  app.get("/api/v1/proposals/:id", (c) =>
    inCompany(c, async (ctx) => {
      const proposal = await proposalEngine.get(pool, ctx, c.req.param("id"));
      // A person reads names for ids; an agent reads them at /mcp, and its answer here stays as it was.
      return c.json(c.get("agent") === undefined ? await withNames(ctx, proposal) : proposal);
    }),
  );

  app.post("/api/v1/proposals", (c) =>
    inCompany(c, async () => {
      const agent = c.get("agent");
      if (agent === undefined) {
        return c.json({ error: "Only an agent can submit a proposal" }, 403);
      }
      const { created, proposal } = await submit(agent, submitBody.parse(await readBody(c)));
      return c.json(proposal, created ? 201 : 200);
    }),
  );

  app.post("/api/v1/proposals/:id/withdraw", (c) =>
    inCompany(c, async (ctx) => {
      await proposalEngine.withdraw(pool, ctx, c.req.param("id"));
      return c.json({ ok: true });
    }),
  );

  app.post("/api/v1/proposals/:id/approve", (c) =>
    inCompany(c, async (ctx) => {
      const { version } = approveBody.parse(await readBody(c));
      const outcome = await proposalEngine.approve(pool, ctx, c.req.param("id"), version);
      return outcome.status === "approved"
        ? c.json(toJsonSafe(outcome))
        : // The person decides again on this new preview, so it carries its names as the first one did.
          c.json({ error: "The result would differ from what you saw. Nothing was saved; check the new preview", proposal: await withNames(ctx, outcome.proposal) }, 409);
    }),
  );

  app.post("/api/v1/proposals/:id/reject", (c) =>
    inCompany(c, async (ctx) => {
      await proposalEngine.reject(pool, ctx, c.req.param("id"), rejectBody.parse(await readBody(c)).reason);
      return c.json({ ok: true });
    }),
  );

  /* ---- Actions: people run a command directly, checked against its declared permissions ---- */
  app.post("/api/v1/actions/:name", (c) =>
    inCompany(c, async (ctx) => c.json(toJsonSafe(await runAction(pool, ctx, c.req.param("name"), await readBody(c))))),
  );

  app.post("/api/v1/settings/purchasing", (c) =>
    inCompany(c, async (ctx) => c.json(toJsonSafe(await executeCommand(pool, ctx, savePurchasingSettings, await readBody(c))))),
  );

  registerPushRoutes(app, { pool, enabled: options.notifier !== undefined, callerFor, readBody, failed, inCompany });

  app.all("/api", (c) => c.json({ error: "API route not found" }, 404));
  app.all("/api/*", (c) => c.json({ error: "API route not found" }, 404));

  if (options.staticDir) {
    registerStaticRoutes(app, options.staticDir);
  }

  return { app };
}
