import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Pool } from "pg";
import { PermissionDeniedError } from "../src/index.js";
import { assertPermitted, authorizedRead, defineCommand, executeCommand, type AuthorizedContext, type Permission } from "../src/db/index.js";

function contextWith(...granted: Permission[]): AuthorizedContext {
  return {
    tenantId: "tenant-a",
    companyId: "company-a",
    actorType: "human",
    actorId: "user-1",
    grantedPermissions: new Map(),
    permissions: new Set(granted),
  };
}

/** Any attempt to use the database fails the test: a refused command must not reach it. */
const forbiddenPool = {
  connect: () => {
    throw new Error("database touched before the permission check");
  },
} as unknown as Pool;

describe("defineCommand requires declared permissions", () => {
  it("refuses a command that declares no permission", () => {
    expect(() =>
      defineCommand({ name: "open", permissions: [], input: z.object({}), run: async () => undefined }),
    ).toThrow(/at least one permission/);
  });
});

describe("executeCommand is default deny and runs before any database work", () => {
  it("refuses a missing permission with PermissionDeniedError without validating input or connecting", async () => {
    let validated = false;
    const command = defineCommand({
      name: "advance",
      permissions: ["crm:write"],
      input: z.object({}).refine(() => {
        validated = true;
        return true;
      }),
      run: async () => "ran",
    });
    await expect(executeCommand(forbiddenPool, contextWith("crm:read"), command, {})).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(validated).toBe(false);
  });

  it("requires every permission a composite command lists", async () => {
    const command = defineCommand({
      name: "bill",
      permissions: ["purchase:write", "accounting:write"],
      input: z.object({}),
      run: async () => "ran",
    });
    await expect(executeCommand(forbiddenPool, contextWith("purchase:write"), command, {})).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("authorized reads", () => {
  it("refuses a read before the snapshot opens when no listed permission is held", async () => {
    await expect(
      authorizedRead(forbiddenPool, contextWith("inventory:write"), ["crm:read", "accounting:read"], "any", async () => "read"),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it("with mode 'any' one held permission is enough, and 'all' needs every one", () => {
    expect(() => assertPermitted(contextWith("crm:read"), ["crm:read", "accounting:read"], "any")).not.toThrow();
    expect(() => assertPermitted(contextWith("crm:read"), ["crm:read", "accounting:read"], "all")).toThrow(PermissionDeniedError);
  });
});
