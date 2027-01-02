import type { Role } from "@ozeno/kernel/db";
import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkAuditChain, ROLE_PERMISSIONS } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { createOzenoApp } from "../../src/app.js";
import { call, callTool, createUser, grant, mcpClient, provisionCompany, signIn, type AppHandle } from "./fixtures.js";
import { wholeCompany } from "./whole-company.js";

/** specs/page-loading.spec.md, PR C: invoices, the journal, one record, and the audit log with its check. */

const PASSWORD = "correct horse battery";
const TENANT = "tenant-books";
const HQ = "books-hq";
const OTHER = "books-other";
const LOG = "books-log";
const READERS = ["owner", "accountant", "viewer"] as const;
const ROLES = [...READERS, "sales", "warehouse"] as const;
/** A price that occurs nowhere else. */
const SECRETS = /777777|7777\.77/;
const withoutIds = (value: unknown) => JSON.stringify(value).replaceAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "an id");

type Json = Readonly<Record<string, unknown>>;
interface Money {
  readonly minorUnits: string;
}
interface Invoice extends Json {
  readonly id: string;
  readonly number?: string;
  readonly direction: string;
  readonly partyId: string;
  readonly issueDate: string;
  readonly dueDate?: string;
  readonly status: string;
  readonly total: Money;
  readonly unpaid: Money;
  readonly lines: readonly Json[];
  readonly settlements?: readonly { readonly entryId: string }[];
}
interface Entry extends Json {
  readonly id: string;
  readonly number: string;
  readonly entryDate: string;
  readonly memo?: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly reversalOfId?: string;
  readonly lines: readonly { readonly accountId: string; readonly debit: Money }[];
}
interface Dashboard {
  readonly invoices: readonly Invoice[];
  readonly journalEntries: readonly Entry[];
  readonly parties: readonly { readonly id: string; readonly name: string }[];
  readonly accounts: readonly { readonly id: string; readonly code: string; readonly name: string }[];
  readonly auditChain: readonly (Json & { readonly seq: number; readonly recordId: string })[];
  readonly auditChainValid: boolean;
}
interface Page<Row> {
  readonly rows: readonly Row[];
  readonly nextCursor?: string;
}

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
let agentToken = "";
let agent: Client;
let otherInvoice = "";

