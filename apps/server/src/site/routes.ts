import type { Context, Hono, MiddlewareHandler } from "hono";
import type { Pool } from "pg";
import { z } from "zod";
import { sqlstateOf, TooManyProposalsError } from "@ozeno/kernel/db";
import { listAgents, type AgentIdentity } from "../agents.js";
import type { AppVariables } from "../app.js";
import { loginUser, logoutSession, sessionUser } from "../auth.js";
import { CAST_KEYS, type CastKey } from "../demo/cast.js";
import { clientAddress } from "./address.js";
import { AtOnce, Counter, kindOf, LIMITS, PERIOD, TooManyAtOnceError, Undecided, type Clock } from "./limits.js";
import { isSandboxCompany, SANDBOX_TENANT, sandboxEmail, sandboxOf, sandboxPassword } from "./sandbox.js";

/**
 * Demo mode (specs/demo-site.spec.md §6, §7, §9): the three demo routes, the routes that are refused,
 * and the limits. It exists only in an installation that sets the demo secret. Without it none of this
 * is registered, and the server answers as it always did.
 */

export interface DemoSiteOptions {
  readonly secret: Buffer;
  /** How many proxies in front may be believed about the caller's address. */
  readonly trustedProxies: number;
  readonly now?: Clock;
  /** Other numbers than the spec's, for tests. */
  readonly limits?: Partial<Record<keyof typeof LIMITS, number>>;
}

type AppContext = Context<{ Variables: AppVariables }>;

/** What the server lends the demo site, so that a session is set and read in one place only. */
export interface DemoSiteHost {
  readonly pool: Pool;
  readonly sessionToken: (c: AppContext) => string | undefined;
  readonly setSession: (c: AppContext, token: string) => void;
  /** True when the request carries a session cookie or an agent's token, known or not. */
  readonly hasCredential: (c: AppContext) => boolean;
  readonly readBody: (c: AppContext) => Promise<Record<string, unknown>>;
  readonly failed: (c: AppContext, error: unknown) => Response;
}

export type McpAround = <T>(agent: AgentIdentity, readOnly: boolean, work: () => Promise<T>) => Promise<T>;

const NOT_IN_DEMO = "Not available in the demo";
const FULL = "This demo company is full. Start a new one";
const SLOW_DOWN = "Too many requests. Try again in a moment";

/** Refused for every caller while demo mode is on (§7). All are `POST`. */
const REFUSED: readonly RegExp[] = [
  /^\/api\/v1\/auth\/login$/,
  /^\/api\/v1\/auth\/password$/,
  /^\/api\/v1\/auth\/reset$/,
  /^\/api\/v1\/auth\/invitations\/(inspect|accept)$/,
  /^\/api\/v1\/invitations$/,
  /^\/api\/v1\/invitations\/[^/]+\/revoke$/,
  /^\/api\/v1\/members\/[^/]+\/(reset-link|role)$/,
];

const person = z.custom<CastKey>((value) => typeof value === "string" && (CAST_KEYS as readonly string[]).includes(value), "Choose one of the five people");
const startBody = z.object({ as: person, fresh: z.boolean().optional() }).strict();
const switchBody = z.object({ as: person }).strict();

/** The address of the connection itself, where the server runs on a socket. */
function connectionAddress(c: Context): string | undefined {
  const env: unknown = c.env;
  if (typeof env !== "object" || env === null || !("incoming" in env)) {
    return undefined;
  }
  const incoming: unknown = env.incoming;
  if (typeof incoming !== "object" || incoming === null || !("socket" in incoming)) {
    return undefined;
  }
  const socket: unknown = incoming.socket;
  return typeof socket === "object" && socket !== null && "remoteAddress" in socket && typeof socket.remoteAddress === "string" ? socket.remoteAddress : undefined;
}

