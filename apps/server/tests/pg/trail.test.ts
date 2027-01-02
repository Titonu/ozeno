import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendAuditRow, readNotes, readRuns, ROLE_PERMISSIONS, withCompanyTransaction, type AuthorizedContext, type Role } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, rawTx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { proposalEngine } from "../../src/actions.js";
import { createOzenoApp } from "../../src/app.js";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { sessionHash } from "../../src/auth.js";
import type { Chain } from "../../src/chain.js";
import type { NoteLine, ProposalLine, RunLine, Trail, TrailLine } from "../../src/trail.js";
import { call, createUser, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/record-page.spec.md §4: the Trail, over HTTP and against the tables it is read from. */

const PASSWORD = "correct horse battery";
const TENANT = "tenant-trail";
const COMPANY = "trail-1";
const OTHER = "trail-other";
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];
const HERE = { tenantId: TENANT, companyId: COMPANY };

let test: TestDatabase;
let app: AppHandle;
let agentToken = "";
/** What the server logged for a failure it did not expect, shown when a request that should work does not. */
const failures: unknown[] = [];
const cookies: Record<string, string> = {};
const users: Record<string, string> = {};
const accounts = new Map<string, string>();
let party = "";
let product = "";

const scope = (role: string, company = COMPANY) => ({ cookie: cookies[role], tenant: TENANT, company });
const ctxOf = (role: Role, company = COMPANY): AuthorizedContext => ({ tenantId: TENANT, companyId: company, actorType: "human", actorId: users[role]!, permissions: ROLE_PERMISSIONS[role] });

async function ok(action: string, input: unknown, role = "owner"): Promise<Record<string, unknown>> {
  const res = await call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, ...scope(role) });
  const body = (await res.json()) as Record<string, unknown>;
  expect([action, res.status, body["error"]]).toEqual([action, 200, undefined]);
  return body;
}

const trailOf = (kind: string, id: string, role = "owner", query = "", company = COMPANY) => call(app, `/api/v1/records/${kind}/${id}/trail${query}`, scope(role, company));

async function trail(kind: string, id: string, role = "owner", query = ""): Promise<Trail> {
  const res = await trailOf(kind, id, role, query);
  expect([kind, role, res.status, res.status === 200 ? [] : failures.slice(-1)]).toEqual([kind, role, 200, []]);
  return (await res.json()) as Trail;
}

/** Every page, in the order it is served. */
async function whole(kind: string, id: string, role = "owner", show = "all"): Promise<readonly TrailLine[]> {
  const lines: TrailLine[] = [];
  for (let before: number | undefined; ; ) {
    const page = await trail(kind, id, role, `?show=${show}${before === undefined ? "" : `&before=${before}`}`);
    lines.push(...page.lines);
    if (!page.older) {
      return lines;
    }
    expect(page.lines).toHaveLength(20);
    before = page.lines.at(-1)!.seq;
  }
}

async function chain(kind: string, id: string, role = "owner"): Promise<Chain> {
  const res = await call(app, `/api/v1/records/${kind}/${id}/chain`, scope(role));
  expect([kind, role, res.status]).toEqual([kind, role, 200]);
  return (await res.json()) as Chain;
}

const addNote = (kind: string, id: string, body: unknown, role = "owner", company = COMPANY) =>
  call(app, `/api/v1/records/${kind}/${id}/notes`, { method: "POST", body: typeof body === "string" ? { body } : body, ...scope(role, company) });
const removeNote = (kind: string, id: string, noteId: string, role = "owner") => call(app, `/api/v1/records/${kind}/${id}/notes/${noteId}/remove`, { method: "POST", body: {}, ...scope(role) });

async function noted(kind: string, id: string, body: string, role = "owner"): Promise<string> {
  const res = await addNote(kind, id, body, role);
  expect([role, res.status]).toEqual([role, 201]);
  return ((await res.json()) as { id: string }).id;
}

async function rows<T>(sql: string, params: readonly unknown[]): Promise<T[]> {
  return (await test.owner.query(sql, [...params])).rows as T[];
}

async function propose(action: string, input: unknown, reason?: string): Promise<{ readonly id: string; readonly preview: { readonly version: number } }> {
  const res = await app.request("/api/v1/proposals", {
    method: "POST",
    headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
    body: JSON.stringify({ action, input, ...(reason === undefined ? {} : { reason }) }),
  });
  const body = (await res.json()) as { id: string; preview: { version: number }; error?: string };
  expect([action, res.status, body.error]).toEqual([action, 201, undefined]);
  return body;
}

const approve = (proposal: { readonly id: string; readonly preview: { readonly version: number } }, role = "owner") =>
  call(app, `/api/v1/proposals/${proposal.id}/approve`, { method: "POST", body: { version: proposal.preview.version }, ...scope(role) });

/** A confirmed sales order with one line of goods. */
async function sale(quantity = "2"): Promise<string> {
  const id = randomUUID();
  await ok("crm.order.create", { id, partyId: party, orderDate: "2026-07-10", lines: [{ productId: product, description: "Bolt", quantity, unitPriceMinor: "900", taxRateBps: 1100 }] });
  await ok("crm.order.confirm", { orderId: id, confirmedDate: "2026-07-10" });
  return id;
}

const invoiceOf = async (orderId: string) => (await rows<{ invoice_id: string }>("SELECT invoice_id FROM ozeno.sales_orders WHERE id = $1", [orderId]))[0]!.invoice_id;