const get = (path: string, role: string = "owner", company = HQ) => call(app, `/api/v1/${path}`, { cookie: cookies[role], tenant: TENANT, company });
/** What `role` could see when one answer held the whole company: the reference the reads are held to. */
const whole = <T = Json>(role = "owner", company = HQ, today?: string) => wholeCompany<T>(test, { tenantId: TENANT, companyId: company }, role as Role, today);
async function read<T = Json>(path: string, role?: string, company?: string): Promise<T> {
  const res = await get(path, role, company);
  expect([path, res.status]).toEqual([path, 200]);
  return (await res.json()) as T;
}
async function act(action: string, input: unknown, company = HQ): Promise<void> {
  const res = await call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, cookie: cookies["owner"], tenant: TENANT, company });
  expect([action, res.status, await res.text()]).toEqual([action, 200, expect.any(String)]);
}
/** Every page of a list, joined. */
async function all<Row>(path: string, query: string, role?: string, from?: string): Promise<readonly Row[]> {
  const rows: Row[] = [];
  let cursor = from;
  do {
    const page: Page<Row> = await read(`${path}?${query}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`, role);
    expect(page.rows.length).toBeLessThanOrEqual(Number(/limit=(\d+)/.exec(query)?.[1] ?? 50));
    rows.push(...page.rows);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return rows;
}

/** Date, then number, newest first; a draft after the numbered ones of its day; then the id. */
const newestFirst = (a: Invoice, b: Invoice) =>
  a.issueDate !== b.issueDate ? (a.issueDate < b.issueDate ? 1 : -1) : Number(b.number ?? 0) - Number(a.number ?? 0) || (a.id < b.id ? 1 : -1);
const row = (invoice: Invoice, books: Dashboard) => ({
  id: invoice.id,
  ...(invoice.number === undefined ? {} : { number: invoice.number }),
  direction: invoice.direction,
  partyId: invoice.partyId,
  contact: books.parties.find((party) => party.id === invoice.partyId)!.name,
  issueDate: invoice.issueDate,
  ...(invoice.dueDate === undefined ? {} : { dueDate: invoice.dueDate }),
  status: invoice.status,
  total: invoice.total,
  unpaid: invoice.unpaid,
});

/** What the page worked out from the whole dashboard until now (apps/web/src/documents.ts). */
function aboutOf(entry: Entry, books: Dashboard): Json {
  const reversed = entry.reversalOfId === undefined ? undefined : books.journalEntries.find((candidate) => candidate.id === entry.reversalOfId);
  if (reversed !== undefined) {
    return { kind: "reverses", number: reversed.number };
  }
  if (entry.memo !== undefined) {
    return { kind: "memo", text: entry.memo };
  }
  const named = (kind: string, invoice: Invoice) => ({ kind, direction: invoice.direction, ...(invoice.number === undefined ? {} : { number: invoice.number }) });
  const invoice = books.invoices.find((candidate) => candidate.id === entry.sourceId);
  if (invoice !== undefined) {
    return named("invoice", invoice);
  }
  const paid = books.invoices.find((candidate) => candidate.settlements?.some((settlement) => settlement.entryId === entry.id));
  return paid === undefined ? { kind: "source", sourceType: entry.sourceType } : named("payment", paid);
}
const debits = (entry: Entry) => entry.lines.reduce((sum, line) => sum + BigInt(line.debit.minorUnits), 0n).toString();

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, secureCookies: false, log: () => undefined }));
  for (const company of [HQ, OTHER, LOG]) {
    await provisionCompany(test, TENANT, company, company);
  }
  for (const role of ROLES) {
    const user = await createUser(test, `${role}@books.test`, PASSWORD);
    await grant(test, user, TENANT, HQ, role);
    cookies[role] = await signIn(app, `${role}@books.test`, PASSWORD);
  }
  const owner = await createUser(test, "owner@books.test", PASSWORD);
  await grant(test, owner, TENANT, OTHER, "owner");
  await grant(test, owner, TENANT, LOG, "owner");
  for (const company of [HQ, OTHER, LOG]) {
    await act("company.setup", { firstMonth: "2026-07", warehouseCode: "MAIN", warehouseName: "Main" }, company);
  }
  const accounts = (await read<{ accounts: Dashboard["accounts"] }>("workspace")).accounts;
  const account = (code: string) => accounts.find((candidate) => candidate.code === code)!.id;
  const money = (await read<{ accounts: readonly { id: string; isCash: boolean }[] }>("workspace")).accounts.find((candidate) => candidate.isCash)!.id;
  const [apex, borealis] = [randomUUID(), randomUUID()];
  await act("crm.contact.create", { id: apex, kind: "organization", name: "Apex Supply" });
  await act("crm.contact.create", { id: borealis, kind: "organization", name: "Borealis" });

  const bill = async (partyId: string, issueDate: string, priceMinor: string) => {
    const id = randomUUID();
    await act("accounting.bill.post", { id, partyId, issueDate, lines: [{ description: "Rent", quantity: "1", unitPriceMinor: priceMinor, taxRateBps: 0, accountId: account("6000") }] });
    return id;
  };
  // Four bills on one day, so the number decides; then a later and an earlier day.
  const sameDay = [await bill(apex, "2026-07-10", "10000"), await bill(borealis, "2026-07-10", "20000"), await bill(apex, "2026-07-10", "777777"), await bill(borealis, "2026-07-10", "40000")];
  const later = await bill(apex, "2026-07-12", "50000");
  const earlier = await bill(borealis, "2026-07-05", "60000");
  // Part paid, paid in full, a payment taken back, and a bill voided.
  await act("accounting.payment.record", { id: randomUUID(), invoiceId: sameDay[0], amountMinor: "2500", paymentDate: "2026-07-11", accountId: money });
  await act("accounting.payment.record", { id: randomUUID(), invoiceId: sameDay[1], amountMinor: "20000", paymentDate: "2026-07-11", accountId: money });
  const mistaken = randomUUID();
  await act("accounting.payment.record", { id: mistaken, invoiceId: later, amountMinor: "50000", paymentDate: "2026-07-13", accountId: money });
  await act("accounting.payment.reverse", { paymentId: mistaken, reversalDate: "2026-07-14" });
  await act("accounting.invoice.void", { invoiceId: earlier, voidDate: "2026-07-06" });
  await act("accounting.journal.post", { id: randomUUID(), entryDate: "2026-07-15", memo: "Owner put money in", lines: [{ accountId: money, side: "debit", amountMinor: "90000" }, { accountId: account("3000"), side: "credit", amountMinor: "90000" }] });
  const product = randomUUID();
  await act("inventory.product.create", { id: product, sku: "BOLT", name: "Bolt", uom: "unit", costingMethod: "fifo" });
  await act("inventory.opening_stock.post", { productId: product, quantity: "3", unitCostMinor: "1200", postingDate: "2026-07-01" });
  // One of each other kind of record the audit log names.
  const deal = randomUUID();
  await act("crm.opportunity.create", { id: deal, partyId: apex, title: "Big deal", expectedRevenueMinor: "100000" });
  await act("crm.order.create", { id: randomUUID(), partyId: apex, orderDate: "2026-07-16", lines: [{ productId: product, description: "Bolts", quantity: "1", unitPriceMinor: "500", taxRateBps: 0 }] });
  await act("purchase.order.create", { id: randomUUID(), vendorPartyId: borealis, orderDate: "2026-07-16", lines: [{ productId: product, quantity: "1", unitPriceMinor: "300", taxRateBps: 0 }] });
  await act("accounting.account.create", { id: randomUUID(), code: "1999", name: "Petty cash", type: "asset" });
  // Two drafts on the day of the four bills. No action leaves a draft behind, so they are stored directly.
  for (const partyId of [apex, borealis]) {
    const id = randomUUID();
    await test.owner.query("INSERT INTO ozeno.invoices (tenant_id, company_id, id, direction, party_id, currency, scale, issue_date, status) VALUES ($1, $2, $3, 'vendor_bill', $4, 'USD', 2, '2026-07-10', 'draft')", [TENANT, HQ, id, partyId]);
    await test.owner.query("INSERT INTO ozeno.invoice_lines (tenant_id, company_id, invoice_id, line_no, description, quantity, unit_price, tax_rate_bps, account_id) VALUES ($1, $2, $3, 1, 'Not posted yet', 1, 12.5, 0, $4)", [TENANT, HQ, id, account("6000")]);
  }

  const theirs = randomUUID();
  await act("crm.contact.create", { id: theirs, kind: "organization", name: "Their supplier" }, OTHER);
  const otherAccounts = (await read<{ accounts: Dashboard["accounts"] }>("workspace", "owner", OTHER)).accounts;
  otherInvoice = randomUUID();
  await act("accounting.bill.post", { id: otherInvoice, partyId: theirs, issueDate: "2026-07-10", lines: [{ description: "Theirs", quantity: "1", unitPriceMinor: "888", taxRateBps: 0, accountId: otherAccounts.find((candidate) => candidate.code === "6000")!.id }] }, OTHER);

  const made = await call(app, "/api/v1/agents", { method: "POST", body: { name: "Reader", permissions: AGENT_PERMISSIONS }, cookie: cookies["owner"], tenant: TENANT, company: HQ });
  agentToken = ((await made.json()) as { token: string }).token;
  agent = await mcpClient(app, agentToken);
}, 240_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

