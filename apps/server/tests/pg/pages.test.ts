import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Role } from "@ozeno/kernel/db";
import { ROLE_PERMISSIONS } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { readWorkspace } from "../../src/pages.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/page-loading.spec.md, PR B: the workspace, the trial balance and the contacts list, over HTTP. */

const PASSWORD = "correct horse battery";
const TENANT = "tenant-pages";
const HQ = "pages-hq";
const OTHER = "pages-other";
const EMPTY = "pages-empty";
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];
/** A cost and a price that occur nowhere else. */
const SECRETS = /777777|7777\.77|666666|6666\.66/;
const withoutIds = (value: unknown) => JSON.stringify(value).replaceAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "an id");

type Json = Readonly<Record<string, unknown>>;
interface Contact {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly email?: string;
  readonly phone?: string;
  readonly isActive: boolean;
}
interface ContactPage {
  readonly rows: readonly Contact[];
  readonly nextCursor?: string;
}

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
let agentToken = "";
let agent: Client;

const get = (path: string, role: string = "owner", company = HQ) => call(app, `/api/v1/${path}`, { cookie: cookies[role], tenant: TENANT, company });
async function read<T = Json>(path: string, role?: string, company?: string): Promise<T> {
  const res = await get(path, role, company);
  expect([path, res.status]).toEqual([path, 200]);
  return (await res.json()) as T;
}
async function act(action: string, input: unknown, company = HQ): Promise<void> {
  const res = await call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, cookie: cookies["owner"], tenant: TENANT, company });
  expect([action, res.status, await res.text()]).toEqual([action, 200, expect.any(String)]);
}
/** Every page of the contacts list, joined. */
async function allContacts(query: string, role?: string, company?: string): Promise<readonly Contact[]> {
  const rows: Contact[] = [];
  let cursor: string | undefined;
  do {
    const page: ContactPage = await read(`lists/contacts?${query}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`, role, company);
    rows.push(...page.rows);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return rows;
}
const byNameThenId = (a: Contact, b: Contact) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1);
const shown = ({ id, kind, name, email, phone, isActive }: Contact): Contact => ({ id, kind, name, ...(email === undefined ? {} : { email }), ...(phone === undefined ? {} : { phone }), isActive });

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, secureCookies: false, log: () => undefined }));
  for (const company of [HQ, OTHER, EMPTY]) {
    await provisionCompany(test, TENANT, company, company);
  }
  for (const role of ROLES) {
    const user = await createUser(test, `${role}@pages.test`, PASSWORD);
    await grant(test, user, TENANT, HQ, role);
    cookies[role] = await signIn(app, `${role}@pages.test`, PASSWORD);
  }
  const owner = await createUser(test, "owner@pages.test", PASSWORD);
  await grant(test, owner, TENANT, OTHER, "owner");
  await grant(test, owner, TENANT, EMPTY, "owner");
  const outsider = await createUser(test, "outsider@pages.test", PASSWORD);
  await grant(test, outsider, TENANT, OTHER, "owner");
  cookies["outsider"] = await signIn(app, "outsider@pages.test", PASSWORD);

  for (const company of [HQ, OTHER]) {
    await act("company.setup", { firstMonth: "2026-07", warehouseCode: "MAIN", warehouseName: "Main" }, company);
  }
  // 55 contacts, so the default page of 50 has a second one. Two share a name, and one is inactive.
  for (let n = 0; n < 55; n += 1) {
    const name = n === 1 ? "Contact 00" : `Contact ${String(n).padStart(2, "0")}`;
    await act("crm.contact.create", { id: randomUUID(), kind: n % 2 === 0 ? "organization" : "person", name, ...(n % 3 === 0 ? { email: `c${n}@example.test`, phone: `+62 ${n}` } : {}) });
  }
  const { rows } = await read<ContactPage>("lists/contacts?search=Contact%2054");
  await act("crm.contact.update", { contactId: rows[0]!.id, isActive: false });
  await act("crm.contact.create", { id: randomUUID(), kind: "organization", name: "Contact 07 of the other company" }, OTHER);

  const accounts = (await read<{ accounts: readonly { id: string; code: string }[] }>("workspace")).accounts;
  const account = (code: string) => accounts.find((candidate) => candidate.code === code)!.id;
  const product = randomUUID();
  await act("inventory.product.create", { id: product, sku: "BOLT", name: "Bolt", uom: "unit", costingMethod: "fifo" });
  await act("inventory.opening_stock.post", { productId: product, quantity: "3", unitCostMinor: "777777", postingDate: "2026-07-01" });
  const nut = randomUUID();
  await act("inventory.product.create", { id: nut, sku: "NUT", name: "A nut", uom: "unit", costingMethod: "fifo" });
  await act("inventory.product.update", { productId: nut, isActive: false });
  await act("inventory.product.create", { id: randomUUID(), sku: "WASHER", name: "Washer", uom: "box", costingMethod: "fifo" });
  const supplier = (await read<ContactPage>("lists/contacts?limit=1")).rows[0]!.id;
  await act("accounting.bill.post", { id: randomUUID(), partyId: supplier, issueDate: "2026-07-10", lines: [{ description: "Rent", quantity: "1", unitPriceMinor: "666666", taxRateBps: 0, accountId: account("6000") }] });

  const made = await call(app, "/api/v1/agents", { method: "POST", body: { name: "Reader", permissions: AGENT_PERMISSIONS }, cookie: cookies["owner"], tenant: TENANT, company: HQ });
  agentToken = ((await made.json()) as { token: string }).token;
  agent = await mcpClient(app, agentToken);
}, 240_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

