import { BlockList } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";
import type { OzenoDb } from "@ozeno/kernel/db";
import { addressKey, clientAddress } from "./site/address.js";

/** Who is calling, as far as the connection tells: kept with security events and used by the sign-in limits. */
export interface Caller {
  readonly address: string;
  /** False when everyone outside may look like this one address. The address limit is then off. */
  readonly limited: boolean;
  readonly userAgent: string;
}

// Two lists: a single one reads an IPv4 address as ::ffff:a.b.c.d, which is inside ::/64.
const PRIVATE_IPV4 = new BlockList();
for (const [network, prefix] of [["10.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) {
  PRIVATE_IPV4.addSubnet(network, prefix, "ipv4");
}
const PRIVATE_IPV6 = new BlockList();
for (const [network, prefix] of [["::", 64], ["fc00::", 7], ["fe80::", 10]] as const) {
  PRIVATE_IPV6.addSubnet(network, prefix, "ipv6");
}

/** `key` is what addressKey made of an address: IPv4, or the first 64 bits of IPv6. */
function isPrivate(key: string): boolean {
  return key.includes(":") ? PRIVATE_IPV6.check(key.replace("/64", ""), "ipv6") : key.includes(".") && PRIVATE_IPV4.check(key, "ipv4");
}

/** The address of the connection itself. There is none when the app is called without a socket, as tests do. */
function connectionAddress(c: Context): string | undefined {
  const bindings: unknown = c.env;
  return typeof bindings === "object" && bindings !== null && "incoming" in bindings ? getConnInfo(c).remote.address : undefined;
}

/**
 * The caller's address is the connection's own, or what the configured number of proxies wrote. A private
 * connection with no proxy trusted is most likely Docker's gateway, which stands for everyone outside. An
 * address that cannot be read is limited like any other.
 */
export function callerOf(c: Context, trustedProxies: number): Caller {
  const connection = connectionAddress(c);
  return {
    address: clientAddress(connection, c.req.header("x-forwarded-for"), trustedProxies),
    limited: trustedProxies > 0 || !isPrivate(addressKey(connection)),
    userAgent: (c.req.header("user-agent") ?? "").slice(0, 200),
  };
}

/** What the hash limit counts by: nothing when the address limit is off. */
export const hashAddress = (caller: Caller | undefined): string | undefined => (caller?.limited === true ? caller.address : undefined);

/** Names the caller for the events written in this transaction. */
export async function nameCaller(db: OzenoDb, caller: Caller | undefined): Promise<void> {
  if (caller !== undefined) {
    await db.execute(sql`SELECT set_config('app.caller_address', ${caller.address}, true), set_config('app.caller_agent', ${caller.userAgent}, true)`);
  }
}

/** One short transaction in which the database knows who is calling. */
export async function asCaller<T>(pool: Pool, caller: Caller | undefined, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let lost: Error | undefined;
  try {
    await client.query("BEGIN");
    if (caller !== undefined) {
      await client.query("SELECT set_config('app.caller_address', $1, true), set_config('app.caller_agent', $2, true)", [caller.address, caller.userAgent]);
    }
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch((failure: unknown) => {
      lost = failure instanceof Error ? failure : new Error(String(failure));
    });
    throw error;
  } finally {
    client.release(lost);
  }
}