/** What the tables say the Trail of these records holds, for a reader who may read everything. */
async function expectedSeqs(records: readonly (readonly [entity: string, id: string])[], noteOf: readonly [entity: string, id: string]): Promise<number[]> {
  const entities = records.map(([entity]) => entity);
  const ids = records.map(([, id]) => id);
  const found = await rows<{ seq: string }>(
    `WITH chain AS (SELECT * FROM unnest($2::text[], $3::text[]) AS c(entity, record_id)),
          events AS (SELECT e.seq FROM ozeno.audit_events e JOIN chain c ON c.entity = e.entity AND c.record_id = e.record_id
                      WHERE e.company_id = $1 AND e.action NOT IN ('note', 'note_removed'))
     -- a run: a command event whose span holds one of the chain's events
     SELECT r.seq FROM ozeno.audit_events r
      WHERE r.company_id = $1 AND r.entity = 'command'
        AND EXISTS (SELECT 1 FROM events e WHERE e.seq BETWEEN (r.payload::jsonb ->> 'firstSeq')::bigint AND r.seq)
     UNION
     -- an event that no run wrote
     SELECT e.seq FROM events e
      WHERE NOT EXISTS (SELECT 1 FROM ozeno.audit_events r WHERE r.company_id = $1 AND r.entity = 'command'
                           AND e.seq BETWEEN (r.payload::jsonb ->> 'firstSeq')::bigint AND r.seq)
     UNION
     -- a proposal that was not approved, at its submission
     SELECT s.seq FROM ozeno.audit_events s JOIN ozeno.proposals p ON p.id = s.record_id AND p.company_id = s.company_id
      WHERE s.company_id = $1 AND s.entity = 'proposal' AND s.action = 'submit' AND p.status <> 'approved'
        AND EXISTS (SELECT 1 FROM ozeno.proposal_subjects b JOIN chain c ON c.entity = b.entity AND c.record_id = b.record_id WHERE b.proposal_id = p.id)
     UNION
     -- a note of the page's own record, at the event that added it
     SELECT n.seq FROM ozeno.audit_events n WHERE n.company_id = $1 AND n.entity = $4 AND n.record_id = $5 AND n.action = 'note'
     ORDER BY 1 DESC`,
    [COMPANY, entities, ids, noteOf[0], noteOf[1]],
  );
  return found.map((row) => Number(row.seq));
}

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, secureCookies: false, log: (line) => failures.push(line) }));
  for (const company of [COMPANY, OTHER]) {
    await provisionCompany(test, TENANT, company, company);
  }
  for (const role of ROLES) {
    users[role] = await createUser(test, `${role}@trail.test`, PASSWORD);
    await grant(test, users[role], TENANT, COMPANY, role);
    await grant(test, users[role], TENANT, OTHER, role);
    cookies[role] = await signIn(app, `${role}@trail.test`, PASSWORD);
  }
  // A member of the other company only, and a person who will leave this one.
  users["outsider"] = await createUser(test, "outsider@trail.test", PASSWORD);
  await grant(test, users["outsider"], TENANT, OTHER, "owner");
  cookies["outsider"] = await signIn(app, "outsider@trail.test", PASSWORD);
  users["leaver"] = await createUser(test, "leaver@trail.test", PASSWORD);
  await grant(test, users["leaver"], TENANT, COMPANY, "sales");
  cookies["leaver"] = await signIn(app, "leaver@trail.test", PASSWORD);

  await ok("company.setup", { firstMonth: "2026-07", warehouseCode: "MAIN", warehouseName: "Main" });
  const dashboard = (await (await call(app, "/api/v1/dashboard", scope("owner"))).json()) as { accounts: { id: string; code: string }[] };
  for (const account of dashboard.accounts) {
    accounts.set(account.code, account.id);
  }
  party = randomUUID();
  await ok("crm.contact.create", { id: party, kind: "organization", name: "Acme" });
  product = randomUUID();
  await ok("inventory.product.create", { id: product, sku: "BOLT", name: "Bolt", uom: "unit", costingMethod: "fifo" });
  await ok("inventory.opening_stock.post", { productId: product, quantity: "100000", unitCostMinor: "500", postingDate: "2026-07-01" });
  ({ token: agentToken } = (await (await call(app, "/api/v1/agents", { method: "POST", body: { name: "Sales agent", permissions: AGENT_PERMISSIONS }, ...scope("owner") })).json()) as { token: string });
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("a run is read in the order it was written", () => {
  it("describes a run whose events cross from two digits to three by its last event", async () => {
    const order = await sale();
    const last = async () => Number((await rows<{ seq: string }>("SELECT max(seq)::text AS seq FROM ozeno.audit_events WHERE company_id = $1", [COMPANY]))[0]!.seq);
    expect(await last()).toBeLessThan(98);
    // Events about nothing on any page, until the next run starts at 99.
    while ((await last()) < 98) {
      await withCompanyTransaction(test.owner, HERE, (db) => appendAuditRow(db, { ...HERE, actorType: "system", actorId: "ozeno" }, { entity: "padding", recordId: "none", action: "pad", payload: {} }));
    }
    await ok("crm.order.invoice_and_post", { orderId: order, issueDate: "2026-07-16", dueDate: "2026-08-15" });
    const run = await rows<{ seq: string }>("SELECT e.seq::text AS seq FROM ozeno.audit_events e WHERE e.company_id = $1 AND e.seq >= 99 ORDER BY e.seq", [COMPANY]);
    expect(run.map((row) => row.seq).slice(0, 2)).toEqual(["99", "100"]);

    const [posted, second] = (await whole("sales_order", order)) as RunLine[];
    expect(posted).toMatchObject({ what: "document_posted", record: "invoice", posted: true, seq: run.length + 98 });
    expect(second!.seq).toBeLessThan(99);
    // Sales may not read the invoice: the last thing it may read is the order being invoiced.
    expect(((await whole("sales_order", order, "sales")) as RunLine[])[0]).toMatchObject({ what: "order_invoiced", record: "sales_order", posted: true });
  });
});

