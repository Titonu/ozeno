/**
 * @ozeno/server — Hono API over PostgreSQL (AGPLv3)
 *
 * Every route except health and login needs a session cookie. The company is chosen from the
 * signed-in user's memberships, and every command and read declares the permissions it needs.
 * Routes call commands and reads only; none writes SQL.
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { routePath } from "hono/route";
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
import { compileZenblockMcpTools, type CompiledMcpTool, type ZenblockDefinition } from "@ozeno/kernel";
import {
  assertPermitted,
  authorizedRead,
  executeCommand,
  getCompany,
  type AuthorizedContext,
  type CommandDefinition,
  type Role,
} from "@ozeno/kernel/db";
import { acceptAsNewUser, acceptAsSignedIn, changeOwnPassword, createInvitation, createPasswordReset, inspectInvitation, listInvitations, listMembers, loginUser, logoutSession, permissionsOf, redeemPasswordReset, revokeInvitation, sessionUser, setMemberRole, type SessionMembership, type SessionUser } from "./auth.js";
import { advanceOpportunity, billAndPostOrder, invoiceAndPostOrder, receivePurchaseLine, savePurchasingSettings } from "./commands.js";
import { DASHBOARD_READ_PERMISSIONS, readDashboard } from "./dashboard.js";
import { InvalidTextError, mapDomainError } from "./errors.js";
import { logFailure, type Log } from "./log.js";
import { assertNewPassword } from "./password.js";
import { registerStaticRoutes } from "./static.js";

export interface OzenoAppOptions {
  readonly pool: Pool;
  readonly staticDir?: string;
  /** The one cross-origin caller allowed, with credentials (local web dev server). */
  readonly allowCorsOrigin?: string;
  /** The public origin the app is served from, in addition to the request's own origin. */
  readonly publicOrigin?: string;
  /** Defaults to true. False only for plain-HTTP local use (OZENO_INSECURE_COOKIES). */
  readonly secureCookies?: boolean;
  /** Receives one JSON line per unexpected failure. Defaults to stderr. */
  readonly log?: Log;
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

type Variables = { session: SessionUser; token: string; requestId: string };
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

/** The membership named by X-Tenant-Id and X-Company-Id, as an authorized context, or a response. */
function companyContext(c: AppContext): AuthorizedContext | Response {
  const tenantHeader = c.req.header("x-tenant-id");
  const companyHeader = c.req.header("x-company-id");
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
  return authorizedFor(session, membership);
}

function authorizedFor(session: SessionUser, membership: SessionMembership): AuthorizedContext {
  return {
    tenantId: membership.tenantId,
    companyId: membership.companyId,
    actorType: "human",
    actorId: session.userId,
    grantedPermissions: new Map(),
    permissions: permissionsOf(membership.role),
  };
}

function sessionCookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: "Strict" as const, path: "/", maxAge: SESSION_MAX_AGE_SECONDS, secure };
}

