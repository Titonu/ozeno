import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assertNewPassword,
  assertSupportedParams,
  deriveWithParams,
  hashNewPassword,
  newSessionToken,
  PASSWORD_PARAMS,
  PasswordPolicyError,
  tokenHash,
  UnsupportedPasswordParamsError,
} from "../src/password.js";

describe("password policy: 12 to 1024 characters for every password that is set", () => {
  it("refuses short, long and non-text passwords and accepts the boundaries", () => {
    expect(() => assertNewPassword("x".repeat(11))).toThrow(PasswordPolicyError);
    expect(() => assertNewPassword("x".repeat(1025))).toThrow(PasswordPolicyError);
    expect(() => assertNewPassword(12345678901234)).toThrow(PasswordPolicyError);
    expect(() => assertNewPassword("x".repeat(12))).not.toThrow();
    expect(() => assertNewPassword("x".repeat(1024))).not.toThrow();
  });
});

describe("scrypt parameters are exactly the supported set", () => {
  it("accepts the stored parameter set and refuses every other cost, including oversized ones", () => {
    expect(() => assertSupportedParams(PASSWORD_PARAMS)).not.toThrow();
    for (const params of ["scrypt:16384:8:1", "scrypt:65536:8:3", "scrypt:32768:16:3", "scrypt:999999999:8:3", "argon2id:1:1:1", "scrypt:32768:8:3 "]) {
      expect(() => assertSupportedParams(params), params).toThrow(UnsupportedPasswordParamsError);
    }
  });

  it("refuses to derive a key from an unsupported stored parameter set", async () => {
    await expect(deriveWithParams("correct horse battery", randomBytes(16), "scrypt:65536:8:3")).rejects.toBeInstanceOf(UnsupportedPasswordParamsError);
  });
});

describe("hashing produces a 16-byte salt and a 32-byte key, and the same password derives the same key", () => {
  it("stores the supported parameter set with a fresh salt each time", async () => {
    const first = await hashNewPassword("correct horse battery");
    const second = await hashNewPassword("correct horse battery");
    expect(first.params).toBe(PASSWORD_PARAMS);
    expect(first.salt.length).toBe(16);
    expect(first.key.length).toBe(32);
    expect(first.salt.equals(second.salt)).toBe(false);
    const rederived = await deriveWithParams("correct horse battery", first.salt, first.params);
    expect(rederived.equals(first.key)).toBe(true);
  }, 60_000);
});

describe("session tokens: 256 random bits, stored only as a hash", () => {
  it("generates a base64url token whose hash round-trips, and refuses a token of the wrong length", () => {
    const { token, hash } = newSessionToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(tokenHash(token)?.equals(hash)).toBe(true);
    expect(tokenHash("short")).toBeUndefined();
  });
});
