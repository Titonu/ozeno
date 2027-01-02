import type { Role } from "@ozeno/kernel/db";

/** The people of PT Kayu Raya: one account for each role (specs/demo-company.spec.md §2). All invented. */
export const CAST = {
  sari: { name: "Sari Wijaya", email: "sari@kayuraya.example", role: "owner" },
  budi: { name: "Budi Santoso", email: "budi@kayuraya.example", role: "accountant" },
  dewi: { name: "Dewi Lestari", email: "dewi@kayuraya.example", role: "sales" },
  agus: { name: "Agus Prasetyo", email: "agus@kayuraya.example", role: "warehouse" },
  rina: { name: "Rina Hartono", email: "rina@kayuraya.example", role: "viewer" },
} as const satisfies Readonly<Record<string, { readonly name: string; readonly email: string; readonly role: Role }>>;

export type CastKey = keyof typeof CAST;
export const CAST_KEYS = Object.keys(CAST) as readonly CastKey[];

/** The account id of each cast member, as the owner login created them. */
export type CastIds = Readonly<Record<CastKey, string>>;

export const DEMO_COMPANY = {
  tenantId: "demo",
  companyId: "kayu-raya",
  name: "PT Kayu Raya",
  currency: "IDR",
  scale: 0,
  warehouseCode: "JPR",
  warehouseName: "Jepara Workshop",
} as const;