describe("the invoices list", () => {
  it.each(READERS)("gives %s every invoice of the whole company once, by date then number, at any page size (I-LOAD-01, I-LOAD-04)", async (role) => {
    const books = await whole<Dashboard>(role);
    const expected = [...books.invoices].sort(newestFirst).map((invoice) => row(invoice, books));
    expect(expected).toHaveLength(8);
    // The four numbered bills of one day come highest number first, and the two drafts after them.
    expect(expected.slice(1, 7).map((invoice) => invoice.number)).toEqual(["4", "3", "2", "1", undefined, undefined]);
    for (const limit of [1, 2, 3, 100]) {
      expect(await all("lists/invoices", `limit=${limit}`, role)).toEqual(expected);
    }
    expect(new Set(expected.map((invoice) => invoice.status))).toEqual(new Set(["draft", "posted", "partially_paid", "paid", "voided"]));
  });

  it("keeps to the direction, status and text asked for, and refuses a filter it does not know", async () => {
    const books = await whole<Dashboard>();
    const sorted = [...books.invoices].sort(newestFirst);
    const ids = async (query: string) => (await all<Invoice>("lists/invoices", `limit=3&${query}`)).map((invoice) => invoice.id);
    for (const status of ["draft", "posted", "partially_paid", "paid", "voided"]) {
      const expected = sorted.filter((invoice) => invoice.status === status).map((invoice) => invoice.id);
      expect(expected.length).toBeGreaterThan(0);
      expect([status, await ids(`status=${status}`)]).toEqual([status, expected]);
    }
    expect(await ids("direction=vendor_bill")).toEqual(sorted.map((invoice) => invoice.id));
    expect(await ids("direction=customer_invoice")).toEqual([]);
    expect(await ids("search=boreal")).toEqual(sorted.filter((invoice) => row(invoice, books).contact === "Borealis").map((invoice) => invoice.id));
    expect(await ids("search=Bill%203")).toEqual(sorted.filter((invoice) => invoice.number === "3").map((invoice) => invoice.id));
    for (const bad of ["status=open", "direction=both", "partyId=x", "limit=0", "limit=101"]) {
      expect([bad, (await get(`lists/invoices?${bad}`)).status]).toEqual([bad, 400]);
    }
    expect(await (await get("lists/invoices?colour=red")).text()).toContain("colour");
  });

  it("chooses and orders the rows as the agent's read does, which keeps its own fields (I-LOAD-03)", async () => {
    for (const filter of [{}, { status: "posted" }, { search: "apex" }]) {
      const query = Object.entries(filter).map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join("&");
      const mine = await read<Page<Invoice>>(`lists/invoices?limit=3&${query}`);
      const theirs = await callTool(agent, "accounting.invoice.list", { limit: 3, ...filter });
      const page = ("value" in theirs ? theirs.value : undefined) as Page<Json & { id: string }>;
      expect([page.rows.map((found) => found.id), page.nextCursor]).toEqual([mine.rows.map((found) => found.id), mine.nextCursor]);
      for (const found of page.rows) {
        expect(Object.keys(found).filter((key) => !["dueDate", "unpaid"].includes(key)).sort()).toEqual(["contact", "contactId", "direction", "id", "issueDate", "name", "status", "total"]);
      }
    }
  });
});