describe("the workspace", () => {
  it.each(ROLES)("gives %s what the dashboard gives that role, and nothing more (I-LOAD-04)", async (role) => {
    const workspace = await read("workspace", role);
    const dashboard = await read<Json & { inventory?: { locations: readonly Json[] }; pipelineStages?: readonly Json[] }>("dashboard", role);
    const pick = (rows: readonly Json[] | undefined, keys: readonly string[]) => rows?.map((row) => Object.fromEntries(keys.filter((key) => row[key] !== undefined).map((key) => [key, row[key]])));
    const expected = {
      tenantId: TENANT,
      companyId: HQ,
      role,
      currency: dashboard["currency"],
      scale: dashboard["scale"],
      needsSetup: false,
      accounts: dashboard["accounts"],
      fiscalPeriods: dashboard["fiscalPeriods"],
      settingAccounts: dashboard["settingAccounts"],
      stockInterimAccountId: dashboard["stockInterimAccountId"],
      pipelineStages: pick(dashboard.pipelineStages, ["id", "name", "sequence", "category", "defaultProbabilityBps"]),
      locations: pick(dashboard.inventory?.locations, ["id", "code", "name", "type", "parentLocationId", "isActive"]),
      tooLong: [],
    };
    // toEqual takes an absent key and an undefined one as the same.
    expect(workspace).toEqual(expected);
    const may = (permission: string) => ROLE_PERMISSIONS[role].has(permission as never);
    expect([workspace["accounts"] !== undefined, workspace["pipelineStages"] !== undefined, workspace["locations"] !== undefined]).toEqual([may("accounting:read"), may("crm:read"), may("inventory:read")]);
    expect(withoutIds(workspace)).not.toMatch(SECRETS);
  });

  it("says that a company is not set up yet", async () => {
    expect(await read("workspace", "owner", EMPTY)).toMatchObject({ needsSetup: true, accounts: [], tooLong: [] });
  });

  it("names a short list that is too long, leaves it out, and keeps the rest (I-LOAD-07)", async () => {
    const ctx = { tenantId: TENANT, companyId: HQ, actorType: "human" as const, actorId: "tester", permissions: ROLE_PERMISSIONS.owner };
    const workspace: Json = await tx(test, ctx, (db) => readWorkspace(db, ctx, 2));
    expect(workspace["tooLong"]).toContain("accounts");
    expect(workspace["accounts"]).toBeUndefined();
    expect(workspace["currency"]).toBe("USD");
    for (const list of ["accounts", "fiscalPeriods", "pipelineStages", "locations"]) {
      const rows = workspace[list] as readonly unknown[] | undefined;
      expect([list, rows === undefined, rows === undefined || rows.length <= 2]).toEqual([list, (workspace["tooLong"] as string[]).includes(list), true]);
    }
  });
});

describe("the trial balance", () => {
  it.each(["owner", "accountant", "viewer"])("is for %s the one worked out from every entry (I-LOAD-06)", async (role) => {
    const { trialBalance } = await read<{ trialBalance: { accounts: readonly unknown[]; isBalanced: boolean } }>("dashboard", role);
    expect(trialBalance.accounts.length).toBeGreaterThan(2);
    expect(await read("trial-balance", role)).toEqual(trialBalance);
  });

  it("is balanced at nothing for a company without entries", async () => {
    expect(await read("trial-balance", "owner", EMPTY)).toEqual({ accounts: [], totalDebits: "0", totalCredits: "0", isBalanced: true });
  });

  it.each(["sales", "warehouse"])("is refused to %s, who cannot read accounting", async (role) => {
    const res = await get("trial-balance", role);
    expect(res.status).toBe(403);
    expect(withoutIds(await res.text())).not.toMatch(SECRETS);
  });
});

