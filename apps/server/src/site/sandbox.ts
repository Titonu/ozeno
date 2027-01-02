import { createHmac, randomInt } from "node:crypto";
import type { SessionUser } from "../auth.js";
import { CAST_KEYS, type CastKey } from "../demo/cast.js";

/**
 * A sandbox: one demo company for one visitor of the public demo site (specs/demo-site.spec.md §4).
 * Its five accounts share a password that is derived from the site's secret and stored nowhere.
 */

export const SANDBOX_TENANT = "demo";
const COMPANY = /^kr-[a-z0-9]{16}$/;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** The setting is there and unusable. The server and the pool refuse to start with it. */
export class DemoSecretError extends Error {
  constructor() {
    super("OZENO_DEMO_SECRET must be 64 or more hexadecimal characters (32 random bytes)");
    this.name = "DemoSecretError";
  }
}

/** The secret as bytes. Nothing when the setting is unset or empty, which leaves demo mode off. */
export function parseDemoSecret(raw: string | undefined): Buffer | undefined {
  const text = raw?.trim() ?? "";
  if (text.length === 0) {
    return undefined;
  }
  if (!/^(?:[0-9a-f]{2}){32,}$/i.test(text)) {
    throw new DemoSecretError();
  }
  return Buffer.from(text, "hex");
}

/** 16 characters out of 36: a little over 80 bits. */
export function newSandboxCompany(): string {
  return `kr-${Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;
}

export const isSandboxCompany = (tenantId: string, companyId: string): boolean => tenantId === SANDBOX_TENANT && COMPANY.test(companyId);

/** `sari@k7f3q9x2m4t8w1zc.kayuraya.example`: no two sandboxes share an account. */
export const sandboxEmail = (who: CastKey, companyId: string): string => `${who}@${companyId.slice(3)}.kayuraya.example`;

export const sandboxEmails = (companyId: string): Readonly<Record<CastKey, string>> =>
  Object.fromEntries(CAST_KEYS.map((key) => [key, sandboxEmail(key, companyId)])) as Record<CastKey, string>;

export function sandboxPassword(secret: Buffer, companyId: string): string {
  return createHmac("sha256", secret).update(`ozeno-demo/1/${companyId}`).digest("base64url");
}

/**
 * The company of a session that is in a sandbox: exactly one membership, in the demo tenant, in a
 * company named as sandboxes are. The server needs no table to tell.
 */
export function sandboxOf(session: SessionUser | undefined): string | undefined {
  const [only, ...more] = session?.memberships ?? [];
  return only !== undefined && more.length === 0 && isSandboxCompany(only.tenantId, only.companyId) ? only.companyId : undefined;
}
