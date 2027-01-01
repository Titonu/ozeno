import process, { env } from "node:process";
import { serve } from "@hono/node-server";
import { Pool } from "pg";
import { migrateDatabase } from "@ozeno/kernel/db";
import { createOzenoApp } from "./app.js";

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

function fail(message: string): never {
  console.error(`Refusing to start: ${message}`);
  process.exit(1);
}

const port = parsePort(env["PORT"]);
const databaseUrl = env["DATABASE_URL"]?.trim();
const ownerUrl = env["DATABASE_OWNER_URL"]?.trim();
const staticDir = env["STATIC_DIR"]?.trim();
const rawCorsOrigin = env["CORS_ORIGIN"]?.trim();
const allowCorsOrigin =
  rawCorsOrigin && rawCorsOrigin.length > 0
    ? rawCorsOrigin
    : staticDir && staticDir.length > 0
      ? undefined
      : "http://localhost:5173";

async function bootstrap(): Promise<void> {
  if (databaseUrl === undefined || databaseUrl.length === 0) {
    fail("DATABASE_URL is required: the ozeno_app login, e.g. postgresql://ozeno_app:<password>@localhost:5432/ozeno");
  }
  const appUrl = new URL(databaseUrl);
  const appPassword = appUrl.password.length > 0 ? decodeURIComponent(appUrl.password) : undefined;

  if (ownerUrl !== undefined && ownerUrl.length > 0) {
    const owner = new Pool({ connectionString: ownerUrl, max: 1 });
    try {
      const result = await migrateDatabase(owner, appPassword === undefined ? {} : { appPassword });
      console.log(`Migrations: ${result.applied.length} applied, ${result.skipped.length} already present`);
    } finally {
      await owner.end();
    }
  }

  const pool = new Pool({ connectionString: databaseUrl, max: 10 });
  const identity = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean; migrated: boolean }>(
    `SELECT r.rolsuper, r.rolbypassrls, to_regclass('ozeno.schema_migrations') IS NOT NULL AS migrated
       FROM pg_roles r WHERE r.rolname = current_user`,
  );
  const who = identity.rows[0];
  if (who === undefined) {
    await pool.end();
    fail("could not read the database role of DATABASE_URL");
  }
  if (who.rolsuper || who.rolbypassrls) {
    await pool.end();
    fail("DATABASE_URL logs in as a superuser or a role with BYPASSRLS; row-level security would not apply");
  }
  if (!who.migrated) {
    await pool.end();
    fail("the database has no Ozeno schema; set DATABASE_OWNER_URL once to run migrations");
  }

  const { app } = createOzenoApp({
    pool,
    ...(staticDir && staticDir.length > 0 ? { staticDir } : {}),
    ...(allowCorsOrigin !== undefined ? { allowCorsOrigin } : {}),
  });

  const server = serve({ fetch: app.fetch, port }, (info) => {
    console.log(`Ozeno API server listening on http://localhost:${info.port} (persistence: postgres)`);
  });

  const shutdown = async () => {
    server.close();
    await pool.end();
    process.exit(0);
  };
  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });
}

void bootstrap().catch((err: unknown) => {
  console.error("Failed to start Ozeno server:", err);
  process.exit(1);
});