describe("the contacts list", () => {
  it.each(ROLES)("gives %s every contact of the dashboard once, by name, at any page size (I-LOAD-01)", async (role) => {
    const { parties } = await read<{ parties: readonly Contact[] }>("dashboard", role);
    const expected = parties.map(shown).sort(byNameThenId);
    expect(expected).toHaveLength(55);
    for (const limit of [1, 2, 3, 100]) {
      expect(await allContacts(`limit=${limit}`, role)).toEqual(expected);
    }
    expect(expected.filter((contact) => contact.email !== undefined).length).toBeGreaterThan(10);
  });

  it("holds 50 rows when no size is given, and no more than asked (I-LOAD-07)", async () => {
    const first = await read<ContactPage>("lists/contacts");
    expect([first.rows.length, typeof first.nextCursor]).toEqual([50, "string"]);
    expect((await read<ContactPage>("lists/contacts?limit=7")).rows).toHaveLength(7);
    for (const bad of ["limit=0", "limit=101", "limit=1.5", "limit=ten", "colour=red", "isActive=maybe"]) {
      const res = await get(`lists/contacts?${bad}`);
      expect([bad, res.status]).toEqual([bad, 400]);
    }
    expect(await (await get("lists/contacts?colour=red")).text()).toContain("colour");
    const nul = await get("lists/contacts?search=a%00b");
    expect([nul.status, await nul.text()]).toEqual([400, expect.stringContaining("NUL")]);
    // As the agent's read answers it.
    const stale = await get("lists/contacts?cursor=nonsense");
    expect([stale.status, await stale.json()]).toEqual([409, { error: "This cursor is not from this list. Start again without one", field: "cursor" }]);
  });

  it("searches in any case and keeps to the state asked for", async () => {
    expect((await allContacts("search=contact%2000")).map((contact) => contact.name)).toEqual(["Contact 00", "Contact 00"]);
    expect((await allContacts("isActive=false")).map((contact) => contact.name)).toEqual(["Contact 54"]);
    expect(await allContacts("isActive=true&limit=20")).toHaveLength(54);
  });

  it("chooses and orders the rows as the agent's read does, which keeps its own fields (I-LOAD-03)", async () => {
    for (const filter of [{}, { search: "contact 1" }, { isActive: true }]) {
      const query = Object.entries(filter).map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join("&");
      const mine = await read<ContactPage>(`lists/contacts?limit=20&${query}`);
      const theirs = await callTool(agent, "contact.list", { limit: 20, ...filter });
      const page = ("value" in theirs ? theirs.value : undefined) as ContactPage;
      expect(page.rows.map((row) => row.id)).toEqual(mine.rows.map((row) => row.id));
      expect(page.nextCursor).toEqual(mine.nextCursor);
      expect(new Set(page.rows.flatMap((row) => Object.keys(row)))).toEqual(new Set(["id", "kind", "name", "isActive"]));
    }
  });

  it("neither hides nor repeats a contact when one is added between two pages (I-LOAD-02)", async () => {
    const first = await read<ContactPage>("lists/contacts?limit=5");
    await act("crm.contact.create", { id: randomUUID(), kind: "person", name: "Contact 02b" });
    const rest = await allContacts(`limit=100&cursor=${encodeURIComponent(first.nextCursor!)}`);
    const names = [...first.rows, ...rest].map((contact) => contact.name);
    expect(names).toHaveLength(55);
    expect(names).not.toContain("Contact 02b");
    expect(new Set([...first.rows, ...rest].map((contact) => contact.id)).size).toBe(55);
    await act("crm.contact.update", { contactId: (await read<ContactPage>("lists/contacts?search=Contact%2002b")).rows[0]!.id, name: "Zz added later" });
  });

  it("shows nothing of another company (I-LOAD-05)", async () => {
    const theirs = await read<ContactPage>("lists/contacts?limit=1", "outsider", OTHER);
    expect(theirs.rows.map((contact) => contact.name)).toEqual(["Contact 07 of the other company"]);
    expect((await allContacts("search=other%20company")).length).toBe(0);
    // A cursor holds a position and nothing else, so one from another company shows only this company's rows.
    const far = await read<ContactPage>(`lists/contacts?limit=1`, "outsider", OTHER);
    expect(far.nextCursor).toBeUndefined();
    const mine = await read<ContactPage>("lists/contacts?limit=1");
    expect((await allContacts(`limit=100&cursor=${encodeURIComponent(mine.nextCursor!)}`, "outsider", OTHER)).every((contact) => contact.name.includes("other company"))).toBe(true);
    for (const path of ["workspace", "trial-balance", "lists/contacts"]) {
      expect([path, (await get(path, "outsider", HQ)).status]).toEqual([path, 403]);
    }
  });
});

