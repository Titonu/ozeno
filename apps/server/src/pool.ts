import { Pool } from "pg";
import { logFailure, type Log } from "./log.js";

/** True when the login is a superuser or has BYPASSRLS, so row-level security would not apply to it. */
export async function bypassesRowSecurity(pool: Pool): Promise<boolean> {
  const identity = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
  const who = identity.rows[0];
  return who === undefined || who.rolsuper || who.rolbypassrls;
}

/**
 * A pool with the limits of specs/hardening.spec.md §5. The one-shot migration does not use it: its
 * statements may take longer.
 */
export function openPool(connectionString: string, max: number, log: Log = console.error): Pool {
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 5_000,
    lock_timeout: 10_000,
    statement_timeout: 30_000,
  });
  // Without a listener, Node ends the process when PostgreSQL drops a connection. The pool replaces an
  // idle one by itself; a query on a busy one fails and is reported by whoever is waiting for it.
  pool.on("error", (error) => logFailure(log, { event: "idle database connection lost" }, error));
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
  });
  return pool;
}