describe("the journal", () => {
  it.each(READERS)("gives %s every entry once, newest first, with what it is about and its amount (I-LOAD-01, I-LOAD-06)", async (role) => {
    const books = await whole<Dashboard>(role);
    const expected = [...books.journalEntries]
      .sort((a, b) => Number(b.number) - Number(a.number))
      .map((entry) => ({ id: entry.id, number: entry.number, entryDate: entry.entryDate, about: aboutOf(entry, books), amount: { minorUnits: debits(entry), currency: "USD", scale: 2 } }));
    expect(new Set(expected.map((entry) => entry.about["kind"]))).toEqual(new Set(["reverses", "memo", "invoice", "payment", "source"]));
    for (const limit of [1, 2, 3, 100]) {
      expect(await all("lists/journal", `limit=${limit}`, role)).toEqual(expected);
    }
  });

  it("searches the memo and the number, and matches the agent's read (I-LOAD-03)", async () => {
    const found = await all<{ about: Json; number: string }>("lists/journal", "search=owner%20put");
    expect(found.map((entry) => entry.about)).toEqual([{ kind: "memo", text: "Owner put money in" }]);
    expect((await all<{ number: string }>("lists/journal", "search=Entry%202")).map((entry) => entry.number)).toEqual(["2"]);
    expect((await get("lists/journal?from=2026-07-01")).status).toBe(400);
    const mine = await read<Page<{ id: string }>>("lists/journal?limit=4");
    const theirs = await callTool(agent, "accounting.journal.list", { limit: 4 });
    const page = ("value" in theirs ? theirs.value : undefined) as Page<Json & { id: string }>;
    expect([page.rows.map((entry) => entry.id), page.nextCursor]).toEqual([mine.rows.map((entry) => entry.id), mine.nextCursor]);
    for (const entry of page.rows) {
      expect(Object.keys(entry).filter((key) => !["memo", "reverses"].includes(key)).sort()).toEqual(["entryDate", "id", "lines", "name", "source"]);
    }
  });
});

