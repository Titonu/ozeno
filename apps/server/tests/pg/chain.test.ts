import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorizedRead, ROLE_PERMISSIONS, type AuthorizedContext, type Permission, type Role } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, type TestDatabase } from "@ozeno/kernel/db/testing";
import { createOzenoApp } from "../../src/app.js";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { readChain, type Chain, type ChainStep } from "../../src/chain.js";
import { call, createUser, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";

/** specs/record-page.spec.md §3: where a record stands, over HTTP and against the tables it is read from. */

const PASSWORD = "correct horse battery";
const TENANT = "tenant-chain";
const COMPANY = "chain-1";
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse", "viewer"];

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
const accounts = new Map<string, string>();
let party = "";
let product = "";

const scope = (role: string, company = COMPANY) => ({ cookie: cookies[role], tenant: TENANT, company });

async function ok(action: string, input: unknown, role = "owner"): Promise<Record<string, unknown>> {
  const res = await call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, ...scope(role) });
  const body = (await res.json()) as Record<string, unknown>;
  expect([action, res.status, body["error"]]).toEqual([action, 200, undefined]);
  return body;
}

const chainOf = (kind: string, id: string, role = "owner", company = COMPANY) => call(app, `/api/v1/records/${kind}/${id}/chain`, scope(role, company));

async function chain(kind: string, id: string, role = "owner"): Promise<Chain> {
  const res = await chainOf(kind, id, role);
  expect([kind, role, res.status]).toEqual([kind, role, 200]);
  return (await res.json()) as Chain;
}

const step = <S extends ChainStep["step"]>(found: Chain, name: S) => found.steps.find((candidate) => candidate.step === name) as Record<string, unknown> | undefined;

async function one<T>(sql: string, params: readonly unknown[]): Promise<T> {
  return (await test.owner.query(sql, [...params])).rows[0] as T;
}

/** A confirmed sales order: each line is [quantity, moves stock]. */
async function sale(lines: readonly (readonly [quantity: string, goods: boolean])[]): Promise<string> {
  const id = randomUUID();
  await ok("crm.order.create", {
    id,
    partyId: party,
    orderDate: "2026-07-10",
    lines: lines.map(([quantity, goods]) => ({ ...(goods ? { productId: product } : {}), description: goods ? "Bolt" : "Work", quantity, unitPriceMinor: "900", taxRateBps: 1100 })),
  });
  await ok("crm.order.confirm", { orderId: id, confirmedDate: "2026-07-10" });
  return id;
}

/** A confirmed purchase order with one line per quantity, and its line ids in order. */
async function purchase(quantities: readonly string[]): Promise<{ readonly id: string; readonly lines: readonly string[] }> {
  const id = randomUUID();
  await ok("purchase.order.create", { id, vendorPartyId: party, orderDate: "2026-07-10", lines: quantities.map((quantity) => ({ productId: product, quantity, unitPriceMinor: "500", taxRateBps: 0 })) });
  await ok("purchase.order.confirm", { orderId: id, confirmedDate: "2026-07-10" });
  const found = await test.owner.query<{ line_id: string }>("SELECT line_id FROM ozeno.purchase_order_lines WHERE company_id = $1 AND order_id = $2 ORDER BY line_no", [COMPANY, id]);
  return { id, lines: found.rows.map((row) => row.line_id) };
}

const pay = (invoiceId: string, amountMinor: string) => ok("accounting.payment.record", { id: randomUUID(), invoiceId, amountMinor, paymentDate: "2026-07-20", accountId: accounts.get("1000") });

/** What the tables say, summed by the database. */
async function inTables(invoiceIds: readonly string[]) {
  return one<{ total: string; received: string }>(
    `SELECT (SELECT coalesce(sum(grand_total), 0) * 100 FROM ozeno.invoices WHERE company_id = $1 AND id = ANY($2) AND status <> 'voided')::bigint::text AS total,
            (SELECT coalesce(sum(amount), 0) * 100 FROM ozeno.settlements WHERE company_id = $1 AND invoice_id = ANY($2) AND reversed_on IS NULL)::bigint::text AS received`,
    [COMPANY, invoiceIds],
  );
}

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, secureCookies: false, log: () => undefined }));
  for (const company of [COMPANY, "chain-other"]) {
    await provisionCompany(test, TENANT, company, company);
  }
  for (const role of ROLES) {
    const user = await createUser(test, `${role}@chain.test`, PASSWORD);
    await grant(test, user, TENANT, COMPANY, role);
    await grant(test, user, TENANT, "chain-other", role);
    cookies[role] = await signIn(app, `${role}@chain.test`, PASSWORD);
  }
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
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