export function createOzenoApp(options: OzenoAppOptions): { readonly app: Hono<{ Variables: Variables }> } {
  const app = new Hono<{ Variables: Variables }>();
  const mcpTools: readonly CompiledMcpTool[] = P1_ZENBLOCKS.flatMap((zb) => compileZenblockMcpTools(zb));
  const secure = options.secureCookies !== false;
  const { pool } = options;
  const log: Log = options.log ?? console.error;

  /** The response for an error. Unexpected ones are logged under the request id the caller also gets. */
  function failed(c: AppContext, err: unknown): Response {
    return mapDomainError(c, err, (reported) => {
      const requestId = c.get("requestId");
      // The route pattern, not the path: a path can carry record ids.
      logFailure(log, { requestId, route: `${c.req.method} ${routePath(c)}` }, reported);
      return requestId;
    });
  }

  app.onError((err, c) => failed(c, err));

  app.use("*", async (c, next) => {
    const requestId = randomUUID();
    c.set("requestId", requestId);
    await next();
    c.header("X-Request-Id", requestId);
  });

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

  /* ---- State-changing requests: JSON only, from this origin only ---- */
  app.use("/api/*", async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) {
      return next();
    }
    const trustedOrigins = [new URL(c.req.url).origin, options.publicOrigin, options.allowCorsOrigin].filter(
      (origin): origin is string => origin !== undefined,
    );
    const origin = c.req.header("origin");
    if (!isJsonContentType(c.req.header("content-type")) || origin === undefined || !trustedOrigins.includes(origin)) {
      return c.json({ error: "Request origin or content type refused" }, 403);
    }
    return next();
  });

  app.use("/api/*", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "Request body is larger than 1 MB" }, 413) }));
  app.use("/api/*", async (c, next) => {
    if (new URL(c.req.url).pathname.includes("%00")) {
      throw new InvalidTextError();
    }
    return next();
  });

  /* ---- Every /api/v1 route except health and login needs a session ---- */
  app.use("/api/v1/*", async (c, next) => {
    if (PUBLIC_ROUTES.has(new URL(c.req.url).pathname)) {
      return next();
    }
    const token = getCookie(c, SESSION_COOKIE);
    const session = token === undefined ? undefined : await sessionUser(pool, token);
    if (token !== undefined && session === undefined) {
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
    }
    if (token === undefined || session === undefined) {
      return c.json({ error: "Sign in required" }, 401);
    }
    c.set("session", session);
    c.set("token", token);
    return next();
  });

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
        version: "0.0.1-prealpha",
        persistence: "postgres",
        postgres,
        zenblocks: P1_ZENBLOCKS.map((zb) => zb.name),
        mcpToolCount: mcpTools.length,
      },
      postgres === "ok" ? 200 : 503,
    );
  });

  /* ---- Authentication ---- */
  const loginBody = z.object({ email: z.string().trim().min(3).max(254), password: z.string().min(1).max(1024) }).strict();
  app.post("/api/v1/auth/login", async (c) => {
    try {
      const body = loginBody.parse(await readBody(c));
      const token = await loginUser(pool, body.email, body.password);
      if (token === undefined) {
        return c.json({ error: "Invalid email or password" }, 401);
      }
      setCookie(c, SESSION_COOKIE, token, sessionCookieOptions(secure));
      return c.json({ ok: true });
    } catch (err) {
      return failed(c, err);
    }
  });

  app.post("/api/v1/auth/logout", async (c) => {
    await logoutSession(pool, c.get("token"));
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
      return c.json({ user: { id: session.userId, email: session.email }, memberships });
    } catch (err) {
      return failed(c, err);
    }
  });

  const passwordChangeBody = z.object({ currentPassword: z.string().min(1).max(1024), newPassword: z.string().min(1).max(1024) }).strict();
  app.post("/api/v1/auth/password", async (c) => {
    try {
      const body = passwordChangeBody.parse(await readBody(c));
      assertNewPassword(body.newPassword);
      const session = c.get("session");
      const changed = await changeOwnPassword(pool, c.get("token"), session.email, body.currentPassword, body.newPassword);
      if (!changed) {
        return c.json({ error: "Current password is incorrect" }, 403);
      }
      return c.json({ ok: true });
    } catch (err) {
      return failed(c, err);
    }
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
        const accepted = session !== undefined && (await acceptAsSignedIn(pool, session, body.token));
        return accepted ? c.json({ ok: true }) : c.json({ error: `Sign in as ${info.email} to accept` }, 401);
      }
      assertNewPassword(body.password);
      const token = await acceptAsNewUser(pool, body.token, body.password);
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
      const done = await redeemPasswordReset(pool, body.token, body.password);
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
      const token = await createInvitation(pool, c.get("token"), ctx, body.email, body.role as Role);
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
      const revoked = await revokeInvitation(pool, c.get("token"), ctx, c.req.param("id"));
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
      const role = body.role === null ? null : (body.role as Role);
      const changed = await setMemberRole(pool, c.get("token"), ctx, c.req.param("userId"), role);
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
      const token = await createPasswordReset(pool, c.get("token"), ctx, c.req.param("userId"));
      return token === undefined ? c.json({ error: "Member not found" }, 404) : c.json({ link: linkTo(c, "reset", token) }, 201);
    } catch (err) {
      return failed(c, err);
    }
  });

  /* ---- Reads ---- */
  app.get("/api/v1/mcp/tools", (c) =>
    c.json({
      count: mcpTools.length,
      tools: mcpTools.map((t) => ({ name: t.name, resource: t.resource, requiredAction: t.requiredAction })),
    }),
  );

  app.get("/api/v1/dashboard", async (c) => {
    try {
      const ctx = companyContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const section = await authorizedRead(pool, ctx, DASHBOARD_READ_PERMISSIONS, "any", (db) =>
        readDashboard(db, ctx, mcpTools.length),
      );
      const role = c.get("session").memberships.find((m) => m.tenantId === ctx.tenantId && m.companyId === ctx.companyId)?.role;
      return c.json(toJsonSafe({ ...section, role }));
    } catch (err) {
      return failed(c, err);
    }
  });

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

  /* ---- Actions: each runs one command, checked against its declared permissions ---- */
  async function action<I, R>(c: AppContext, command: CommandDefinition<I, R>, params: Record<string, string>) {
    try {
      const ctx = companyContext(c);
      if (ctx instanceof Response) {
        return ctx;
      }
      const body = await readBody(c);
      const result = await executeCommand(pool, ctx, command, { ...body, ...params });
      return c.json(toJsonSafe(result));
    } catch (err) {
      return failed(c, err);
    }
  }

  app.post("/api/v1/crm/opportunities/:id/advance", (c) => action(c, advanceOpportunity, { opportunityId: c.req.param("id") }));
  app.post("/api/v1/crm/orders/:id/invoice", (c) => action(c, invoiceAndPostOrder, { orderId: c.req.param("id") }));
  app.post("/api/v1/purchase/orders/:id/receive", (c) => action(c, receivePurchaseLine, { orderId: c.req.param("id") }));
  app.post("/api/v1/purchase/orders/:id/bill", (c) => action(c, billAndPostOrder, { orderId: c.req.param("id") }));

  app.post("/api/v1/settings/purchasing", (c) => action(c, savePurchasingSettings, {}));

  app.all("/api", (c) => c.json({ error: "API route not found" }, 404));
  app.all("/api/*", (c) => c.json({ error: "API route not found" }, 404));

  if (options.staticDir) {
    registerStaticRoutes(app, options.staticDir);
  }

  return { app };
}