describe("one record", () => {
  it.each(READERS)("gives %s each invoice as the whole company has it, with the names its page shows (I-LOAD-04)", async (role) => {
    const books = await whole<Dashboard>(role);
    const labels = new Map(books.accounts.map((account) => [account.id, `${account.code} ${account.name}`]));
    const sources = new Map(books.journalEntries.map((entry) => [entry.id, entry.sourceType]));
    for (const invoice of books.invoices) {
      expect(await read(`records/invoice/${invoice.id}`, role)).toEqual({
        ...invoice,
        contact: books.parties.find((party) => party.id === invoice.partyId)!.name,
        lines: invoice.lines.map((line) => ({ ...line, account: labels.get(line["revenueOrExpenseAccountId"] as string) })),
        settlements: (invoice.settlements ?? []).map((settlement) => ({ ...settlement, isRecorded: sources.get(settlement.entryId) === "payment" })),
      });
    }
    expect(books.invoices.flatMap((invoice) => invoice.settlements ?? [])).toHaveLength(3);
  });

  it.each(READERS)("gives %s each journal entry as the whole company has it, with what it is about", async (role) => {
    const books = await whole<Dashboard>(role);
    const labels = new Map(books.accounts.map((account) => [account.id, `${account.code} ${account.name}`]));
    for (const entry of books.journalEntries) {
      const reversedBy = books.journalEntries.find((candidate) => candidate.reversalOfId === entry.id)?.number;
      expect(await read(`records/journal_entry/${entry.id}`, role)).toEqual({
        ...entry,
        about: aboutOf(entry, books),
        ...(reversedBy === undefined ? {} : { reversedBy }),
        lines: entry.lines.map((line) => ({ ...line, account: labels.get(line.accountId) })),
      });
    }
    expect(books.journalEntries.some((candidate) => candidate.reversalOfId !== undefined)).toBe(true);
  });

  it("answers for a record of another company as for one that does not exist (I-LOAD-05)", async () => {
    expect((await read<Json>(`records/invoice/${otherInvoice}`, "owner", OTHER))["id"]).toBe(otherInvoice);
    for (const kind of ["invoice", "journal_entry"]) {
      const missing = await get(`records/${kind}/${randomUUID()}`);
      const foreign = await get(`records/${kind}/${kind === "invoice" ? otherInvoice : (await whole<Dashboard>("owner", OTHER)).journalEntries[0]!.id}`);
      expect([missing.status, foreign.status]).toEqual([404, 404]);
      expect(await foreign.json()).toEqual(await missing.json());
    }
    expect((await get(`records/payslip/${randomUUID()}`)).status).toBe(404);
    expect((await read<Page<Invoice>>("lists/invoices", "owner", OTHER)).rows.map((invoice) => invoice.id)).toEqual([otherInvoice]);
  });
});

