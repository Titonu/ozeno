/**
 * @ozeno/server — Hono API over PostgreSQL (AGPLv3)
 *
 * Routes call commands and reads only; no route writes SQL. Invariants: fail-closed X-Tenant-Id /
 * X-Company-Id scope gate, exact string BigInt money on the wire, every write through a module
 * command inside one scoped transaction, and a read-only snapshot for the dashboard.
 */
import type { Pool } from "pg";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import {
  ACCOUNTING_BANK_RECON_ZENBLOCK,
  ACCOUNTING_FX_ZENBLOCK,
  ACCOUNTING_INVOICE_ZENBLOCK,
} from "@ozeno/accounting";
import { CRM_SALES_ZENBLOCK } from "@ozeno/crm";
import { INVENTORY_ZENBLOCK } from "@ozeno/inventory";
import { PURCHASE_ZENBLOCK } from "@ozeno/purchase";
import { compileZenblockMcpTools, type CompiledMcpTool, type SecurityContext, type ZenblockDefinition } from "@ozeno/kernel";
import { executeCommand } from "@ozeno/kernel/db";
import { advanceOpportunity, billAndPostOrder, invoiceAndPostOrder, receivePurchaseLine } from "./commands.js";
import { readDashboard } from "./dashboard.js";
import { mapDomainError } from "./errors.js";
import { registerStaticRoutes } from "./static.js";

export interface OzenoAppOptions {
  readonly pool: Pool;
  readonly staticDir?: string;
  readonly allowCorsOrigin?: string;
}

const P1_ZENBLOCKS: readonly ZenblockDefinition[] = [
  ACCOUNTING_INVOICE_ZENBLOCK,
  ACCOUNTING_BANK_RECON_ZENBLOCK,
  ACCOUNTING_FX_ZENBLOCK,
  CRM_SALES_ZENBLOCK,
  INVENTORY_ZENBLOCK,
  PURCHASE_ZENBLOCK,
];

const SCOPE_ID_REGEX = /^[\x21-\x7E]{1,128}$/;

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

function resolveActorId(c: Context): string {
  const trimmed = c.req.header("x-actor-id")?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : "api-user";
}

function extractRequestContext(c: Context): SecurityContext | Response {
  const tenantId = c.req.header("x-tenant-id");
  const companyId = c.req.header("x-company-id");
  if (tenantId === undefined || companyId === undefined) {
    return c.json({ error: "Missing or blank X-Tenant-Id / X-Company-Id header" }, 400);
  }
  const trimmedTenant = tenantId.trim();
  const trimmedCompany = companyId.trim();
  if (!SCOPE_ID_REGEX.test(trimmedTenant) || !SCOPE_ID_REGEX.test(trimmedCompany)) {
    return c.json({ error: "Invalid X-Tenant-Id / X-Company-Id header (must be 1-128 printable ASCII chars)" }, 400);
  }
  return {
    tenantId: trimmedTenant,
    companyId: trimmedCompany,
    actorType: "human",
    actorId: resolveActorId(c),
    grantedPermissions: new Map(),
  };
}

/** Parsed JSON body as an object; anything else is left to the command's strict schema to reject. */
function objectBody(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

export function createOzenoApp(options: OzenoAppOptions): { readonly app: Hono } {
  const app = new Hono();
  const mcpTools: readonly CompiledMcpTool[] = P1_ZENBLOCKS.flatMap((zb) => compileZenblockMcpTools(zb));

  if (options.allowCorsOrigin) {
    app.use(
      "/api/*",
      cors({
        origin: options.allowCorsOrigin,
        allowMethods: ["GET", "POST", "OPTIONS"],
        allowHeaders: ["Content-Type", "X-Tenant-Id", "X-Company-Id", "X-Actor-Id"],
      }),
    );
  }

  app.get("/api/v1/health", async (c) => {
    let postgres: "ok" | "unavailable" = "ok";
    try {
      await options.pool.query("SELECT 1");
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

  app.get("/api/v1/mcp/tools", (c) =>
    c.json({
      count: mcpTools.length,
      tools: mcpTools.map((t) => ({ name: t.name, resource: t.resource, requiredAction: t.requiredAction })),
    }),
  );

  app.get("/api/v1/dashboard", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }
    try {
      return c.json(toJsonSafe(await readDashboard(options.pool, ctxOrErr, mcpTools.length)));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/v1/crm/opportunities/:id/advance", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }
    try {
      const body = objectBody(await c.req.json());
      const result = await executeCommand(options.pool, ctxOrErr, advanceOpportunity, {
        ...body,
        opportunityId: c.req.param("id"),
      });
      return c.json(toJsonSafe(result));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/v1/crm/orders/:id/invoice", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }
    try {
      const body = objectBody(await c.req.json());
      const result = await executeCommand(options.pool, ctxOrErr, invoiceAndPostOrder, {
        ...body,
        orderId: c.req.param("id"),
      });
      return c.json(toJsonSafe(result));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/v1/purchase/orders/:id/receive", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }
    try {
      const body = objectBody(await c.req.json());
      const result = await executeCommand(options.pool, ctxOrErr, receivePurchaseLine, {
        ...body,
        orderId: c.req.param("id"),
      });
      return c.json(toJsonSafe(result));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/v1/purchase/orders/:id/bill", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }
    try {
      const body = objectBody(await c.req.json());
      const result = await executeCommand(options.pool, ctxOrErr, billAndPostOrder, {
        ...body,
        orderId: c.req.param("id"),
      });
      return c.json(toJsonSafe(result));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.all("/api", (c) => c.json({ error: "API route not found" }, 404));
  app.all("/api/*", (c) => c.json({ error: "API route not found" }, 404));

  if (options.staticDir) {
    registerStaticRoutes(app, options.staticDir);
  }

  return { app };
}
