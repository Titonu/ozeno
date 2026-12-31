import process, { env } from "node:process";
import { serve } from "@hono/node-server";
import { Pool } from "pg";
import {
  createOzenoApp,
  createSeededWorkspaceState,
  initServerPgSchema,
  PgWorkspaceStore,
} from "./index.js";

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) {
    return 4000;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return 4000;
  }
  return parsed;
}

const port = parsePort(env["PORT"]);
const databaseUrl = env["DATABASE_URL"]?.trim();
const staticDir = env["STATIC_DIR"]?.trim();
const rawCorsOrigin = env["CORS_ORIGIN"]?.trim();
const allowCorsOrigin =
  rawCorsOrigin && rawCorsOrigin.length > 0
    ? rawCorsOrigin
    : staticDir && staticDir.length > 0
      ? undefined
      : "http://localhost:5173";
const allowAutopilot = env["ALLOW_AUTOPILOT"] === "true";
const seedDemoWorkspace = env["SEED_DEMO_WORKSPACE"] !== "false";

async function bootstrap(): Promise<void> {
  let pool: Pool | undefined;
  let store: PgWorkspaceStore | undefined;

  if (databaseUrl && databaseUrl.length > 0) {
    pool = new Pool({ connectionString: databaseUrl });
    await initServerPgSchema(pool);
    store = new PgWorkspaceStore(pool);

    if (seedDemoWorkspace) {
      await store.seedIfMissing(
        {
          tenantId: "tenant-demo",
          companyId: "company-hq",
          actorType: "human",
          actorId: "system-seed",
          grantedPermissions: new Map(),
        },
        (tenantId, companyId) => createSeededWorkspaceState(tenantId, companyId),
      );
    }
  }

  const { app } = createOzenoApp({
    ...(store ? { store } : {}),
    ...(staticDir && staticDir.length > 0 ? { staticDir } : {}),
    ...(allowCorsOrigin !== undefined ? { allowCorsOrigin } : {}),
    allowAutopilot,
  });

  const server = serve({ fetch: app.fetch, port }, (info) => {
    const mode = store ? "postgres" : "memory";
    console.log(
      `Ozeno API server listening on http://localhost:${info.port} (persistence: ${mode})`,
    );
  });

  if (pool) {
    const activePool = pool;
    const shutdown = async () => {
      server.close();
      await activePool.end();
      process.exit(0);
    };
    process.once("SIGINT", () => {
      void shutdown();
    });
    process.once("SIGTERM", () => {
      void shutdown();
    });
  }
}

void bootstrap().catch((err: unknown) => {
  console.error("Failed to start Ozeno server:", err);
  process.exit(1);
});