describe("the audit log", () => {
  it.each(READERS)("gives %s the whole company's events, newest first, in pages, with the record's name (I-LOAD-01)", async (role) => {
    const books = await whole<Dashboard>(role);
    const expected = [...books.auditChain].reverse();
    expect(expected.length).toBeGreaterThan(20);
    for (const limit of [1, 2, 3, 7, 100]) {
      const rows = await all<Json & { name?: string }>("audit-log", `limit=${limit}`, role);
      expect(rows.map(({ name: _name, ...event }) => event)).toEqual(expected);
      expect(rows.some((event) => "payload" in event)).toBe(false);
      const named = new Map(rows.flatMap((event) => (event.name === undefined ? [] : [[event["recordId"] as string, event.name] as const])));
      expect(named.get(books.parties.find((party) => party.name === "Apex Supply")!.id)).toBe("Apex Supply");
      const billed = books.invoices.find((invoice) => invoice.number === "3")!;
      expect(named.get(billed.id)).toBe("Bill 3");
      expect([...named.values()]).toContain("Bolt");
      // Every kind of record the log can name, in the words the page has always used.
      for (const name of ["1999 Petty cash", "SO 1", "PO 1", "Big deal"]) {
        expect([name, [...named.values()].includes(name)]).toEqual([name, true]);
      }
    }
    expect((await read<Page<Json>>("audit-log", role)).rows).toHaveLength(50);
    expect((await get("audit-log?search=x", role)).status).toBe(400);
  });

  it("is checked whole, and says up to which entry", async () => {
    const { auditChain, auditChainValid } = await whole<Dashboard>();
    expect(auditChainValid).toBe(true);
    expect(await read("audit-log/check")).toEqual({ valid: true, checkedUpTo: auditChain.at(-1)!.seq });
    expect(await read("audit-log/check", "viewer")).toEqual({ valid: true, checkedUpTo: auditChain.at(-1)!.seq });
  });
});