export function createDemoSite(options: DemoSiteOptions, host: DemoSiteHost) {
  const { pool } = host;
  const now: Clock = options.now ?? Date.now;
  const limits = { ...LIMITS, ...options.limits };
  const perAddress = (limit: number, period: number) => new Counter(limit, period, limits.addresses, now);
  const perSandbox = (limit: number, period: number) => new Counter(limit, period, limits.sandboxes, now);
  const claimsHour = perAddress(limits.claimsPerHour, PERIOD.hour);
  const claimsDay = perAddress(limits.claimsPerDay, PERIOD.day);
  const startTries = perAddress(limits.startTriesPerMinute, PERIOD.minute);
  const unknownCredentials = perAddress(limits.unknownCredentialsPerMinute, PERIOD.minute);
  const credentials = new Undecided(unknownCredentials);
  /** For each request in hand that came with a cookie or a token: says that it is a known one. */
  const known = new WeakMap<Request, () => void>();
  const switches = perSandbox(limits.switchesPerHour, PERIOD.hour);
  const writes = perSandbox(limits.writesInAll, PERIOD.forGood);
  const reads = perSandbox(limits.readsPerMinute, PERIOD.minute);
  const atOnce = new AtOnce(limits.atOnce, limits.waiting, limits.waitMs);
  /** One new agent at a time in a sandbox, so that two requests at once cannot both be the third. */
  const newAgent = new AtOnce(1, limits.waiting, limits.waitMs);

  const addressOf = (c: Context): string => clientAddress(connectionAddress(c), c.req.header("x-forwarded-for"), options.trustedProxies);
  const slowDown = (c: Context, seconds: number, error = SLOW_DOWN): Response => c.json({ error }, 429, { "Retry-After": String(seconds) });

  /**
   * Before anything else. An address that sent too many cookies or tokens the server does not know is
   * refused for the rest of the minute, before the database is asked.
   */
  const guard: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
    const guarded = c.req.path.startsWith("/api/") || c.req.path === "/mcp";
    const address = guarded ? addressOf(c) : "";
    if (!guarded) {
      await next();
    } else if (!unknownCredentials.allows(address)) {
      c.res = slowDown(c, unknownCredentials.retryAfter(address));
    } else if (!host.hasCredential(c)) {
      await next();
    } else {
      const decide = await credentials.enter(address);
      if (decide === undefined) {
        c.res = slowDown(c, unknownCredentials.retryAfter(address));
      } else {
        known.set(c.req.raw, () => decide(false));
        try {
          await next();
        } finally {
          decide(c.res.status === 401);
        }
      }
    }
    c.res.headers.set("X-Robots-Tag", "noindex");
  };

  /** Counts one request of a sandbox. Answers the words of the refusal, or nothing when it may go on. */
  function counted(sandbox: string, write: boolean): { readonly error: string; readonly retryAfter?: number } | undefined {
    if (write) {
      return writes.take(sandbox) ? undefined : { error: FULL };
    }
    return reads.take(sandbox) ? undefined : { error: SLOW_DOWN, retryAfter: reads.retryAfter(sandbox) };
  }

  async function activeAgents(c: AppContext, sandbox: string): Promise<number> {
    const token = c.get("token");
    try {
      return (await listAgents(pool, token, { tenantId: SANDBOX_TENANT, companyId: sandbox })).filter((agent) => agent.status === "active").length;
    } catch (error) {
      // Not an owner: the route itself refuses, in its own words.
      if (sqlstateOf(error) === "42501") {
        return 0;
      }
      throw error;
    }
  }

  const sandboxOfAgent = (agent: AgentIdentity): string | undefined => (isSandboxCompany(agent.context.tenantId, agent.context.companyId) ? agent.context.companyId : undefined);

  /**
   * For what an agent sends that is neither a tool call nor one of its routes: listing the tools,
   * connecting, a route it may not use. Each counts as a read. Answers the refusal, or nothing.
   */
  function countAgentRead(c: AppContext, agent: AgentIdentity): Response | undefined {
    known.get(c.req.raw)?.();
    const sandbox = sandboxOfAgent(agent);
    const refusal = sandbox === undefined ? undefined : counted(sandbox, false);
    return refusal === undefined ? undefined : slowDown(c, refusal.retryAfter ?? 1, refusal.error);
  }

  /** The same for a request on `/mcp`. A tool call is left to `aroundMcp`, which answers in words. */
  async function countMcp(c: AppContext, agent: AgentIdentity): Promise<Response | undefined> {
    known.get(c.req.raw)?.();
    const body: unknown = c.req.method === "POST" ? await c.req.raw.clone().json().catch(() => undefined) : undefined;
    const isCall = typeof body === "object" && body !== null && "method" in body && body.method === "tools/call";
    return isCall ? undefined : countAgentRead(c, agent);
  }

  /** After the session is known: the refused routes, then the limits of the caller's sandbox. */
  const gate: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
    const { method, path } = c.req;
    if (c.get("session") !== undefined || c.get("agent") !== undefined) {
      known.get(c.req.raw)?.();
    }
    if (method === "POST" && REFUSED.some((pattern) => pattern.test(path))) {
      return c.json({ error: NOT_IN_DEMO }, 403);
    }
    const agent = c.get("agent");
    const sandbox = agent === undefined ? sandboxOf(c.get("session")) : sandboxOfAgent(agent);
    const kind = kindOf(method, path);
    if (sandbox === undefined || kind === "neither") {
      return next();
    }
    const refusal = counted(sandbox, kind === "write");
    if (refusal !== undefined) {
      // `full` tells the web app to offer a new company. Waiting would not help.
      return refusal.retryAfter === undefined ? c.json({ error: refusal.error, full: true }, 429) : slowDown(c, refusal.retryAfter);
    }
    try {
      if (method === "POST" && path === "/api/v1/agents") {
        return await newAgent.run(sandbox, async () => {
          if ((await activeAgents(c, sandbox)) >= limits.agents) {
            return c.json({ error: `A demo company has ${limits.agents} agents at most. Revoke one first` }, 403);
          }
          return atOnce.run(sandbox, () => next());
        });
      }
      return await atOnce.run(sandbox, () => next());
    } catch (error) {
      if (error instanceof TooManyAtOnceError) {
        return slowDown(c, 5);
      }
      throw error;
    }
  };

  /** The same limits for a tool call on `/mcp`, answered as the limit per agent is: in words. */
  const aroundMcp: McpAround = async (agent, readOnly, work) => {
    const sandbox = sandboxOfAgent(agent);
    if (sandbox === undefined) {
      return work();
    }
    const refusal = counted(sandbox, !readOnly);
    if (refusal !== undefined) {
      throw new TooManyProposalsError(refusal.error);
    }
    try {
      return await atOnce.run(sandbox, work);
    } catch (error) {
      throw error instanceof TooManyAtOnceError ? new TooManyProposalsError(error.message) : error;
    }
  };

  const signIn = (sandbox: string, as: CastKey): Promise<string | undefined> => loginUser(pool, sandboxEmail(as, sandbox), sandboxPassword(options.secret, sandbox));

  /** Signs in as another person of the same sandbox first, and ends the old session only when that worked. */
  async function switchPerson(c: AppContext, sandbox: string, as: CastKey, oldToken: string): Promise<Response> {
    if (!switches.take(sandbox)) {
      return slowDown(c, switches.retryAfter(sandbox));
    }
    const token = await signIn(sandbox, as);
    if (token === undefined) {
      return c.json({ error: "Could not switch person. You are still signed in as before" }, 503);
    }
    // The cookie comes last: an error after it would hand out the new session and say that nothing changed.
    await logoutSession(pool, oldToken);
    host.setSession(c, token);
    return c.json({ ok: true, as });
  }

  function register(app: Hono<{ Variables: AppVariables }>): void {
    app.get("/api/v1/demo", (c) => {
      const today = new Date(now());
      return c.json({ resetsAt: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1)).toISOString() });
    });

    app.post("/api/v1/demo/start", async (c) => {
      try {
        const address = addressOf(c);
        if (!startTries.count(address)) {
          return slowDown(c, startTries.retryAfter(address));
        }
        const body = startBody.parse(await host.readBody(c));
        const oldToken = host.sessionToken(c);
        const current = oldToken === undefined ? undefined : sandboxOf(await sessionUser(pool, oldToken));
        if (current !== undefined && oldToken !== undefined && body.fresh !== true) {
          return await switchPerson(c, current, body.as, oldToken);
        }
        if (!claimsHour.allows(address) || !claimsDay.allows(address)) {
          return slowDown(c, claimsHour.allows(address) ? claimsDay.retryAfter(address) : claimsHour.retryAfter(address), "You have started the demo many times. Try again later");
        }
        // Counted before the database is asked, so that starts sent at the same moment cannot pass together.
        claimsHour.count(address);
        claimsDay.count(address);
        let sandbox: string | undefined;
        try {
          sandbox = (await pool.query<{ id: string | null }>("SELECT ozeno_auth.demo_claim() AS id")).rows[0]?.id ?? undefined;
        } finally {
          if (sandbox === undefined) {
            claimsHour.giveBack(address);
            claimsDay.giveBack(address);
          }
        }
        if (sandbox === undefined) {
          return c.json({ error: "The demo is getting ready. Try again in a moment" }, 503, { "Retry-After": "30" });
        }
        const token = await signIn(sandbox, body.as);
        if (token === undefined) {
          throw new Error("A claimed demo company could not be signed in to. Its secret may have changed since it was built");
        }
        if (oldToken !== undefined) {
          await logoutSession(pool, oldToken);
        }
        host.setSession(c, token);
        return c.json({ ok: true, as: body.as });
      } catch (error) {
        return host.failed(c, error);
      }
    });

    app.post("/api/v1/demo/switch", async (c) => {
      try {
        const sandbox = sandboxOf(c.get("session"));
        if (sandbox === undefined) {
          return c.json({ error: "Only for a demo company" }, 403);
        }
        const body = switchBody.parse(await host.readBody(c));
        return await switchPerson(c, sandbox, body.as, c.get("token"));
      } catch (error) {
        return host.failed(c, error);
      }
    });
  }

  return { publicRoutes: ["/api/v1/demo", "/api/v1/demo/start"] as const, guard, gate, countAgentRead, countMcp, aroundMcp, register };
}

export type DemoSite = ReturnType<typeof createDemoSite>;
