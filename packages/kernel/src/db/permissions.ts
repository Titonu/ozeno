/**
 * Fixed company roles (specs/identity.spec.md §3). Default deny: a permission a role does not
 * list here is refused.
 */

import type { SecurityContext } from "../index.js";

export const PERMISSIONS = [
  "crm:read",
  "crm:write",
  /** Turn a confirmed sales order into a posted customer invoice. */
  "crm:invoice",
  "accounting:read",
  "accounting:write",
  "accounting:close_period",
  "purchase:read",
  "purchase:write",
  "purchase:receive",
  "inventory:read",
  "inventory:write",
  "members:manage",
  /** Change company controls, such as the limits a vendor bill is checked against. Owners only. */
  "company:configure",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export type Role = "owner" | "accountant" | "sales" | "warehouse" | "viewer";

export const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = Object.freeze({
  owner: new Set<Permission>(PERMISSIONS),
  accountant: new Set<Permission>([
    "accounting:read",
    "accounting:write",
    "accounting:close_period",
    "purchase:read",
    "purchase:write",
    "purchase:receive",
    "crm:read",
    "crm:invoice",
    "inventory:read",
  ]),
  sales: new Set<Permission>(["crm:read", "crm:write", "crm:invoice", "inventory:read"]),
  warehouse: new Set<Permission>(["inventory:read", "inventory:write", "purchase:read", "purchase:receive"]),
  viewer: new Set<Permission>(["crm:read", "accounting:read", "purchase:read", "inventory:read"]),
});

export function isRole(value: string): value is Role {
  return Object.hasOwn(ROLE_PERMISSIONS, value);
}

export interface AuthorizedContext extends SecurityContext {
  readonly permissions: ReadonlySet<Permission>;
}