describe("the check of the log (I-LOAD-08)", () => {
  const ctx = { tenantId: TENANT, companyId: LOG, actorType: "human" as const, actorId: "tester", permissions: ROLE_PERMISSIONS.owner };
  const check = (batch: number) => tx(test, ctx, (db) => checkAuditChain(db, ctx, batch));
  const BATCHES = [1, 2, 3, 1000];
  let last = 0;
  let client: PoolClient;

  /** Changes the stored log, looks, and puts it back. The rules that forbid this are off for this session only. */
  async function tampered(change: string, look: () => Promise<void>): Promise<void> {
    await client.query("BEGIN");
    await client.query("CREATE TEMP TABLE kept ON COMMIT DROP AS SELECT * FROM ozeno.audit_events WHERE tenant_id = $1 AND company_id = $2", [TENANT, LOG]);
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("ALTER TABLE ozeno.audit_events DISABLE ROW LEVEL SECURITY");
    try {
      for (const statement of change.split(";")) {
        await client.query(statement.replaceAll("WHERE", `WHERE tenant_id = '${TENANT}' AND company_id = '${LOG}' AND`));
      }
      await client.query("CREATE TABLE ozeno.audit_kept AS SELECT * FROM kept");
      await client.query("ALTER TABLE ozeno.audit_events ENABLE ROW LEVEL SECURITY");
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
    try {
      await look();
    } finally {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("DELETE FROM ozeno.audit_events WHERE tenant_id = $1 AND company_id = $2", [TENANT, LOG]);
      await client.query("INSERT INTO ozeno.audit_events SELECT * FROM ozeno.audit_kept");
      await client.query("DROP TABLE ozeno.audit_kept");
      await client.query("COMMIT");
    }
  }

  beforeAll(async () => {
    client = await test.owner.connect();
    last = (await check(1000)).checkedUpTo;
  });
  afterAll(() => client.release());

  it("passes an untouched log at every batch size, and an empty one", async () => {
    expect(last).toBeGreaterThan(6);
    for (const batch of BATCHES) {
      expect(await check(batch)).toEqual({ valid: true, checkedUpTo: last });
    }
    const empty = { ...ctx, companyId: "books-none" };
    expect(await tx(test, empty, (db) => checkAuditChain(db, empty, 2))).toEqual({ valid: true, checkedUpTo: 0 });
  });

  it.each([1, 2, 3, 4, 5])("finds event %i changed, removed or out of place, also at the edge of a batch", async (seq) => {
    const changes = {
      changed: `UPDATE ozeno.audit_events SET action = action || 'x' WHERE seq = ${seq}`,
      "with another record": `UPDATE ozeno.audit_events SET record_id = 'another' WHERE seq = ${seq}`,
      removed: `DELETE FROM ozeno.audit_events WHERE seq = ${seq}`,
      // In three steps, because the numbers are unique at every moment.
      "swapped with the next": `UPDATE ozeno.audit_events SET seq = 900000 WHERE seq = ${seq}; UPDATE ozeno.audit_events SET seq = ${seq} WHERE seq = ${seq + 1}; UPDATE ozeno.audit_events SET seq = ${seq + 1} WHERE seq = 900000`,
    };
    for (const [what, change] of Object.entries(changes)) {
      await tampered(change, async () => {
        for (const batch of BATCHES) {
          expect([what, batch, await check(batch)]).toEqual([what, batch, { valid: false, checkedUpTo: seq - 1 }]);
        }
      });
    }
    expect(await check(2)).toEqual({ valid: true, checkedUpTo: last });
  });

  it("finds the newest event changed, and an event moved to a number below the first", async () => {
    const found = async (change: string, upTo: number) => {
      await tampered(change, async () => {
        for (const batch of BATCHES) {
          expect([change, batch, await check(batch)]).toEqual([change, batch, { valid: false, checkedUpTo: upTo }]);
        }
      });
    };
    await found(`UPDATE ozeno.audit_events SET action = action || 'x' WHERE seq = ${last}`, last - 1);
    // Nothing holds from the start when a stored number is zero or below, wherever the event came from.
    await found(`UPDATE ozeno.audit_events SET seq = 0 WHERE seq = ${last}`, 0);
    await found(`UPDATE ozeno.audit_events SET seq = -1 WHERE seq = 3`, 0);
    await found(`INSERT INTO ozeno.audit_events SELECT tenant_id, company_id, 0, entity, record_id, actor_id, action, payload_hash, prev_hash, hash, created_at, format, actor_type, agent_id, payload FROM ozeno.audit_events WHERE seq = 1`, 0);
    expect(await check(3)).toEqual({ valid: true, checkedUpTo: last });
  });
});

describe("every route here", () => {
  const paths = () => ["lists/invoices", "lists/journal", "audit-log", "audit-log/check", `records/invoice/${otherInvoice}`, `records/journal_entry/${randomUUID()}`];

  it("is refused to those who cannot read accounting, to an agent's token and without a sign-in", async () => {
    for (const path of paths()) {
      for (const role of ["sales", "warehouse"]) {
        const res = await get(path, role);
        expect([path, role, res.status]).toEqual([path, role, 403]);
        expect(withoutIds(await res.text())).not.toMatch(SECRETS);
      }
      const asAgent = await app.request(`/api/v1/${path}`, { headers: { authorization: `Bearer ${agentToken}` } });
      expect([path, asAgent.status, (await call(app, `/api/v1/${path}`, { tenant: TENANT, company: HQ })).status]).toEqual([path, 403, 401]);
    }
  });

  it("changes no row, counter or audit event (I-LOAD-09)", async () => {
    const state = async () =>
      (
        await test.owner.query<{ state: string }>(
          "SELECT (SELECT count(*) FROM ozeno.audit_events)::text || '/' || (SELECT md5(string_agg(to_jsonb(n)::text, ',' ORDER BY to_jsonb(n)::text)) FROM ozeno.number_counters n) || '/' || (SELECT md5(string_agg(to_jsonb(i)::text, ',' ORDER BY i.id)) FROM ozeno.invoices i) || '/' || (SELECT count(*) FROM ozeno.journal_entries)::text AS state",
        )
      ).rows[0]!.state;
    const before = await state();
    const first = (await whole<Dashboard>()).invoices[0]!.id;
    for (const role of ROLES) {
      for (const path of [...paths(), `records/invoice/${first}`]) {
        await get(path, role);
      }
    }
    expect(await state()).toBe(before);
  });

  it("finds the same invoices when a search matches more contacts than are named one by one", async () => {
    const before = await all<Invoice>("lists/invoices", "limit=100&search=apex");
    expect(before.length).toBeGreaterThan(2);
    expect(new Set(before.map((invoice) => invoice["contact"]))).toEqual(new Set(["Apex Supply"]));
    // 5,001 more contacts with that word in their name and no documents. Stored directly: the rules that check a contact are not in question here.
    const client = await test.owner.connect();
    try {
      await client.query("SET session_replication_role = replica");
      await client.query("INSERT INTO ozeno.parties (tenant_id, company_id, id, kind, name) SELECT $1, $2, 'many-' || n, 'organization', 'Apex branch ' || n FROM generate_series(1, 5001) n", [TENANT, HQ]);
    } finally {
      await client.query("SET session_replication_role = origin");
      client.release();
    }
    expect((await all<Invoice>("lists/invoices", "limit=100&search=apex")).map((invoice) => invoice.id)).toEqual(before.map((invoice) => invoice.id));
    expect((await all<Invoice>("lists/invoices", "limit=2&search=apex")).map((invoice) => invoice.id)).toEqual(before.map((invoice) => invoice.id));
    expect(await all<Invoice>("lists/invoices", "limit=100&search=apex%20branch")).toEqual([]);
    const theirs = await callTool(agent, "accounting.invoice.list", { limit: 100, search: "apex" });
    expect((("value" in theirs ? theirs.value : undefined) as Page<{ id: string }>).rows.map((invoice) => invoice.id)).toEqual(before.map((invoice) => invoice.id));
    await test.owner.query("DELETE FROM ozeno.parties WHERE tenant_id = $1 AND company_id = $2 AND id LIKE 'many-%'", [TENANT, HQ]);
  });

  it("neither hides nor repeats an invoice when one is added between two pages (I-LOAD-02)", async () => {
    const before = await all<Invoice>("lists/invoices", "limit=100");
    const first = await read<Page<Invoice>>("lists/invoices?limit=3");
    const others = await Promise.all(["lists/journal", "audit-log"].map(async (path) => ({ path, before: await all<Json>(path, "limit=100"), first: await read<Page<Json>>(`${path}?limit=3`) })));
    const supplier = before[0]!.partyId;
    const account = (await read<{ accounts: Dashboard["accounts"] }>("workspace")).accounts.find((candidate) => candidate.code === "6000")!.id;
    // It lands on the day of the first page's last rows, with the highest number of that day.
    await act("accounting.bill.post", { id: randomUUID(), partyId: supplier, issueDate: first.rows[2]!.issueDate, lines: [{ description: "Late", quantity: "1", unitPriceMinor: "100", taxRateBps: 0, accountId: account }] });
    const rest = await all<Invoice>("lists/invoices", "limit=2", "owner", first.nextCursor);
    expect([...first.rows, ...rest].map((invoice) => invoice.id)).toEqual(before.map((invoice) => invoice.id));
    // The bill's entry and its event are newer than every row of the first pages, so the later pages do not move.
    const key = (row: Json) => row["id"] ?? row["seq"];
    for (const list of others) {
      const later = await all<Json>(list.path, "limit=2", "owner", list.first.nextCursor);
      expect([list.path, [...list.first.rows, ...later].map(key)]).toEqual([list.path, list.before.map(key)]);
      expect((await all<Json>(list.path, "limit=100")).length).toBeGreaterThan(list.before.length);
    }
  });
});