describe("the products list", () => {
  interface Product {
    readonly id: string;
    readonly sku: string;
  }
  it.each(["owner", "accountant", "sales", "warehouse", "viewer"])("gives %s the dashboard's products by code, without a cost (I-LOAD-01, I-LOAD-04)", async (role) => {
    const { inventory } = await read<{ inventory: { products: readonly (Product & Json)[] } }>("dashboard", role);
    const expected = inventory.products.map(({ id, sku, name, uom, isActive }) => ({ id, sku, name, uom, isActive })).sort((a, b) => (a.sku < b.sku ? -1 : 1));
    expect(expected.map((product) => product.sku)).toEqual(["BOLT", "NUT", "WASHER"]);
    const rows: unknown[] = [];
    let cursor: string | undefined;
    do {
      const res = await get(`lists/products?limit=1${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`, role);
      const page = (await res.json()) as { rows: readonly unknown[]; nextCursor?: string };
      expect(withoutIds(page)).not.toMatch(SECRETS);
      rows.push(...page.rows);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    expect(rows).toEqual(expected);
  });

  it("searches code and name, keeps to the state asked for, and matches the agent's read (I-LOAD-03)", async () => {
    const skus = async (query: string) => (await read<{ rows: readonly Product[] }>(`lists/products?${query}`)).rows.map((product) => product.sku);
    expect(await skus("search=wash")).toEqual(["WASHER"]);
    expect(await skus("search=a%20nut")).toEqual(["NUT"]);
    expect(await skus("isActive=false")).toEqual(["NUT"]);
    expect(await skus("isActive=true")).toEqual(["BOLT", "WASHER"]);
    const theirs = await callTool(agent, "inventory.product.list", { limit: 2 });
    const mine = await read<{ rows: readonly Product[]; nextCursor?: string }>("lists/products?limit=2");
    const page = ("value" in theirs ? theirs.value : undefined) as { rows: readonly { id: string }[]; nextCursor?: string };
    expect([page.rows.map((row) => row.id), page.nextCursor]).toEqual([mine.rows.map((row) => row.id), mine.nextCursor]);
    expect((await get("lists/products?inStock=true")).status).toBe(400);
  });

  it("is refused to someone of another company, and shows that company nothing of this one (I-LOAD-05)", async () => {
    expect((await get("lists/products", "outsider", HQ)).status).toBe(403);
    expect((await read<{ rows: readonly unknown[] }>("lists/products", "outsider", OTHER)).rows).toEqual([]);
  });
});

describe("every route here", () => {
  const PATHS = ["workspace", "trial-balance", "lists/contacts", "lists/products"];

  it("is for signed-in people: an agent's token and no sign-in are refused", async () => {
    for (const path of PATHS) {
      const asAgent = await app.request(`/api/v1/${path}`, { headers: { authorization: `Bearer ${agentToken}` } });
      expect([path, asAgent.status, (await call(app, `/api/v1/${path}`, { tenant: TENANT, company: HQ })).status]).toEqual([path, 403, 401]);
    }
    expect((await get("lists/everything")).status).toBe(404);
  });

  it("changes no row, counter or audit event (I-LOAD-09)", async () => {
    const state = async () => (await test.owner.query<{ state: string }>("SELECT (SELECT count(*) FROM ozeno.audit_events)::text || '/' || (SELECT md5(string_agg(to_jsonb(n)::text, ',' ORDER BY to_jsonb(n)::text)) FROM ozeno.number_counters n) || '/' || (SELECT md5(string_agg(to_jsonb(p)::text, ',' ORDER BY p.id)) FROM ozeno.parties p) AS state")).rows[0]!.state;
    const before = await state();
    for (const role of ROLES) {
      for (const path of PATHS) {
        await get(path, role);
      }
    }
    expect(await state()).toBe(before);
  });
});
