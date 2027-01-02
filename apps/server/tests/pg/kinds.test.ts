import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { ROLE_PERMISSIONS, type Role } from "@ozeno/kernel/db";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { describeKind, KINDS } from "../../src/kinds.js";
import { LISTS } from "../../src/pages.js";
import { TABLE_RULES } from "../../src/tables.js";
import { call, createUser, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/declared-records.spec.md §9, the invariants of PR A that need PostgreSQL. */

const PASSWORD = "correct horse battery";
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];
const HQ = { tenant: "tenant-hq", company: "company-hq" };

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
let agentToken = "";

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, log: () => undefined }));
  await provisionCompany(test, HQ.tenant, HQ.company, "HQ");
  for (const role of ROLES) {
    await grant(test, await createUser(test, `${role}@kinds.test`, PASSWORD), HQ.tenant, HQ.company, role);
    cookies[role] = await signIn(app, `${role}@kinds.test`, PASSWORD);
  }
  const res = await call(app, "/api/v1/agents", { method: "POST", body: { name: "Reader", permissions: AGENT_PERMISSIONS }, cookie: cookies["owner"], ...HQ });
  agentToken = ((await res.json()) as { token: string }).token;
});
afterAll(async () => {
  await disposeTestDatabase(test);
});

describe("I-DREC-02: a declaration and its table say the same", () => {
  it("every column is a declared field's, a scope or id column, or named in unset; and every declared column exists", async () => {
    expect(KINDS.size).toBeGreaterThan(0);
    for (const kind of KINDS.values()) {
      const { rows } = await test.owner.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = 'ozeno' AND table_name = $1", [kind.table]);
      const inTable = rows.map((row) => row.column_name).sort();
      const declared = [...kind.fields.map((field) => field.column), ...kind.unset];
      expect([kind.key, inTable.length > 0]).toEqual([kind.key, true]);
      expect([kind.key, [...declared, "tenant_id", "company_id", "id"].sort()]).toEqual([kind.key, inTable]);
    }
  });
});

describe("a declaration says what the rest of the server already holds by hand", () => {
  it("is read by exactly those who read its table in a preview and its list on a page", () => {
    const lists: Readonly<Record<string, string>> = { contact: "contacts", product: "products" };
    for (const kind of KINDS.values()) {
      const readers = [...kind.readable].sort();
      const rule = TABLE_RULES[kind.table];
      if (rule === undefined || rule === "ignored") {
        throw new Error(`${kind.table} has no rule for previews`);
      }
      expect([kind.key, [...rule.readable].sort()]).toEqual([kind.key, readers]);
      expect([kind.key, [...(LISTS[lists[kind.key] ?? ""]?.permissions ?? [])].sort()]).toEqual([kind.key, readers]);
      expect([kind.key, rule.module]).toEqual([kind.key, kind.module]);
    }
  });

  it("names the entity its actions write to the audit log, and writes through each of its actions", async () => {
    const inputs: Readonly<Record<string, object>> = { contact: { kind: "organization", name: "Apex Industrial Supply" }, product: { sku: "BOLT", name: "Bolt", uom: "unit", costingMethod: "fifo" } };
    // A product needs the company's stock accounts.
    const setup = await call(app, "/api/v1/actions/company.setup", { method: "POST", body: { firstMonth: "2026-01", warehouseCode: "MAIN", warehouseName: "Main" }, cookie: cookies["owner"], ...HQ });
    expect(setup.status).toBe(200);
    for (const kind of KINDS.values()) {
      for (const { create, update } of kind.actions) {
        const id = randomUUID();
        for (const [action, input] of [[create, { id, ...inputs[kind.key] }], [update, { [kind.id.input]: id, isActive: false }]] as const) {
          const res = await call(app, `/api/v1/actions/${action.name}`, { method: "POST", body: input, cookie: cookies["owner"], ...HQ });
          expect([action.name, res.status]).toEqual([action.name, 200]);
        }
        const events = await test.owner.query<{ entity: string; action: string }>("SELECT entity, action FROM ozeno.audit_events WHERE record_id = $1 ORDER BY seq", [id]);
        expect([create.name, events.rows]).toEqual([create.name, [{ entity: kind.entity, action: "create" }, { entity: kind.entity, action: "update" }]]);
        const stored = await test.owner.query(`SELECT 1 FROM ozeno."${kind.table}" WHERE id = $1 AND NOT is_active`, [id]);
        expect([create.name, stored.rowCount]).toEqual([create.name, 1]);
      }
    }
  });
});

describe("I-DREC-06: a kind's description is read with one of the kind's read permissions", () => {
  it("answers every role that may read the kind, and refuses the others", async () => {
    for (const kind of KINDS.values()) {
      for (const role of ROLES) {
        const may = kind.readable.some((permission) => ROLE_PERMISSIONS[role].has(permission));
        const res = await call(app, `/api/v1/kinds/${kind.key}`, { cookie: cookies[role], ...HQ });
        expect([kind.key, role, res.status]).toEqual([kind.key, role, may ? 200 : 403]);
        const body: unknown = await res.json();
        if (may) {
          const ctx = { tenantId: HQ.tenant, companyId: HQ.company, actorType: "human" as const, actorId: "anyone", permissions: ROLE_PERMISSIONS[role] };
          expect(body).toEqual(JSON.parse(JSON.stringify(describeKind(kind, ctx))));
        } else {
          expect(Object.keys(body as object)).not.toContain("fields");
        }
      }
    }
  });

  it("names the write actions only to a role that may run them", async () => {
    const actions = async (role: Role, kind: string) => ((await (await call(app, `/api/v1/kinds/${kind}`, { cookie: cookies[role], ...HQ })).json()) as { actions: unknown }).actions;
    expect(await actions("sales", "contact")).toEqual({ create: "crm.contact.create", update: "crm.contact.update" });
    expect(await actions("viewer", "contact")).toEqual({ create: null, update: null });
    expect(await actions("warehouse", "product")).toEqual({ create: "inventory.product.create", update: "inventory.product.update" });
    expect(await actions("viewer", "product")).toEqual({ create: null, update: null });
  });

  it("answers 404 for a kind that is not listed, whatever its name", async () => {
    for (const name of ["sales_order", "party", "constructor", "__proto__", "toString", "Contact"]) {
      const res = await call(app, `/api/v1/kinds/${name}`, { cookie: cookies["owner"], ...HQ });
      expect([name, res.status, await res.json()]).toEqual([name, 404, { error: "There is no such kind of record" }]);
    }
  });

  it("is closed to a caller who is not signed in, to another company's member and to an agent's token", async () => {
    expect((await call(app, "/api/v1/kinds/contact", HQ)).status).toBe(401);
    expect((await call(app, "/api/v1/kinds/contact", { cookie: cookies["owner"], tenant: "tenant-other", company: "company-other" })).status).toBe(403);
    const res = await app.request("/api/v1/kinds/product", { headers: { authorization: `Bearer ${agentToken}` } });
    expect([res.status, await res.json()]).toEqual([403, { error: "Not allowed for an agent" }]);
  });
});
