import process, { env } from "node:process";
import { pendingMigrations } from "@ozeno/kernel/db";
import { createOzenoApp } from "./app.js";
import { HostSettingError, parseAllowedHosts, parsePublicOrigin } from "./hosts.js";
import { httpServer } from "./listen.js";
import { bypassesRowSecurity, openPool } from "./pool.js";
import { createNotifier } from "./push/notifier.js";
import { pushContact, PushSettingError } from "./push/settings.js";
import { DemoSecretError, parseDemoSecret } from "./site/sandbox.js";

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
const secureCookies = env["OZENO_INSECURE_COOKIES"] !== "true";
const staticDir = env["STATIC_DIR"]?.trim();
const trustedProxies = env["OZENO_TRUSTED_PROXIES"]?.trim() || "0";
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
  const pool = openPool(databaseUrl, 10);
  if (await bypassesRowSecurity(pool)) {
    await pool.end();
    fail("DATABASE_URL logs in as a superuser or a role with BYPASSRLS; row-level security would not apply");
  }
  if ((await pendingMigrations(pool)).length > 0) {
    await pool.end();
    fail("the schema is missing or behind; run the one-shot migration first (see README)");
  }

  // Demo mode, for the public demo site only. Unset or empty, none of it exists.
  let demoSecret: Buffer | undefined;
  try {
    demoSecret = parseDemoSecret(env["OZENO_DEMO_SECRET"]);
  } catch (error) {
    await pool.end();
    fail(error instanceof DemoSecretError ? error.message : "OZENO_DEMO_SECRET could not be read");
  }
  if (!/^[0-9]$/.test(trustedProxies)) {
    await pool.end();
    fail("OZENO_TRUSTED_PROXIES must be a number from 0 to 9: how many proxies in front may be believed about the caller's address");
  }
  let publicOrigin: string | undefined;
  let allowedHosts: readonly string[] = [];
  try {
    publicOrigin = parsePublicOrigin(env["OZENO_PUBLIC_ORIGIN"]);
    allowedHosts = parseAllowedHosts(env["OZENO_ALLOWED_HOSTS"]);
  } catch (error) {
    await pool.end();
    fail(error instanceof HostSettingError ? error.message : "OZENO_PUBLIC_ORIGIN or OZENO_ALLOWED_HOSTS could not be read");
  }
  if (publicOrigin === undefined) {
    console.warn(`OZENO_PUBLIC_ORIGIN is not set: Ozeno answers under any host name${allowedHosts.length === 0 ? "" : ", and OZENO_ALLOWED_HOSTS has no effect"}. Set it to the address people open`);
  }
  const proxies = Number.parseInt(trustedProxies, 10);
  if (proxies === 0) {
    console.log("OZENO_TRUSTED_PROXIES is 0: sign-ins that reach the server from a private address, as they do through Docker or a proxy, have no limit per address");
  }
  if (demoSecret !== undefined) {
    console.log("Demo mode is on: password sign-in, invitations and reset links are refused, and each visitor gets a demo company of their own");
  }

  let contact: string | undefined;
  try {
    contact = pushContact(env["OZENO_PUSH"], env["OZENO_PUSH_CONTACT"], publicOrigin);
  } catch (error) {
    await pool.end();
    fail(error instanceof PushSettingError ? error.message : "OZENO_PUSH or OZENO_PUSH_CONTACT could not be read");
  }
  // Nobody can sign in to the demo site again tomorrow, so there is nobody to tell.
  const notifier = contact === undefined || demoSecret !== undefined ? undefined : createNotifier({ pool, contact, log: console.error });
  console.log(notifier === undefined ? "Notifications are off" : "Notifications are on: proposals are announced through the push services of people's browsers");

  const { app } = createOzenoApp({
    pool,
    secureCookies,
    trustedProxies: proxies,
    ...(notifier === undefined ? {} : { notifier }),
    ...(demoSecret === undefined ? {} : { demo: { secret: demoSecret, trustedProxies: proxies } }),
    ...(staticDir && staticDir.length > 0 ? { staticDir } : {}),
    ...(allowCorsOrigin !== undefined ? { allowCorsOrigin } : {}),
    ...(publicOrigin === undefined ? {} : { publicOrigin, allowedHosts }),
  });

  const server = httpServer(app.fetch, publicOrigin).listen(port, () => {
    console.log(`Ozeno API server listening on http://localhost:${port} (persistence: postgres)`);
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