describe("I-TRAIL-1: every run, proposal and note, each once, newest first", () => {
  let order = "";
  let invoice = "";

  it("shows a sales order's chain as one line for each run, proposal and note", async () => {
    order = await sale();
    await ok("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "2", deliveryDate: "2026-07-12" });
    await noted("sales_order", order, "Customer asked for Friday", "sales");
    await ok("crm.order.invoice_and_post", { orderId: order, issueDate: "2026-07-16", dueDate: "2026-08-15" });
    invoice = await invoiceOf(order);
    const rejected = await propose("accounting.payment.record", { invoiceId: invoice, amountMinor: "100", paymentDate: "2026-07-20", accountId: accounts.get("1000") }, "Too early");
    expect((await call(app, `/api/v1/proposals/${rejected.id}/reject`, { method: "POST", body: {}, ...scope("owner") })).status).toBe(200);
    const carried = await propose("accounting.payment.record", { invoiceId: invoice, amountMinor: "500", paymentDate: "2026-07-21", accountId: accounts.get("1000") }, "The bank shows it");
    expect((await approve(carried)).status).toBe(200);
    const waiting = await propose("accounting.payment.record", { invoiceId: invoice, amountMinor: "300", paymentDate: "2026-07-22", accountId: accounts.get("1000") }, "Second transfer");
    await noted("invoice", invoice, "Only on the invoice");
    // Another order's history is not this one's.
    const elsewhere = await sale("1");
    await noted("sales_order", elsewhere, "Not here");

    const lines = await whole("sales_order", order);
    const words = lines.map((line) => (line.kind === "run" ? line.what : line.kind === "proposal" ? `proposal ${line.status}` : "note"));
    expect(words).toEqual(["proposal pending", "payment", "proposal rejected", "document_posted", "note", "delivered", "order_status", "order_created"]);
    expect(lines.map((line) => line.seq)).toEqual(await expectedSeqs([["sales_order", order], ["invoice", invoice]], ["sales_order", order]));

    const [pending, paid, , posted, note, delivered, confirmed, created] = lines as [ProposalLine, RunLine, ProposalLine, RunLine, NoteLine, RunLine, RunLine, RunLine];
    expect(pending).toMatchObject({ id: waiting.id, agent: "Sales agent", reason: "Second transfer", title: "Record a payment" });
    expect(pending.subject).toMatch(/^Invoice \d+, Acme$/);
    expect(paid).toMatchObject({ record: "invoice", document: "invoice", posted: true, amount: { minorUnits: "500" }, by: { type: "person", email: "owner@trail.test" }, proposal: { id: carried.id, agent: "Sales agent" } });
    expect(posted).toMatchObject({ record: "invoice", document: "invoice", posted: true, by: { type: "person", email: "owner@trail.test" } });
    expect(posted.amount?.minorUnits).toBe("1998");
    expect(posted.proposal).toBeUndefined();
    expect(note).toMatchObject({ body: "Customer asked for Friday", removed: false, by: { type: "person", email: "sales@trail.test" } });
    expect(delivered).toMatchObject({ record: "sales_order", line: 1, posted: true });
    expect(confirmed).toMatchObject({ status: "confirmed", posted: false });
    expect(created.posted).toBe(false);

    // The invoice's page is the same chain with its own notes.
    const onInvoice = await whole("invoice", invoice);
    expect(onInvoice.map((line) => line.seq)).toEqual(await expectedSeqs([["sales_order", order], ["invoice", invoice]], ["invoice", invoice]));
    expect(onInvoice.filter((line) => line.kind === "note").map((line) => (line).body)).toEqual(["Only on the invoice"]);
  });

  it("leaves out what a role may not read, and describes a run by the last thing that role may read", async () => {
    // Sales reads orders and stock, not the books: the invoice run is the order being invoiced, the payment is not there.
    const sales = await whole("sales_order", order, "sales");
    expect(sales.map((line) => (line.kind === "run" ? line.what : line.kind))).toEqual(["order_invoiced", "note", "delivered", "order_status", "order_created"]);
    const invoiced = sales[0] as RunLine;
    expect(invoiced).toMatchObject({ record: "sales_order", posted: true });
    expect(Object.keys(invoiced).sort()).toEqual(["at", "by", "kind", "posted", "record", "seq", "what"]);
    // The viewer reads everything and sees no proposal, because a viewer could not run the action.
    const viewer = await whole("sales_order", order, "viewer");
    expect(viewer.map((line) => (line.kind === "run" ? line.what : line.kind))).toEqual(["payment", "document_posted", "note", "delivered", "order_status", "order_created"]);
    expect((viewer[0] as RunLine).proposal).toBeUndefined();
    // An accountant reads the books and the order, and may run the payment action.
    const accountant = await whole("sales_order", order, "accountant");
    expect(accountant.map((line) => line.seq)).toEqual((await whole("sales_order", order)).map((line) => line.seq));
    // The warehouse may not open a sales order or an invoice at all.
    expect((await trailOf("sales_order", order, "warehouse")).status).toBe(403);
    expect((await trailOf("invoice", invoice, "warehouse")).status).toBe(403);
    expect((await trailOf("invoice", invoice, "sales")).status).toBe(403);
  });

  it("filters by people, agents and ledger", async () => {
    const all = await whole("sales_order", order);
    const ledger = await whole("sales_order", order, "owner", "ledger");
    expect(ledger).toEqual(all.filter((line) => line.kind === "run" && line.posted));
    expect(ledger.map((line) => (line as RunLine).what)).toEqual(["payment", "document_posted", "delivered"]);
    const agents = await whole("sales_order", order, "owner", "agents");
    expect(agents).toEqual(all.filter((line) => line.kind === "proposal" || (line.kind === "run" && line.proposal !== undefined)));
    expect(agents).toHaveLength(3);
    const people = await whole("sales_order", order, "owner", "people");
    expect(people.map((line) => (line.kind === "run" ? line.what : line.kind))).toEqual(["note", "order_status", "order_created"]);
    expect((await trailOf("sales_order", order, "owner", "?show=everything")).status).toBe(400);
    expect((await trailOf("sales_order", order, "owner", "?before=0")).status).toBe(400);
    expect((await trailOf("sales_order", order, "owner", "?limit=500")).status).toBe(400);
  });

  it("pages through a long trail without a line twice or a line missing, under a filter too", async () => {
    const long = await sale("30");
    for (let n = 1; n <= 23; n++) {
      await noted("sales_order", long, `Note ${n}`, n % 2 === 0 ? "sales" : "owner");
      if (n % 4 === 0) {
        await ok("crm.order.deliver_line", { orderId: long, lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" });
      }
    }
    const first = await trail("sales_order", long);
    expect([first.lines.length, first.older]).toEqual([20, true]);
    const lines = await whole("sales_order", long);
    const seqs = lines.map((line) => line.seq);
    expect(seqs).toEqual(await expectedSeqs([["sales_order", long]], ["sales_order", long]));
    expect(seqs).toHaveLength(23 + 5 + 2);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect([...seqs].sort((a, b) => b - a)).toEqual(seqs);
    // A filter that leaves most lines out still fills its page from further back.
    const ledger = await whole("sales_order", long, "owner", "ledger");
    expect(ledger.map((line) => line.seq)).toEqual(lines.filter((line) => line.kind === "run" && line.posted).map((line) => line.seq));
    expect(ledger).toHaveLength(5);
  });

  it("shows a purchase order's receipts and bills, with the line's place in the order", async () => {
    const id = randomUUID();
    await ok("purchase.order.create", { id, vendorPartyId: party, orderDate: "2026-07-10", lines: ["3", "4"].map((quantity) => ({ productId: product, quantity, unitPriceMinor: "500", taxRateBps: 0 })) });
    await ok("purchase.order.confirm", { orderId: id, confirmedDate: "2026-07-10" });
    const lineIds = (await rows<{ line_id: string }>("SELECT line_id FROM ozeno.purchase_order_lines WHERE order_id = $1 ORDER BY line_no", [id])).map((row) => row.line_id);
    await ok("purchase.order.receive_line", { orderId: id, lineId: lineIds[1], quantity: "4", receiveDate: "2026-07-12" }, "warehouse");
    await ok("purchase.order.bill_and_post", { orderId: id, issueDate: "2026-07-15", dueDate: "2026-08-14", lines: [{ lineId: lineIds[1], billedQty: "4", billedUnitPriceMinor: "500" }] });
    const bill = (await rows<{ invoice_id: string }>("SELECT DISTINCT invoice_id FROM ozeno.purchase_bill_lines WHERE order_id = $1", [id]))[0]!.invoice_id;

    const lines = (await whole("purchase_order", id)) as RunLine[];
    expect(lines.map((line) => line.what)).toEqual(["document_posted", "received", "order_status", "order_created"]);
    expect(lines.map((line) => line.seq)).toEqual(await expectedSeqs([["purchase_order", id], ["invoice", bill]], ["purchase_order", id]));
    expect(lines[0]).toMatchObject({ record: "invoice", document: "bill", posted: true, amount: { minorUnits: "2000" } });
    expect(lines[1]).toMatchObject({ line: 2, posted: true, by: { type: "person", email: "warehouse@trail.test" } });
    // The warehouse reads the order and its stock, not the bill: the bill run is the order being matched.
    const warehouse = (await whole("purchase_order", id, "warehouse")) as RunLine[];
    expect(warehouse.map((line) => line.what)).toEqual(["bill_matched", "received", "order_status", "order_created"]);
    expect(warehouse[0]).toMatchObject({ posted: true, record: "purchase_order" });
    expect(JSON.stringify(warehouse)).not.toMatch(/amount|entryId|2000/);
    // The bill's own page is the order and that bill.
    expect((await whole("invoice", bill)).map((line) => line.seq)).toEqual(lines.map((line) => line.seq));
  });
});

describe("I-TRAIL-2: the seal is earned", () => {
  it("marks a run posted exactly when a journal entry it names is in the ledger", async () => {
    const order = await sale();
    await ok("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" });
    await ok("crm.order.invoice_and_post", { orderId: order, issueDate: "2026-07-16", dueDate: "2026-08-15" });
    const invoice = await invoiceOf(order);
    const payment = randomUUID();
    await ok("accounting.payment.record", { id: payment, invoiceId: invoice, amountMinor: "300", paymentDate: "2026-07-20", accountId: accounts.get("1000") });
    await ok("accounting.payment.reverse", { paymentId: payment, reversalDate: "2026-07-21" });
    // An event that names no entry: written outside any run, as an earlier version did, without the move's id.
    await withCompanyTransaction(test.owner, HERE, (db) =>
      appendAuditRow(db, { ...HERE, actorType: "system", actorId: "ozeno" }, { entity: "sales_order", recordId: order, action: "deliver", payload: { lineNo: 1 } }),
    );

    const lines = (await whole("sales_order", order)) as RunLine[];
    expect(lines.map((line) => [line.what, line.posted])).toEqual([
      ["delivered", false],
      ["payment_reversed", true],
      ["payment", true],
      ["document_posted", true],
      ["delivered", true],
      ["order_status", false],
      ["order_created", false],
    ]);
    expect(lines[0]).toMatchObject({ by: { type: "system" }, line: 1 });
    expect(lines[0]!.entryId).toBeUndefined();
    // Each link is an entry that exists, and is the one the tables name for that event.
    const named = await rows<{ what: string; entry_id: string }>(
      `SELECT 'payment_reversed' AS what, reversal_entry_id AS entry_id FROM ozeno.settlements WHERE invoice_id = $1
       UNION ALL SELECT 'payment', entry_id FROM ozeno.settlements WHERE invoice_id = $1
       UNION ALL SELECT 'document_posted', posted_entry_id FROM ozeno.invoices WHERE id = $1
       UNION ALL SELECT 'delivered', entry_id FROM ozeno.stock_moves WHERE sales_order_id = $2`,
      [invoice, order],
    );
    const entries = await rows<{ id: string }>("SELECT id FROM ozeno.journal_entries WHERE company_id = $1", [COMPANY]);
    for (const line of lines.filter((candidate) => candidate.posted)) {
      expect([line.what, line.entryId]).toEqual([line.what, named.find((row) => row.what === line.what)?.entry_id]);
      expect(entries.map((row) => row.id)).toContain(line.entryId);
    }
    // The seal is for everyone who is sent the run. The link and the amount are for those who read the books.
    const sales = (await whole("sales_order", order, "sales")) as RunLine[];
    expect(sales.map((line) => [line.what, line.posted])).toEqual([["delivered", false], ["order_invoiced", true], ["delivered", true], ["order_status", false], ["order_created", false]]);
    expect(JSON.stringify(sales)).not.toMatch(/entryId|amount/);
  });
});

describe("I-TRAIL-3: nothing stored is sent, and the log never holds a note's text", () => {
  it("sends only the fields of a line, and keeps the text out of every event", async () => {
    const order = await sale();
    const secret = `Secret ${randomUUID()}`;
    const noteId = randomUUID();
    expect((await addNote("sales_order", order, { id: noteId, body: secret })).status).toBe(201);
    await ok("crm.order.invoice_and_post", { orderId: order, issueDate: "2026-07-16" });
    const lines = await whole("sales_order", order);
    const allowed = new Set(["kind", "seq", "at", "by", "what", "record", "document", "number", "status", "line", "posted", "amount", "entryId", "proposal", "id", "title", "subject", "agent", "reason", "body", "removed", "mayRemove"]);
    for (const line of lines) {
      expect(Object.keys(line).filter((field) => !allowed.has(field))).toEqual([]);
    }
    const sent = JSON.stringify(lines);
    expect(sent).not.toMatch(/payload|"input"|sha256|firstSeq|partyId|invoiceId|moveId/);

    const events = await rows<{ entity: string; action: string; payload: string }>("SELECT entity, action, payload FROM ozeno.audit_events WHERE company_id = $1 AND payload LIKE $2", [COMPANY, `%${noteId}%`]);
    expect(events.map((event) => [event.entity, event.action])).toEqual([["sales_order", "note"], ["command", "run"]]);
    expect(JSON.parse(events[0]!.payload)).toEqual({ noteId });
    expect(JSON.parse(events[1]!.payload)).toMatchObject({ command: "note.add.sales_order", input: { id: noteId, recordId: order }, privateFields: ["body"] });
    expect((await rows("SELECT 1 FROM ozeno.audit_events WHERE payload LIKE $1", [`%${secret}%`])).length).toBe(0);
    // A note whose id the server chose is kept out the same way.
    const own = await noted("sales_order", order, `${secret} again`);
    expect(own).toMatch(/^[0-9a-f-]{36}$/);
    expect((await rows("SELECT 1 FROM ozeno.audit_events WHERE payload LIKE $1", [`%${secret}%`])).length).toBe(0);
  });
});

describe("I-TRAIL-4: a note is never edited, and a removed note has no text", () => {
  it("deletes the text on removal and refuses every other change, for the owner of the database too", async () => {
    const order = await sale();
    const kept = await noted("sales_order", order, "Keep me");
    const gone = await noted("sales_order", order, "Remove me");
    expect((await removeNote("sales_order", order, gone)).status).toBe(200);
    expect(await rows("SELECT body, removed_at IS NOT NULL AS removed, removed_by FROM ozeno.record_notes WHERE id = $1", [gone])).toEqual([{ body: null, removed: true, removed_by: users["owner"] }]);
    expect((await rows("SELECT 1 FROM ozeno.record_notes WHERE body LIKE '%Remove me%'", [])).length).toBe(0);
    // Removing it again changes nothing.
    expect((await removeNote("sales_order", order, gone)).status).toBe(200);
    const line = (await whole("sales_order", order)).find((candidate) => candidate.kind === "note" && candidate.id === gone) as NoteLine;
    expect(line).toMatchObject({ removed: true, mayRemove: false });
    expect("body" in line).toBe(false);

    const statements = [
      ["UPDATE ozeno.record_notes SET body = 'Other words' WHERE id = $1", kept],
      ["UPDATE ozeno.record_notes SET author_id = 'someone' WHERE id = $1", kept],
      ["UPDATE ozeno.record_notes SET record_id = 'elsewhere' WHERE id = $1", kept],
      ["UPDATE ozeno.record_notes SET body = NULL WHERE id = $1", kept],
      ["UPDATE ozeno.record_notes SET body = 'Back again', removed_at = NULL, removed_by = NULL WHERE id = $1", gone],
      ["UPDATE ozeno.record_notes SET removed_by = 'someone' WHERE id = $1", gone],
      ["DELETE FROM ozeno.record_notes WHERE id = $1", kept],
      ["DELETE FROM ozeno.record_notes WHERE id = $1", gone],
    ] as const;
    for (const [statement, id] of statements) {
      await expect(test.owner.query(statement, [id]), statement).rejects.toThrow();
      await expect(rawTx(test, HERE, (client) => client.query(statement, [id])), statement).rejects.toThrow();
    }
    await expect(test.owner.query("TRUNCATE ozeno.record_notes")).rejects.toThrow();
    // The app cannot backdate a note or write one as removed.
    await expect(rawTx(test, HERE, (client) => client.query("INSERT INTO ozeno.record_notes (tenant_id, company_id, id, entity, record_id, author_id, body, created_at) VALUES ($1, $2, 'n-x', 'sales_order', $3, 'u', 'x', '2020-01-01')", [TENANT, COMPANY, order]))).rejects.toMatchObject({ code: "42501" });
    expect(await rows("SELECT body FROM ozeno.record_notes WHERE id = $1", [kept])).toEqual([{ body: "Keep me" }]);
  });
});

describe("I-TRAIL-5: another company gets nothing", () => {
  it("answers 404 for a record of another company, and the tables show it no row", async () => {
    const order = await sale();
    await noted("sales_order", order, "Ours");
    await propose("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" });
    for (const role of ["owner", "outsider"]) {
      expect((await trailOf("sales_order", order, role, "", OTHER)).status).toBe(404);
      expect((await addNote("sales_order", order, "Theirs", role, OTHER)).status).toBe(404);
      expect((await call(app, `/api/v1/records/sales_order/${order}/chain`, scope(role, OTHER))).status).toBe(404);
    }
    // A person who is not a member of this company cannot ask for it at all.
    expect((await trailOf("sales_order", order, "outsider")).status).toBe(403);
    expect((await addNote("sales_order", order, "Theirs", "outsider")).status).toBe(403);

    const there = { tenantId: TENANT, companyId: OTHER };
    const counts = (scoped: typeof there) =>
      rawTx(test, scoped, async (client) => [
        (await client.query("SELECT 1 FROM ozeno.record_notes")).rowCount,
        (await client.query("SELECT 1 FROM ozeno.proposal_subjects")).rowCount,
      ]);
    expect(await counts(there)).toEqual([0, 0]);
    expect((await counts(HERE)).every((count) => (count ?? 0) > 0)).toBe(true);
    await expect(rawTx(test, there, (client) => client.query("INSERT INTO ozeno.record_notes (tenant_id, company_id, id, entity, record_id, author_id, body) VALUES ($1, $2, 'n-y', 'sales_order', $3, 'u', 'x')", [TENANT, COMPANY, order]))).rejects.toMatchObject({ code: "42501" });
    const other = ctxOf("owner", OTHER);
    const found = await withCompanyTransaction(test.app, other, async (db) => [
      await readRuns(db, other, [{ entity: "sales_order", recordId: order }], { limit: 50 }),
      await readNotes(db, other, { entity: "sales_order", recordId: order }, { limit: 50 }),
      await proposalEngine.onRecords(db, other, { records: [{ entity: "sales_order", recordId: order }] }),
    ]);
    expect(found).toEqual([[], [], []]);
  });

  it("writes a proposal's subjects only with the proposal", async () => {
    const order = await sale();
    const proposal = await propose("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" });
    expect(await rows("SELECT entity, record_id, step FROM ozeno.proposal_subjects WHERE proposal_id = $1", [proposal.id])).toEqual([{ entity: "sales_order", record_id: order, step: "goods" }]);
    const later = "INSERT INTO ozeno.proposal_subjects (tenant_id, company_id, proposal_id, entity, record_id, step) VALUES ($1, $2, $3, 'invoice', 'other', 'payment')";
    await expect(rawTx(test, HERE, (client) => client.query(later, [TENANT, COMPANY, proposal.id]))).rejects.toMatchObject({ code: "23514" });
    await expect(test.owner.query("UPDATE ozeno.proposal_subjects SET step = 'order' WHERE proposal_id = $1", [proposal.id])).rejects.toThrow();
    await expect(test.owner.query("DELETE FROM ozeno.proposal_subjects WHERE proposal_id = $1", [proposal.id])).rejects.toThrow();
  });
});

