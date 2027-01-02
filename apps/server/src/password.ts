import { createHash, randomBytes, scrypt as scryptCallback } from "node:crypto";
import { passwordHashes } from "./hash-gate.js";

/** The only scrypt parameters the server will derive with or accept from storage. */
export const PASSWORD_PARAMS = "scrypt:32768:8:3";
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 1024;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const PARAMS_PATTERN = /^scrypt:(\d{1,6}):(\d{1,3}):(\d{1,3})$/;

export class PasswordPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasswordPolicyError";
  }
}

export class UnsupportedPasswordParamsError extends Error {
  constructor() {
    super("Unsupported password hash parameters");
    this.name = "UnsupportedPasswordParamsError";
  }
}

/** Throws unless the password may be set. Login does not apply this: it answers the same for every failure. */
export function assertNewPassword(password: unknown): asserts password is string {
  if (typeof password !== "string") {
    throw new PasswordPolicyError("Password must be text");
  }
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new PasswordPolicyError(`Password must be ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters`);
  }
}

/** Accepts exactly the supported parameter set; anything else (other costs, oversized costs) is refused. */
export function assertSupportedParams(params: string): void {
  const match = PARAMS_PATTERN.exec(params);
  if (match === null || params !== PASSWORD_PARAMS) {
    throw new UnsupportedPasswordParamsError();
  }
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      KEY_BYTES,
      { N: 32768, r: 8, p: 3, maxmem: SCRYPT_MAXMEM },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export interface PasswordRecord {
  readonly salt: Buffer;
  readonly params: string;
  /** Key material passed to the database, which stores only its SHA-256. */
  readonly key: Buffer;
}

/** A fresh salt and key for a policy-checked password. `address` is whose turn it takes, when addresses are limited. */
export async function hashNewPassword(password: string, address?: string): Promise<PasswordRecord> {
  assertNewPassword(password);
  const salt = randomBytes(SALT_BYTES);
  return { salt, params: PASSWORD_PARAMS, key: await passwordHashes.run(address, () => deriveKey(password, salt)) };
}

/** Derives the key for a stored challenge. Refuses any stored parameter set we do not support. */
export async function deriveWithParams(password: string, salt: Buffer, params: string, address?: string): Promise<Buffer> {
  assertSupportedParams(params);
  return passwordHashes.run(address, () => deriveKey(password, salt));
}

export function sha256(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

export function newSessionToken(): { readonly token: string; readonly hash: Buffer } {
  const bytes = randomBytes(32);
  return { token: bytes.toString("base64url"), hash: sha256(bytes) };
}

export function tokenHash(token: string): Buffer | undefined {
  const bytes = Buffer.from(token, "base64url");
  return bytes.length === 32 ? sha256(bytes) : undefined;
}