describe("I-CHAIN-1: the strip's counts and amounts are those of the tables", () => {
  it("for a sales order at every stage", async () => {
    const id = await sale([["3", true], ["2", true], ["1", false]]);
    expect((await chain("sales_order", id)).steps).toEqual([
      { step: "order", kind: "sales_order", here: true, id, number: expect.any(String) as unknown, status: "confirmed", date: "2026-07-10" },
      { step: "delivery", state: "none", done: 0, of: 2 },
      { step: "invoice", here: false, documents: [] },
      { step: "payment", state: "not_due" },
    ]);

    await ok("crm.order.deliver_line", { id: randomUUID(), orderId: id, lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" });
    expect(step(await chain("sales_order", id), "delivery")).toEqual({ step: "delivery", state: "part", done: 0, of: 2 });
    await ok("crm.order.deliver_line", { id: randomUUID(), orderId: id, lineNo: 1, quantity: "2", deliveryDate: "2026-07-13" });
    expect(step(await chain("sales_order", id), "delivery")).toEqual({ step: "delivery", state: "part", done: 1, of: 2 });

    await ok("crm.order.invoice_and_post", { orderId: id, issueDate: "2026-07-16", dueDate: "2026-08-15" });
    const { invoice_id: invoiceId } = await one<{ invoice_id: string }>("SELECT invoice_id FROM ozeno.sales_orders WHERE id = $1", [id]);
    const posted = await chain("sales_order", id);
    const tables = await inTables([invoiceId]);
    expect(step(posted, "invoice")).toEqual({ step: "invoice", here: false, documents: [{ id: invoiceId, number: expect.any(String) as unknown, direction: "customer_invoice", status: "posted", total: { minorUnits: tables.total, currency: "USD", scale: 2 } }] });
    expect(step(posted, "payment")).toEqual({ step: "payment", state: "none", received: { minorUnits: "0", currency: "USD", scale: 2 }, open: { minorUnits: tables.total, currency: "USD", scale: 2 }, dueDate: "2026-08-15" });

    await pay(invoiceId, "1000");
    expect(step(await chain("sales_order", id), "payment")).toMatchObject({ state: "part", received: { minorUnits: "1000" }, open: { minorUnits: String(BigInt(tables.total) - 1000n) }, dueDate: "2026-08-15" });
    await pay(invoiceId, String(BigInt(tables.total) - 1000n));
    const paid = step(await chain("sales_order", id), "payment");
    expect(paid).toEqual({ step: "payment", state: "paid", received: { minorUnits: tables.total, currency: "USD", scale: 2 }, open: { minorUnits: "0", currency: "USD", scale: 2 } });

    await ok("crm.order.deliver_line", { id: randomUUID(), orderId: id, lineNo: 2, quantity: "2", deliveryDate: "2026-07-14" });
    expect(step(await chain("sales_order", id), "delivery")).toEqual({ step: "delivery", state: "all", done: 2, of: 2 });

    // The invoice's own page shows the same chain, without the delivery, and marks itself.
    expect((await chain("invoice", invoiceId)).steps.map((found) => [found.step, "here" in found ? found.here : undefined])).toEqual([["order", false], ["invoice", true], ["payment", undefined]]);
  });

  it("for generated sales orders delivered in parts, also in fractions", async () => {
    const line = fc.record({ ordered: fc.integer({ min: 1, max: 40 }), goods: fc.boolean(), parts: fc.array(fc.integer({ min: 1, max: 40 }), { maxLength: 3 }) });
    await fc.assert(
      fc.asyncProperty(fc.array(line, { minLength: 1, maxLength: 3 }), async (plan) => {
        // Tenths, so that sums such as 0.1 + 0.2 must equal 0.3 exactly.
        const tenths = (value: number) => `${Math.floor(value / 10)}.${value % 10}`;
        const id = await sale(plan.map((wanted) => [tenths(wanted.ordered), wanted.goods]));
        for (const [index, wanted] of plan.entries()) {
          let left = wanted.goods ? wanted.ordered : 0;
          for (const part of wanted.parts) {
            const quantity = Math.min(part, left);
            if (quantity > 0) {
              await ok("crm.order.deliver_line", { id: randomUUID(), orderId: id, lineNo: index + 1, quantity: tenths(quantity), deliveryDate: "2026-07-12" });
              left -= quantity;
            }
          }
        }
        const counts = await one<{ of: number; done: number }>(
          `SELECT count(*)::int AS of,
                  (count(*) FILTER (WHERE (SELECT coalesce(sum(m.quantity), 0) FROM ozeno.stock_moves m WHERE m.company_id = l.company_id AND m.sales_order_id = l.order_id AND m.sales_line_no = l.line_no) = l.quantity))::int AS done
             FROM ozeno.sales_order_lines l WHERE l.company_id = $1 AND l.order_id = $2 AND l.product_id IS NOT NULL`,
          [COMPANY, id],
        );
        const found = step(await chain("sales_order", id), "delivery") as { state: string; done: number; of: number };
        expect({ of: found.of, done: found.done }).toEqual(counts);
        const started = plan.some((wanted) => wanted.goods && wanted.parts.length > 0);
        expect(found.state).toBe(counts.of === 0 ? "not_needed" : counts.done === counts.of ? "all" : started ? "part" : "none");
      }),
      { numRuns: 12 },
    );
  }, 240_000);

  it("leaves a reversed payment out of what was received", async () => {
    const id = await sale([["1", false]]);
    await ok("crm.order.invoice_and_post", { orderId: id, issueDate: "2026-07-16", dueDate: "2026-08-15" });
    const { invoice_id: invoiceId } = await one<{ invoice_id: string }>("SELECT invoice_id FROM ozeno.sales_orders WHERE id = $1", [id]);
    const { total } = await inTables([invoiceId]);
    const first = randomUUID();
    await ok("accounting.payment.record", { id: first, invoiceId, amountMinor: "300", paymentDate: "2026-07-20", accountId: accounts.get("1000") });
    await pay(invoiceId, "200");
    expect(step(await chain("sales_order", id), "payment")).toMatchObject({ state: "part", received: { minorUnits: "500" } });
    await ok("accounting.payment.reverse", { paymentId: first, reversalDate: "2026-07-21" });
    const tables = await inTables([invoiceId]);
    expect(tables.received).toBe("200");
    expect(step(await chain("sales_order", id), "payment")).toMatchObject({ state: "part", received: { minorUnits: "200" }, open: { minorUnits: String(BigInt(total) - 200n) }, dueDate: "2026-08-15" });
    const second = await one<{ entry_id: string }>("SELECT entry_id FROM ozeno.settlements WHERE invoice_id = $1 AND reversed_on IS NULL", [invoiceId]);
    await ok("accounting.payment.reverse", { paymentId: second.entry_id, reversalDate: "2026-07-21" });
    expect(step(await chain("sales_order", id), "payment")).toMatchObject({ state: "none", received: { minorUnits: "0" }, open: { minorUnits: total } });
  });

  it("for an order with nothing to deliver, and one whose invoice was voided", async () => {
    const id = await sale([["1", false]]);
    expect(step(await chain("sales_order", id), "delivery")).toEqual({ step: "delivery", state: "not_needed", done: 0, of: 0 });
    await ok("crm.order.invoice_and_post", { orderId: id, issueDate: "2026-07-16" });
    const { invoice_id: invoiceId } = await one<{ invoice_id: string }>("SELECT invoice_id FROM ozeno.sales_orders WHERE id = $1", [id]);
    await ok("accounting.invoice.void", { invoiceId, voidDate: "2026-07-17" });
    const voided = await chain("sales_order", id);
    expect(step(voided, "order")).toMatchObject({ status: "invoiced" });
    expect(step(voided, "invoice")).toMatchObject({ documents: [{ id: invoiceId, status: "voided" }] });
    expect(step(voided, "payment")).toEqual({ step: "payment", state: "not_due" });
  });

  it("for generated purchase orders with receipts, bills and payments", async () => {
    const line = fc.record({ ordered: fc.integer({ min: 1, max: 9 }), received: fc.integer({ min: 0, max: 9 }), billed: fc.integer({ min: 0, max: 9 }) });
    await fc.assert(
      fc.asyncProperty(fc.array(line, { minLength: 1, maxLength: 3 }), fc.integer({ min: 0, max: 100 }), async (plan, paidPercent) => {
        const order = await purchase(plan.map((wanted) => String(wanted.ordered)));
        const bills: string[] = [];
        for (const [index, wanted] of plan.entries()) {
          const received = Math.min(wanted.received, wanted.ordered);
          const billed = Math.min(wanted.billed, received);
          if (received > 0) {
            await ok("purchase.order.receive_line", { orderId: order.id, lineId: order.lines[index], quantity: String(received), receiveDate: "2026-07-12" });
          }
          if (billed > 0) {
            await ok("purchase.order.bill_and_post", { orderId: order.id, issueDate: "2026-07-13", dueDate: `2026-08-${10 + index}`, lines: [{ lineId: order.lines[index], billedQty: String(billed), billedUnitPriceMinor: "500" }] });
            const made = await test.owner.query<{ invoice_id: string }>("SELECT DISTINCT invoice_id FROM ozeno.purchase_bill_lines WHERE company_id = $1 AND order_id = $2", [COMPANY, order.id]);
            bills.push(...made.rows.map((row) => row.invoice_id).filter((id) => !bills.includes(id)));
          }
        }
        const [firstBill] = bills;
        if (firstBill !== undefined && paidPercent > 0) {
          const { total } = await inTables([firstBill]);
          const amount = (BigInt(total) * BigInt(paidPercent)) / 100n;
          if (amount > 0n) {
            await pay(firstBill, amount.toString());
          }
        }

        const found = await chain("purchase_order", order.id);
        const counts = await one<{ of: number; done: number }>(
          `SELECT count(*)::int AS of,
                  (count(*) FILTER (WHERE (SELECT coalesce(sum(m.quantity), 0) FROM ozeno.stock_moves m WHERE m.company_id = l.company_id AND m.purchase_order_id = l.order_id AND m.purchase_line_id = l.line_id) = l.ordered_qty))::int AS done
             FROM ozeno.purchase_order_lines l WHERE l.company_id = $1 AND l.order_id = $2`,
          [COMPANY, order.id],
        );
        expect(step(found, "receipt")).toMatchObject(counts);
        const tables = await inTables(bills);
        const billStep = step(found, "bill") as { documents: { id: string; total: { minorUnits: string } }[]; total?: { minorUnits: string } };
        expect(billStep.documents.map((document) => document.id).sort()).toEqual([...bills].sort());
        expect(billStep.documents.reduce((sum, document) => sum + BigInt(document.total.minorUnits), 0n).toString()).toBe(tables.total);
        expect(billStep.total?.minorUnits).toBe(bills.length > 1 ? tables.total : undefined);
        const payment = step(found, "payment") as { state: string; received?: { minorUnits: string }; open?: { minorUnits: string } };
        if (bills.length === 0) {
          expect(payment).toEqual({ step: "payment", state: "not_due" });
        } else {
          expect([payment.received?.minorUnits, payment.open?.minorUnits]).toEqual([tables.received, (BigInt(tables.total) - BigInt(tables.received)).toString()]);
          expect(payment.state).toBe(tables.received === "0" ? "none" : tables.received === tables.total ? "paid" : "part");
        }
      }),
      { numRuns: 12 },
    );
  }, 240_000);

  it("gives the earliest due date that is still open, and a bill's page counts that bill alone", async () => {
    const order = await purchase(["2", "2"]);
    const bills: string[] = [];
    for (const [index, lineId] of order.lines.entries()) {
      await ok("purchase.order.receive_line", { orderId: order.id, lineId, quantity: "2", receiveDate: "2026-07-12" });
      await ok("purchase.order.bill_and_post", { orderId: order.id, issueDate: "2026-07-13", dueDate: `2026-08-${10 + index}`, lines: [{ lineId, billedQty: "2", billedUnitPriceMinor: "500" }] });
      const made = await test.owner.query<{ invoice_id: string }>("SELECT DISTINCT invoice_id FROM ozeno.purchase_bill_lines WHERE company_id = $1 AND order_id = $2", [COMPANY, order.id]);
      bills.push(...made.rows.map((row) => row.invoice_id).filter((id) => !bills.includes(id)));
    }
    expect(step(await chain("purchase_order", order.id), "payment")).toMatchObject({ state: "none", open: { minorUnits: "2000" }, dueDate: "2026-08-10" });
    await pay(bills[0]!, "1000");
    expect(step(await chain("purchase_order", order.id), "payment")).toMatchObject({ state: "part", received: { minorUnits: "1000" }, open: { minorUnits: "1000" }, dueDate: "2026-08-11" });
    const own = await chain("invoice", bills[1]!);
    expect(own.steps.map((found) => found.step)).toEqual(["order", "bill", "payment"]);
    expect(step(own, "bill")).toMatchObject({ here: true, documents: [{ id: bills[1] }] });
    expect(step(own, "payment")).toMatchObject({ state: "none", open: { minorUnits: "1000" }, dueDate: "2026-08-11" });
  });

  it("shows a bill that belongs to no order on its own", async () => {
    const id = randomUUID();
    await ok("accounting.bill.post", { id, partyId: party, issueDate: "2026-07-10", lines: [{ description: "Rent", quantity: "1", unitPriceMinor: "10000", taxRateBps: 0, accountId: accounts.get("6000") }] });
    expect((await chain("invoice", id)).steps).toEqual([
      { step: "bill", here: true, documents: [{ id, number: expect.any(String) as unknown, direction: "vendor_bill", status: "posted", total: { minorUnits: "10000", currency: "USD", scale: 2 } }] },
      { step: "payment", state: "none", received: { minorUnits: "0", currency: "USD", scale: 2 }, open: { minorUnits: "10000", currency: "USD", scale: 2 } },
    ]);
  });
});

/** Every key a step may hold without its module's read permission. */
const BARE = new Set(["step", "here", "restricted", "told"]);

describe("I-CHAIN-2: a step holds a figure only for a role that may read its module", () => {
  let saleId = "";
  let invoiceId = "";
  let purchaseId = "";

  beforeAll(async () => {
    saleId = await sale([["2", true]]);
    await ok("crm.order.deliver_line", { id: randomUUID(), orderId: saleId, lineNo: 1, quantity: "2", deliveryDate: "2026-07-12" });
    await ok("crm.order.invoice_and_post", { orderId: saleId, issueDate: "2026-07-16", dueDate: "2026-08-15" });
    ({ invoice_id: invoiceId } = await one<{ invoice_id: string }>("SELECT invoice_id FROM ozeno.sales_orders WHERE id = $1", [saleId]));
    const order = await purchase(["2"]);
    purchaseId = order.id;
    await ok("purchase.order.receive_line", { orderId: purchaseId, lineId: order.lines[0], quantity: "2", receiveDate: "2026-07-12" });
    await ok("purchase.order.bill_and_post", { orderId: purchaseId, issueDate: "2026-07-13", lines: [{ lineId: order.lines[0], billedQty: "2", billedUnitPriceMinor: "500" }] });
  }, 120_000);

  const PAGE: Readonly<Record<string, Permission>> = { sales_order: "crm:read", purchase_order: "purchase:read", invoice: "accounting:read" };
  const STEP: Readonly<Record<string, Permission>> = { delivery: "inventory:read", receipt: "inventory:read", invoice: "accounting:read", bill: "accounting:read", payment: "accounting:read" };

  it("for every role and every page", async () => {
    const pages = { sales_order: saleId, purchase_order: purchaseId, invoice: invoiceId };
    const seen: string[] = [];
    for (const role of ROLES) {
      for (const [kind, id] of Object.entries(pages)) {
        const res = await chainOf(kind, id, role);
        if (!ROLE_PERMISSIONS[role].has(PAGE[kind]!)) {
          expect([role, kind, res.status]).toEqual([role, kind, 403]);
          continue;
        }
        expect([role, kind, res.status]).toEqual([role, kind, 200]);
        for (const found of ((await res.json()) as Chain).steps) {
          const needs = found.step === "order" ? PAGE[found.kind]! : STEP[found.step]!;
          const bare = Object.keys(found).every((key) => BARE.has(key));
          expect([role, kind, found.step, bare]).toEqual([role, kind, found.step, !ROLE_PERMISSIONS[role].has(needs)]);
          seen.push(`${role} ${kind} ${found.step} ${bare ? "bare" : "full"}`);
        }
      }
    }
    // The cases the roles make real: sales without accounting, the warehouse without accounting.
    expect(seen).toEqual(expect.arrayContaining(["sales sales_order invoice bare", "sales sales_order payment bare", "sales sales_order delivery full", "warehouse purchase_order bill bare", "warehouse purchase_order receipt full", "viewer invoice order full"]));
  });

  it("says only what the order's status already tells", async () => {
    expect((await chain("sales_order", saleId, "sales")).steps.slice(2)).toEqual([{ step: "invoice", here: false, restricted: true, told: "invoiced" }, { step: "payment", restricted: true }]);
    expect((await chain("purchase_order", purchaseId, "warehouse")).steps.slice(2)).toEqual([{ step: "bill", here: false, restricted: true, told: "billed" }, { step: "payment", restricted: true }]);
  });

  it("for permissions no role combines: no inventory, and an invoice without its order", async () => {
    const as = (permissions: readonly Permission[]): AuthorizedContext => ({ tenantId: TENANT, companyId: COMPANY, actorType: "human", actorId: "test", permissions: new Set(permissions) });
    const read = (ctx: AuthorizedContext, kind: "sales_order" | "purchase_order" | "invoice", id: string) => authorizedRead(test.app, ctx, [PAGE[kind]!], "all", (db) => readChain(db, ctx, kind, id));
    expect((await read(as(["crm:read"]), "sales_order", saleId)).steps[1]).toEqual({ step: "delivery", restricted: true });
    expect((await read(as(["purchase:read"]), "purchase_order", purchaseId)).steps[1]).toEqual({ step: "receipt", restricted: true, told: "received" });
    expect((await read(as(["accounting:read"]), "invoice", invoiceId)).steps.map((found) => found.step)).toEqual(["invoice", "payment"]);
  });

  it("answers 404 for a record of another company, 400 for another kind, and 403 to an agent", async () => {
    expect((await chainOf("sales_order", saleId, "owner", "chain-other")).status).toBe(404);
    expect((await chainOf("sales_order", randomUUID())).status).toBe(404);
    expect((await chainOf("invoice", saleId)).status).toBe(404);
    expect((await chainOf("journal_entry", saleId)).status).toBe(400);
    const { token } = (await (await call(app, "/api/v1/agents", { method: "POST", body: { name: "Bot", permissions: AGENT_PERMISSIONS }, ...scope("owner") })).json()) as { token: string };
    const res = await app.request(`/api/v1/records/sales_order/${saleId}/chain`, { headers: { authorization: `Bearer ${token}` } });
    expect([res.status, await res.json()]).toEqual([403, { error: "Not allowed for an agent" }]);
  });
});

describe("I-CHAIN-3: a pending proposal changes nothing on the strip", () => {
  it("until a person approves it", async () => {
    const id = await sale([["2", true]]);
    const before = await chain("sales_order", id);
    const { token } = (await (await call(app, "/api/v1/agents", { method: "POST", body: { name: "Shipper", permissions: AGENT_PERMISSIONS }, ...scope("owner") })).json()) as { token: string };
    const res = await app.request("/api/v1/proposals", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "crm.order.deliver_line", input: { orderId: id, lineNo: 1, quantity: "2", deliveryDate: "2026-07-12" } }),
    });
    const proposal = (await res.json()) as { id: string; status: string; preview: { version: number } };
    expect([res.status, proposal.status]).toEqual([201, "pending"]);
    // The words and numbers are those without the proposal. The step it would change carries a mark, and no other does.
    const during = await chain("sales_order", id);
    expect(during.steps.filter((found) => "proposed" in found).map((found) => found.step)).toEqual(["delivery"]);
    expect({ ...during, steps: during.steps.map(({ proposed: _proposed, ...rest }: ChainStep & { proposed?: true }) => rest) }).toEqual(before);
    const approved = await call(app, `/api/v1/proposals/${proposal.id}/approve`, { method: "POST", body: { version: proposal.preview.version }, ...scope("owner") });
    expect(approved.status).toBe(200);
    expect(step(await chain("sales_order", id), "delivery")).toEqual({ step: "delivery", state: "all", done: 1, of: 1 });
    expect((await chain("sales_order", id)).steps.some((found) => "proposed" in found)).toBe(false);
  });
});
