import type { Pool, PoolClient } from "pg";
import { sessionHash, type Scope } from "../auth.js";
import { asCaller, type Caller } from "../caller.js";
import { newKeyPair, type DeviceKeys, type KeyPair } from "./message.js";

/** The functions of migration 0021. The application login has no other way to a device or the key. */

export interface Device {
  readonly id: string;
  readonly name: string;
  readonly addedAt: string;
}

/** This browser's row for the company, when it is on, and the person's other devices for it. */
export interface DeviceStatus {
  readonly thisDevice: string | null;
  readonly others: readonly Device[];
}

/** Also confirms this browser, for every company it is on for. */
export function deviceStatus(pool: Pool, token: string, scope: Scope, endpoint: string | undefined, caller: Caller): Promise<DeviceStatus> {
  const hash = sessionHash(token);
  return asCaller(pool, caller, async (client) => {
    const own =
      endpoint === undefined
        ? []
        : (await client.query<{ id: string; tenant_id: string; company_id: string }>("SELECT id, tenant_id, company_id FROM ozeno_auth.push_confirm($1, $2)", [hash, endpoint])).rows;
    const thisDevice = own.find((row) => row.tenant_id === scope.tenantId && row.company_id === scope.companyId)?.id ?? null;
    const { rows } = await client.query<{ id: string; name: string; added_at: Date }>("SELECT id, name, added_at FROM ozeno_auth.push_devices($1, $2, $3)", [hash, scope.tenantId, scope.companyId]);
    return { thisDevice, others: rows.filter(({ id }) => id !== thisDevice).map(({ id, name, added_at }) => ({ id, name, addedAt: added_at.toISOString() })) };
  });
}

export interface NewDevice extends DeviceKeys {
  readonly endpoint: string;
  readonly name: string;
}

/** False when the person has 10 devices for this company already. */
export async function addDevice(pool: Pool, token: string, scope: Scope, device: NewDevice, caller: Caller): Promise<boolean> {
  const hash = sessionHash(token);
  const { rows } = await asCaller(pool, caller, (client) =>
    client.query<{ outcome: string }>("SELECT ozeno_auth.push_subscribe($1, $2, $3, $4, $5, $6, $7) AS outcome", [hash, scope.tenantId, scope.companyId, device.endpoint, device.p256dh, device.auth, device.name]),
  );
  return rows[0]?.outcome === "on";
}

/** False when it is not one of the caller's own. */
export async function removeDevice(pool: Pool, token: string, id: string, caller: Caller): Promise<boolean> {
  const hash = sessionHash(token);
  const { rows } = await asCaller(pool, caller, (client) => client.query<{ ok: boolean }>("SELECT ozeno_auth.push_unsubscribe($1, $2) AS ok", [hash, id]));
  return rows[0]?.ok === true;
}

export async function signOutDevice(pool: Pool, token: string, endpoint: string, caller: Caller): Promise<void> {
  const hash = sessionHash(token);
  await asCaller(pool, caller, (client) => client.query("SELECT ozeno_auth.push_sign_out($1, $2)", [hash, endpoint]));
}

/** The install's key pair, made when there is none. Read each time, so that `admin reset-push` counts at once. */
export async function installKey(db: Pool | PoolClient): Promise<KeyPair> {
  const ask = async (offer?: KeyPair): Promise<KeyPair | undefined> => {
    const { rows } = await db.query<{ public_key: Buffer; private_key: Buffer }>("SELECT public_key, private_key FROM ozeno_auth.push_key($1, $2)", [offer?.publicKey ?? null, offer?.privateKey ?? null]);
    return rows[0] === undefined ? undefined : { publicKey: rows[0].public_key, privateKey: rows[0].private_key };
  };
  const key = (await ask()) ?? (await ask(newKeyPair()));
  if (key === undefined) {
    throw new Error("The key for notifications was not stored");
  }
  return key;
}