describe("I-TRAIL-6: a proposal shows only to those the proposal route would show it to", () => {
  it("as a line, as a chip and as the words on the run it became", async () => {
    const order = await sale();
    // Delivering needs inventory:write, which sales and the viewer do not hold.
    const proposal = await propose("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "2", deliveryDate: "2026-07-12" }, "Stock is ready");
    const seen: Record<string, boolean> = {};
    for (const role of ["owner", "accountant", "sales", "viewer"] as const) {
      seen[role] = (await call(app, `/api/v1/proposals/${proposal.id}`, scope(role))).status === 200;
      const lines = await whole("sales_order", order, role);
      expect([role, lines.some((line) => line.kind === "proposal")]).toEqual([role, seen[role]]);
      expect([role, JSON.stringify(lines).includes(proposal.id)]).toEqual([role, seen[role]]);
      expect([role, (await chain("sales_order", order, role)).steps.filter((step) => "proposed" in step).map((step) => step.step)]).toEqual([role, seen[role] ? ["delivery"] : []]);
      // Under the agents filter, a person who may not see it gets an empty trail, not a hint.
      expect([role, (await whole("sales_order", order, role, "agents")).length]).toEqual([role, seen[role] ? 1 : 0]);
    }
    expect(seen).toEqual({ owner: true, accountant: false, sales: false, viewer: false });

    expect((await approve(proposal)).status).toBe(200);
    for (const role of ["owner", "accountant", "sales", "viewer"] as const) {
      const lines = await whole("sales_order", order, role);
      expect(lines.some((line) => line.kind === "proposal")).toBe(false);
      const run = lines[0] as RunLine;
      expect([role, run.what, run.by]).toEqual([role, "delivered", { type: "person", email: "owner@trail.test" }]);
      expect([role, run.proposal]).toEqual([role, seen[role] ? { id: proposal.id, agent: "Sales agent" } : undefined]);
      expect([role, JSON.stringify(lines).includes("Sales agent")]).toEqual([role, seen[role]]);
      expect((await chain("sales_order", order, role)).steps.some((step) => "proposed" in step)).toBe(false);
    }
  });

  it("shows the run of a proposal that named no record, with its words, to those who may see it", async () => {
    // A supplier bill is new when it is proposed, so the proposal is about no record yet.
    const billId = randomUUID();
    const proposal = await propose("accounting.bill.post", { id: billId, partyId: party, issueDate: "2026-07-15", dueDate: "2026-08-14", lines: [{ description: "Rent", quantity: "1", unitPriceMinor: "5000", taxRateBps: 0, accountId: accounts.get("6000") ?? [...accounts.values()].at(-1) }] });
    expect(await rows("SELECT 1 FROM ozeno.proposal_subjects WHERE proposal_id = $1", [proposal.id])).toEqual([]);
    const approved = await approve(proposal);
    expect(approved.status).toBe(200);
    const bill = (await rows<{ id: string }>("SELECT id FROM ozeno.invoices WHERE id = $1", [billId]))[0]!.id;
    expect(((await whole("invoice", bill))[0] as RunLine).proposal).toEqual({ id: proposal.id, agent: "Sales agent" });
    expect(((await whole("invoice", bill, "viewer"))[0] as RunLine).proposal).toBeUndefined();
  });
});

describe("I-TRAIL-7: who may write and remove a note", () => {
  it("needs the record, its read permission, and one permission that is not a read", async () => {
    const order = await sale();
    expect((await addNote("sales_order", randomUUID(), "No such order")).status).toBe(404);
    expect((await addNote("invoice", order, "An order is not an invoice")).status).toBe(404);
    expect((await addNote("journal_entry", order, "No such kind")).status).toBe(400);
    const status: Record<string, number> = {};
    for (const role of ROLES) {
      status[role] = (await addNote("sales_order", order, `From ${role}`, role)).status;
    }
    // The warehouse may not read a sales order. The viewer reads it and holds only read permissions.
    expect(status).toEqual({ owner: 201, accountant: 201, sales: 201, warehouse: 403, viewer: 403 });
    expect((await rows("SELECT 1 FROM ozeno.record_notes WHERE record_id = $1", [order])).length).toBe(3);
    for (const role of ["owner", "accountant", "sales", "viewer"] as const) {
      const page = await trail("sales_order", order, role);
      expect([role, page.mayWrite]).toEqual([role, role !== "viewer"]);
      expect(page.lines.filter((line) => line.kind === "note").map((line) => (line).body)).toEqual(["From sales", "From accountant", "From owner"]);
    }
    for (const body of ["", "   \n ", "x".repeat(2001), 7, null]) {
      expect([JSON.stringify(body).slice(0, 12), (await addNote("sales_order", order, { body })).status]).toEqual([JSON.stringify(body).slice(0, 12), 400]);
    }
    expect((await addNote("sales_order", order, { body: "Fine", authorId: "someone" })).status).toBe(400);
    expect((await addNote("sales_order", order, "x".repeat(2000))).status).toBe(201);
    // The same request sent twice adds one note.
    const id = randomUUID();
    expect((await addNote("sales_order", order, { id, body: "Once" })).status).toBe(201);
    expect((await addNote("sales_order", order, { id, body: "Once" })).status).not.toBe(201);
    expect((await rows("SELECT 1 FROM ozeno.record_notes WHERE id = $1", [id])).length).toBe(1);
  });

  it("lets the author and a role with members:manage remove it, and nobody else", async () => {
    const order = await sale();
    const bySales = await noted("sales_order", order, "Sales wrote this", "sales");
    const byAccountant = await noted("sales_order", order, "The accountant wrote this", "accountant");
    const byOwner = await noted("sales_order", order, "The owner wrote this");
    const mayRemove = async (role: string) => Object.fromEntries((await trail("sales_order", order, role)).lines.filter((line) => line.kind === "note").map((line) => [(line).id, (line).mayRemove]));
    expect(await mayRemove("sales")).toEqual({ [bySales]: true, [byAccountant]: false, [byOwner]: false });
    expect(await mayRemove("viewer")).toEqual({ [bySales]: false, [byAccountant]: false, [byOwner]: false });
    expect(await mayRemove("owner")).toEqual({ [bySales]: true, [byAccountant]: true, [byOwner]: true });

    expect((await removeNote("sales_order", order, byAccountant, "sales")).status).toBe(403);
    expect((await removeNote("sales_order", order, byOwner, "accountant")).status).toBe(403);
    expect((await removeNote("sales_order", order, bySales, "viewer")).status).toBe(403);
    expect((await removeNote("sales_order", order, bySales, "warehouse")).status).toBe(403);
    expect((await removeNote("sales_order", order, randomUUID(), "owner")).status).toBe(404);
    // A note is removed on its own record, not through another one.
    const elsewhere = await sale();
    expect((await removeNote("sales_order", elsewhere, bySales, "owner")).status).toBe(404);
    expect((await rows("SELECT 1 FROM ozeno.record_notes WHERE record_id = $1 AND removed_at IS NOT NULL", [order])).length).toBe(0);

    expect((await removeNote("sales_order", order, bySales, "sales")).status).toBe(200);
    expect((await removeNote("sales_order", order, byAccountant, "owner")).status).toBe(200);
    expect(await rows("SELECT id, removed_by FROM ozeno.record_notes WHERE record_id = $1 AND removed_at IS NOT NULL ORDER BY removed_at", [order])).toEqual([
      { id: bySales, removed_by: users["sales"] },
      { id: byAccountant, removed_by: users["owner"] },
    ]);
    const events = await rows<{ action: string; payload: string }>("SELECT action, payload FROM ozeno.audit_events WHERE company_id = $1 AND entity = 'sales_order' AND record_id = $2 AND action = 'note_removed' ORDER BY seq", [COMPANY, order]);
    expect(events.map((event) => JSON.parse(event.payload) as unknown)).toEqual([{ noteId: bySales }, { noteId: byAccountant }]);
    // The line stays where it was, without its text.
    expect((await trail("sales_order", order)).lines.filter((line) => line.kind === "note").map((line) => [(line).id, (line).removed, (line).body])).toEqual([
      [byOwner, false, "The owner wrote this"],
      [byAccountant, true, undefined],
      [bySales, true, undefined],
    ]);
  });
});

describe("I-TRAIL-8: an agent has no way to the Trail or to notes", () => {
  it("is refused on the chain, trail and note routes, and no action writes a note", async () => {
    const order = await sale();
    const noteId = await noted("sales_order", order, "For people");
    const asAgent = (path: string, method: "GET" | "POST" = "GET") =>
      app.request(path, { method, headers: { authorization: `Bearer ${agentToken}`, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: JSON.stringify({ body: "From an agent" }) } : {}) });
    const base = `/api/v1/records/sales_order/${order}`;
    for (const [path, method] of [[`${base}/chain`, "GET"], [`${base}/trail`, "GET"], [`${base}/notes`, "POST"], [`${base}/notes/${noteId}/remove`, "POST"]] as const) {
      const res = await asAgent(path, method);
      expect([path, res.status, await res.json()]).toEqual([path, 403, { error: "Not allowed for an agent" }]);
    }
    const listed = (await (await asAgent("/api/v1/actions")).json()) as { actions: { name: string }[] };
    expect(listed.actions.length).toBeGreaterThan(10);
    expect(listed.actions.filter((action) => action.name.includes("note"))).toEqual([]);
    for (const name of ["note.add.sales_order", "note.remove.sales_order", "note.add.invoice"]) {
      const proposed = await app.request("/api/v1/proposals", { method: "POST", headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" }, body: JSON.stringify({ action: name, input: { recordId: order, body: "x", noteId } }) });
      expect([name, proposed.status]).toEqual([name, 404]);
      expect([name, (await call(app, `/api/v1/actions/${name}`, { method: "POST", body: { recordId: order, body: "x", noteId }, ...scope("owner") })).status]).toEqual([name, 404]);
    }
    expect(await rows("SELECT body FROM ozeno.record_notes WHERE record_id = $1", [order])).toEqual([{ body: "For people" }]);
    // The actions that are about a record with a page are the ones that say so.
    const about = await rows<{ action: string }>("SELECT DISTINCT p.action FROM ozeno.proposals p JOIN ozeno.proposal_subjects s ON s.proposal_id = p.id WHERE p.company_id = $1 ORDER BY 1", [COMPANY]);
    expect(about.map((row) => row.action)).toEqual(["accounting.payment.record", "crm.order.deliver_line"]);
  });
});

describe("I-TRAIL-9: a trail read does not read the company's history", () => {
  it("touches a number of audit rows that follows the chain, not the company", async () => {
    const order = await sale();
    await ok("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" });
    await noted("sales_order", order, "A note");
    await propose("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "1", deliveryDate: "2026-07-13" });
    const ctx = ctxOf("owner");
    const records = [{ entity: "sales_order", recordId: order }];
    const touched = () =>
      withCompanyTransaction(test.owner, HERE, async (db) => {
        const read = async () => (await db.execute<{ scans: string; rows: string }>(sql`SELECT seq_scan::text AS scans, (seq_tup_read + idx_tup_fetch)::text AS rows FROM pg_stat_xact_user_tables WHERE relname = 'audit_events'`)).rows[0]!;
        const before = await read();
        const runs = await readRuns(db, ctx, records, { limit: 50 });
        const notes = await readNotes(db, ctx, records[0]!, { limit: 50 });
        const proposals = await proposalEngine.onRecords(db, ctx, { records });
        const after = await read();
        return { lines: runs.length + notes.length + proposals.length, scans: Number(after.scans) - Number(before.scans), rows: Number(after.rows) - Number(before.rows) };
      });

    // History that has nothing to do with the order: two thousand more events.
    const grow = (count: number) =>
      withCompanyTransaction(test.owner, HERE, async (db) => {
        for (let n = 0; n < count; n++) {
          await appendAuditRow(db, { ...HERE, actorType: "system", actorId: "ozeno" }, n % 5 === 0 ? { entity: "command", recordId: "noise.run", action: "run", payload: { command: "noise.run", input: {} } } : { entity: "noise", recordId: `n-${n % 40}`, action: "touch", payload: {} });
        }
      });
    await grow(1000);
    await test.owner.query("ANALYZE ozeno.audit_events");
    const small = await touched();
    await grow(2000);
    await test.owner.query("ANALYZE ozeno.audit_events");
    const large = await touched();

    const total = Number((await rows<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.audit_events WHERE company_id = $1", [COMPANY]))[0]!.n);
    expect(total).toBeGreaterThan(3000);
    expect(large.lines).toBe(5);
    expect(large.lines).toBe(small.lines);
    // No scan of the whole table, and no more rows than before although the company's history tripled.
    expect([small.scans, large.scans]).toEqual([0, 0]);
    expect(large.rows).toBeLessThanOrEqual(small.rows);
    expect(large.rows).toBeLessThan(100);
  }, 240_000);
});

describe("I-TRAIL-10: member_emails gives an email only for a current member, to a member", () => {
  const emails = async (role: string, ids: readonly string[], company = COMPANY) =>
    (
      await test.app.query<{ user_id: string; email: string }>("SELECT user_id, email FROM ozeno_auth.member_emails($1, $2, $3, $4::text[]) ORDER BY email", [
        sessionHash(cookies[role]!.replace("ozeno_session=", "")),
        TENANT,
        company,
        [...ids],
      ])
    ).rows;

  it("returns the asked-for members and nobody else", async () => {
    const asked = [users["sales"]!, users["outsider"]!, randomUUID()];
    for (const role of ["owner", "viewer", "warehouse"]) {
      expect([role, await emails(role, asked)]).toEqual([role, [{ user_id: users["sales"], email: "sales@trail.test" }]]);
    }
    // Nobody is listed who was not asked for, and an empty question has an empty answer.
    expect(await emails("owner", [])).toEqual([]);
    expect(await emails("owner", [users["owner"]!])).toEqual([{ user_id: users["owner"], email: "owner@trail.test" }]);
    // A person outside the company learns nothing, also about people who are in both.
    expect(await emails("outsider", [users["sales"]!, users["owner"]!, users["outsider"]!])).toEqual([]);
    expect(await emails("outsider", [users["sales"]!, users["outsider"]!], OTHER)).toHaveLength(2);
    // Another tenant, a session that does not exist, and a list too long to be one page's actors.
    expect((await test.app.query("SELECT 1 FROM ozeno_auth.member_emails($1, 'tenant-else', $2, $3::text[])", [sessionHash(cookies["owner"]!.replace("ozeno_session=", "")), COMPANY, [users["sales"]]])).rowCount).toBe(0);
    expect((await test.app.query("SELECT 1 FROM ozeno_auth.member_emails($1, $2, $3, $4::text[])", [Buffer.alloc(32, 7), TENANT, COMPANY, [users["sales"]]])).rowCount).toBe(0);
    expect(await emails("owner", [users["sales"]!, ...Array.from({ length: 100 }, () => randomUUID())])).toEqual([]);
    expect(await emails("owner", [users["sales"]!, ...Array.from({ length: 99 }, () => randomUUID())])).toHaveLength(1);
    // The app reaches emails through the function only, and only the app may call it.
    await expect(test.app.query("SELECT email FROM ozeno_auth.users")).rejects.toMatchObject({ code: "42501" });
    const grants = await rows<{ grantee: string }>("SELECT grantee::text FROM information_schema.routine_privileges WHERE routine_schema = 'ozeno_auth' AND routine_name = 'member_emails' AND privilege_type = 'EXECUTE' ORDER BY 1", []);
    expect(grants.map((row) => row.grantee).filter((grantee) => grantee === "PUBLIC")).toEqual([]);
    expect(grants.map((row) => row.grantee)).toContain("ozeno_app");
  });

  it("shows a person who left as a former member, on runs and on notes", async () => {
    const order = randomUUID();
    await ok("crm.order.create", { id: order, partyId: party, orderDate: "2026-07-10", lines: [{ description: "Work", quantity: "1", unitPriceMinor: "900", taxRateBps: 0 }] }, "leaver");
    await addNote("sales_order", order, "Before I go", "leaver");
    const who = async () => (await whole("sales_order", order)).map((line) => (line as NoteLine | RunLine).by);
    expect(await who()).toEqual([{ type: "person", email: "leaver@trail.test" }, { type: "person", email: "leaver@trail.test" }]);
    await test.owner.query("DELETE FROM ozeno_auth.memberships WHERE user_id = $1 AND company_id = $2", [users["leaver"], COMPANY]);
    expect(await who()).toEqual([{ type: "former" }, { type: "former" }]);
    expect(JSON.stringify(await whole("sales_order", order))).not.toContain("leaver@");
    expect(await emails("owner", [users["leaver"]!])).toEqual([]);
  });
});

describe("the whole run earns the seal, and the chip is on the step that would change", () => {
  it("seals the run that posted another bill of the order, and marks the Bill step only where a bill would be added", async () => {
    const id = randomUUID();
    await ok("purchase.order.create", { id, vendorPartyId: party, orderDate: "2026-07-10", lines: ["3", "4", "5"].map((quantity) => ({ productId: product, quantity, unitPriceMinor: "500", taxRateBps: 0 })) });
    await ok("purchase.order.confirm", { orderId: id, confirmedDate: "2026-07-10" });
    const lineIds = (await rows<{ line_id: string }>("SELECT line_id FROM ozeno.purchase_order_lines WHERE order_id = $1 ORDER BY line_no", [id])).map((row) => row.line_id);
    const quantities = ["3", "4", "5"];
    const billed = (line: number, day: number) => ({ orderId: id, issueDate: `2026-07-${day}`, dueDate: "2026-08-14", lines: [{ lineId: lineIds[line], billedQty: quantities[line], billedUnitPriceMinor: "500" }] });
    for (const [line, quantity] of quantities.entries()) {
      await ok("purchase.order.receive_line", { orderId: id, lineId: lineIds[line], quantity, receiveDate: "2026-07-12" }, "warehouse");
    }
    await ok("purchase.order.bill_and_post", billed(0, 15));
    const [first] = (await rows<{ invoice_id: string }>("SELECT DISTINCT invoice_id FROM ozeno.purchase_bill_lines WHERE order_id = $1", [id])).map((row) => row.invoice_id);
    await ok("purchase.order.bill_and_post", billed(1, 16));
    const second = (await rows<{ invoice_id: string }>("SELECT DISTINCT invoice_id FROM ozeno.purchase_bill_lines WHERE order_id = $1 AND invoice_id <> $2", [id, first])).map((row) => row.invoice_id)[0]!;

    // On the first bill's page the run that posted the second bill is the order being matched, and it posted.
    const onOrder = (await whole("purchase_order", id)) as RunLine[];
    const onFirst = (await whole("invoice", first!)) as RunLine[];
    expect(onOrder.slice(0, 2).map((line) => [line.what, line.posted])).toEqual([["document_posted", true], ["document_posted", true]]);
    expect(onFirst.map((line) => line.seq)).toEqual(onOrder.map((line) => line.seq));
    expect(onFirst[0]).toMatchObject({ seq: onOrder[0]!.seq, what: "bill_matched", record: "purchase_order", posted: true });
    // It names nothing of the other bill.
    expect(onFirst[0]).not.toHaveProperty("entryId");
    expect(onFirst[0]).not.toHaveProperty("amount");
    expect(onFirst[1]).toMatchObject({ what: "document_posted", record: "invoice", posted: true });
    expect((await whole("invoice", first!, "owner", "ledger")).map((line) => line.seq)).toContain(onOrder[0]!.seq);
    expect((await whole("invoice", first!, "owner", "people")).map((line) => line.seq)).not.toContain(onOrder[0]!.seq);

    // A proposal to bill the third line adds a bill to the order. It changes neither bill that exists.
    const chip = async (kind: string, record: string) => (await chain(kind, record)).steps.filter((step) => step.proposed === true).map((step) => step.step);
    await propose("purchase.order.bill_and_post", billed(2, 17));
    expect(await chip("purchase_order", id)).toEqual(["bill"]);
    expect(await chip("invoice", first!)).toEqual([]);
    expect(await chip("invoice", second)).toEqual([]);
    // A proposal to pay the second bill is about that bill alone.
    await propose("accounting.payment.record", { invoiceId: second, amountMinor: "100", paymentDate: "2026-07-20", accountId: accounts.get("1000") });
    expect(await chip("invoice", second)).toEqual(["payment"]);
    expect(await chip("invoice", first!)).toEqual([]);
    expect(await chip("purchase_order", id)).toEqual(["bill", "payment"]);
  });
});

describe("what the review found", () => {
  it("reads the trail of a record whose input held half of a character", async () => {
    const order = randomUUID();
    // JSON sends the half as an escape; the database stores the replacement character.
    await ok("crm.order.create", { id: order, partyId: party, orderDate: "2026-07-10", lines: [{ description: "Bolt \ud83d", quantity: "1", unitPriceMinor: "900", taxRateBps: 0 }] });
    expect(await rows("SELECT pg_input_is_valid(payload, 'jsonb') AS valid FROM ozeno.audit_events WHERE company_id = $1 AND entity = 'command' ORDER BY seq DESC LIMIT 1", [COMPANY])).toEqual([{ valid: true }]);
    expect(((await whole("sales_order", order)) as RunLine[]).map((line) => line.what)).toEqual(["order_created"]);

    // A command event that is not JSON, as an earlier version could have written, stops no read.
    await withCompanyTransaction(test.owner, HERE, (db) =>
      appendAuditRow(db, { ...HERE, actorType: "system", actorId: "ozeno" }, { entity: "sales_order", recordId: order, action: "confirm", payload: { status: "confirmed" } }),
    );
    await withCompanyTransaction(test.owner, HERE, (db) =>
      appendAuditRow(db, { ...HERE, actorType: "system", actorId: "ozeno" }, { entity: "command", recordId: "old.command", action: "run", payload: { firstSeq: 1, input: "\ud83d" } }),
    );
    expect(await rows("SELECT pg_input_is_valid(payload, 'jsonb') AS valid FROM ozeno.audit_events WHERE company_id = $1 AND entity = 'command' ORDER BY seq DESC LIMIT 1", [COMPANY])).toEqual([{ valid: false }]);
    expect(((await whole("sales_order", order)) as RunLine[]).map((line) => line.what)).toEqual(["order_status", "order_created"]);
  });

  it("says Changed for an event it has no words for, to every role that may read the record", async () => {
    const order = await sale();
    await withCompanyTransaction(test.owner, HERE, (db) => appendAuditRow(db, { ...HERE, actorType: "system", actorId: "ozeno" }, { entity: "sales_order", recordId: order, action: "renamed", payload: { secret: "not sent" } }));
    for (const role of ["owner", "sales", "viewer"]) {
      const [changed] = await whole("sales_order", order, role);
      expect(changed).toMatchObject({ kind: "run", what: "changed", record: "sales_order", posted: false, by: { type: "system" } });
      expect(JSON.stringify(changed)).not.toContain("not sent");
    }
  });

  it("shows a withdrawn and an expired proposal as lines where they were submitted", async () => {
    const order = await sale();
    const input = { orderId: order, lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" };
    const withdrawn = await propose("crm.order.deliver_line", input);
    const res = await app.request(`/api/v1/proposals/${withdrawn.id}/withdraw`, { method: "POST", headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(200);
    const expired = await propose("crm.order.deliver_line", { ...input, quantity: "2" });
    await test.owner.query("ALTER TABLE ozeno.proposals DISABLE TRIGGER USER");
    await test.owner.query("UPDATE ozeno.proposals SET created_at = created_at - interval '60 days', expires_at = expires_at - interval '60 days' WHERE id = $1", [expired.id]);
    await test.owner.query("ALTER TABLE ozeno.proposals ENABLE TRIGGER USER");

    const lines = (await whole("sales_order", order)).filter((line) => line.kind === "proposal");
    expect(lines.map((line) => [line.id, line.status])).toEqual([[expired.id, "expired"], [withdrawn.id, "withdrawn"]]);
    expect((await whole("sales_order", order, "owner", "agents")).map((line) => line.seq)).toEqual(lines.map((line) => line.seq));
    // Neither waits, so neither marks a step.
    expect((await chain("sales_order", order)).steps.filter((step) => step.proposed === true)).toEqual([]);
  });

  it("keeps the runs of a person who left under People", async () => {
    const order = randomUUID();
    const gone = await createUser(test, "gone@trail.test", PASSWORD);
    await grant(test, gone, TENANT, COMPANY, "sales");
    cookies["gone"] = await signIn(app, "gone@trail.test", PASSWORD);
    await ok("crm.order.create", { id: order, partyId: party, orderDate: "2026-07-10", lines: [{ description: "Work", quantity: "1", unitPriceMinor: "900", taxRateBps: 0 }] }, "gone");
    await test.owner.query("DELETE FROM ozeno_auth.memberships WHERE user_id = $1 AND company_id = $2", [gone, COMPANY]);
    expect(await whole("sales_order", order, "owner", "people")).toMatchObject([{ what: "order_created", by: { type: "former" } }]);
  });

  it("states the records and the step for every action that is about an order, invoice or bill", async () => {
    const subjects = async (action: string, input: unknown) => {
      const proposal = await propose(action, input);
      const found = await rows<{ entity: string; record_id: string; step: string }>("SELECT entity, record_id, step FROM ozeno.proposal_subjects WHERE proposal_id = $1 ORDER BY entity, step", [proposal.id]);
      expect((await call(app, `/api/v1/proposals/${proposal.id}/reject`, { method: "POST", body: {}, ...scope("owner") })).status).toBe(200);
      return found.map((row) => [row.entity, row.record_id, row.step]);
    };
    const line = { productId: product, description: "Bolt", quantity: "2", unitPriceMinor: "900", taxRateBps: 0 };

    const draft = randomUUID();
    await ok("crm.order.create", { id: draft, partyId: party, orderDate: "2026-07-10", lines: [line] });
    expect(await subjects("crm.order.confirm", { orderId: draft, confirmedDate: "2026-07-10" })).toEqual([["sales_order", draft, "order"]]);
    expect(await subjects("crm.order.cancel", { orderId: draft })).toEqual([["sales_order", draft, "order"]]);
    const order = await sale();
    expect(await subjects("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" })).toEqual([["sales_order", order, "goods"]]);
    expect(await subjects("crm.order.invoice_and_post", { orderId: order, issueDate: "2026-07-16", dueDate: "2026-08-15" })).toEqual([["sales_order", order, "document"]]);

    const buying = randomUUID();
    await ok("purchase.order.create", { id: buying, vendorPartyId: party, orderDate: "2026-07-10", lines: [{ productId: product, quantity: "3", unitPriceMinor: "500", taxRateBps: 0 }] });
    expect(await subjects("purchase.order.confirm", { orderId: buying, confirmedDate: "2026-07-10" })).toEqual([["purchase_order", buying, "order"]]);
    expect(await subjects("purchase.order.cancel", { orderId: buying })).toEqual([["purchase_order", buying, "order"]]);
    await ok("purchase.order.confirm", { orderId: buying, confirmedDate: "2026-07-10" });
    const lineId = (await rows<{ line_id: string }>("SELECT line_id FROM ozeno.purchase_order_lines WHERE order_id = $1", [buying]))[0]!.line_id;
    expect(await subjects("purchase.order.receive_line", { orderId: buying, lineId, quantity: "3", receiveDate: "2026-07-12" })).toEqual([["purchase_order", buying, "goods"]]);
    await ok("purchase.order.receive_line", { orderId: buying, lineId, quantity: "3", receiveDate: "2026-07-12" });
    expect(await subjects("purchase.order.bill_and_post", { orderId: buying, issueDate: "2026-07-15", dueDate: "2026-08-14", lines: [{ lineId, billedQty: "3", billedUnitPriceMinor: "500" }] })).toEqual([["purchase_order", buying, "document"]]);

    await ok("crm.order.invoice_and_post", { orderId: order, issueDate: "2026-07-16", dueDate: "2026-08-15" });
    const invoice = await invoiceOf(order);
    expect(await subjects("accounting.invoice.void", { invoiceId: invoice, voidDate: "2026-07-17" })).toEqual([["invoice", invoice, "document"]]);
    const payment = randomUUID();
    expect(await subjects("accounting.payment.record", { invoiceId: invoice, amountMinor: "100", paymentDate: "2026-07-20", accountId: accounts.get("1000") })).toEqual([["invoice", invoice, "payment"]]);
    await ok("accounting.payment.record", { id: payment, invoiceId: invoice, amountMinor: "100", paymentDate: "2026-07-20", accountId: accounts.get("1000") });
    expect(await subjects("accounting.payment.reverse", { paymentId: payment, reversalDate: "2026-07-21" })).toEqual([["invoice", invoice, "payment"]]);
  });
});
