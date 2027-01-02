import process, { env } from "node:process";
import { Pool } from "pg";
import { migrateDatabase } from "@ozeno/kernel/db";

/**
 * One-shot migration: runs as the database owner, sets the application role's password, then exits.
 * The application never receives the owner login.
 */
async function main(): Promise<void> {
  const ownerUrl = env["DATABASE_OWNER_URL"]?.trim();
  const appPassword = env["OZENO_APP_PASSWORD"];
  if (ownerUrl === undefined || ownerUrl.length === 0) {
    throw new Error("DATABASE_OWNER_URL is required (the owner login, used only for migrations)");
  }
  if (appPassword === undefined || appPassword.length === 0) {
    throw new Error("OZENO_APP_PASSWORD is required (the password the application role logs in with)");
  }
  const owner = new Pool({ connectionString: ownerUrl, max: 1 });
  try {
    const result = await migrateDatabase(owner, { appPassword });
    console.log(`Migrations: ${result.applied.length} applied, ${result.skipped.length} already present`);
    if (result.statisticsError !== undefined) {
      console.warn(`The database's statistics could not be refreshed (${result.statisticsError}). PostgreSQL will gather them by itself; until then large lists may open slowly.`);
    }
  } finally {
    await owner.end();
  }
}

main().catch((err: unknown) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
