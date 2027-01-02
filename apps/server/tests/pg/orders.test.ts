import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, disposeTestDatabase, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import type { Role } from "@ozeno/kernel/db";
import { toDecimalString } from "@ozeno/kernel";
import { loadPeriods, voidInvoiceCommand } from "@ozeno/accounting/pg";
import { postStockMoveWithValuation } from "@ozeno/inventory";
import { createLocation, loadInventoryState, persistStockResult, postStockMove, requireValuationAccounts } from "@ozeno/inventory/pg";
import { sql } from "drizzle-orm";
import { createOzenoApp } from "../../src/app.js";
import { AGENT_PERMISSIONS } from "../../src/agents.js";
import { allRows, call, createUser, everyAnswer, grant, provisionCompany, signIn, type AppHandle } from "./fixtures.js";
import { wholeCompany } from "./whole-company.js";

/** specs/setup.spec.md §4 and §9 for orders, bills, payments, corrections and opening balances, over HTTP. */

const PASSWORD = "correct horse battery";
const TENANT = "tenant-orders";
const ROLES: readonly Role[] = ["owner", "accountant", "sales", "warehouse"];

interface Money {
  readonly minorUnits: string;
}
interface Settlement {
  readonly entryId: string;
  readonly reversedOn?: string;
}
interface Invoice {
  readonly id: string;
  readonly number?: string;
  readonly direction: "customer_invoice" | "vendor_bill";
  readonly status: string;
  readonly total: Money;
  readonly unpaid: Money;
  readonly isMatched: boolean;
  readonly dueDate?: string;
  readonly settlements?: readonly Settlement[];
}
interface Entry {
  readonly id: string;
  readonly number: string;
  readonly memo?: string;
  readonly lines: readonly { readonly accountId: string; readonly memo?: string; readonly debit: Money; readonly credit: Money }[];
}
interface TrialBalance {
  readonly isBalanced: boolean;
  readonly accounts: readonly { readonly accountId: string; readonly netDebitMinusCredit: string }[];
}
type SalesOrder = { readonly id: string; readonly number: string; readonly status: string; readonly total: Money; readonly lines: readonly { readonly productId?: string; readonly quantity: string; readonly deliveredQty?: string }[] };
type PurchaseOrder = { readonly id: string; readonly number: string; readonly status: string; readonly lines: readonly { readonly lineId: string; readonly unitPrice: Money }[] };
interface Dashboard {
  readonly accounts: readonly { readonly id: string; readonly code: string }[];
  readonly invoices: readonly Invoice[];
  readonly journalEntries: readonly Entry[];
  readonly trialBalance: TrialBalance;
  readonly salesOrders: readonly SalesOrder[];
  readonly purchaseOrders: readonly PurchaseOrder[];
  readonly inventory: { readonly valuationLayers: readonly { readonly remainingQty: string; readonly unitCost: Money; readonly remainingValue?: Money }[] };
}

type Stock = { readonly productId: string; readonly locationId: string; readonly onHand: string };

let test: TestDatabase;
let app: AppHandle;
const cookies: Record<string, string> = {};
const users: Record<string, string> = {};
let companies = 0;

/** One company that was set up through the API, with a contact and a product. */
class Company {
  readonly accounts = new Map<string, string>();
  party = "";
  product = "";

  constructor(readonly id: string) {}

  run(action: string, input: unknown, role: string = "owner"): Promise<Response> {
    return call(app, `/api/v1/actions/${action}`, { method: "POST", body: input, cookie: cookies[role], tenant: TENANT, company: this.id });
  }
  async ok(action: string, input: unknown, role?: string): Promise<Record<string, unknown>> {
    const res = await this.run(action, input, role);
    const body = (await res.json()) as Record<string, unknown>;
    expect([action, res.status, body["error"]]).toEqual([action, 200, undefined]);
    return body;
  }
  async refused(action: string, input: unknown, status: number, error: RegExp, field?: string): Promise<void> {
    const before = await this.state();
    const res = await this.run(action, input);
    const body = (await res.json()) as { error: string; field?: string };
    expect([action, res.status, body]).toEqual([action, status, { error: expect.stringMatching(error) as unknown, ...(field === undefined ? {} : { field }) }]);
    expect(await this.state()).toBe(before);
  }
  session(role = "owner") {
    return { cookie: cookies[role], tenant: TENANT, company: this.id };
  }
  async read<T>(path: string, role?: string): Promise<T> {
    const res = await call(app, `/api/v1/${path}`, this.session(role));
    expect([path, res.status]).toEqual([path, 200]);
    return (await res.json()) as T;
  }
  rows<T>(list: string, role?: string): Promise<readonly T[]> {
    return allRows<T>(app, `lists/${list}`, this.session(role));
  }
  /** Every record of a list, whole, in the order of the list. */
  async records<T>(list: string, kind: string): Promise<readonly T[]> {
    const rows = await this.rows<{ id: string }>(list);
    return Promise.all(rows.map((row) => this.read<T>(`records/${kind}/${row.id}`)));
  }
  invoices(): Promise<readonly Invoice[]> {
    return this.records("invoices", "invoice");
  }
  journal(): Promise<readonly Entry[]> {
    return this.records("journal", "journal_entry");
  }
  salesOrders(): Promise<readonly SalesOrder[]> {
    return this.records("sales-orders", "sales_order");
  }
  purchaseOrders(): Promise<readonly PurchaseOrder[]> {
    return this.records("purchase-orders", "purchase_order");
  }
  /** The whole company at once, worked out in memory from every record (whole-company.ts). */
  whole(): Promise<Dashboard> {
    return wholeCompany<Dashboard>(test, { tenantId: TENANT, companyId: this.id }, "owner");
  }
  account(code: string): string {
    return this.accounts.get(code)!;
  }
  /** Account code to net debit, without the accounts that are at zero. */
  async balances(): Promise<Record<string, string>> {
    const trialBalance = await this.read<TrialBalance>("trial-balance");
    const { accounts } = await this.read<{ accounts: Dashboard["accounts"] }>("workspace");
    const codes = new Map(accounts.map((account) => [account.id, account.code]));
    const open = trialBalance.accounts.filter((row) => row.netDebitMinusCredit !== "0");
    return Object.fromEntries(open.map((row): [string, string] => [codes.get(row.accountId)!, row.netDebitMinusCredit]));
  }
  async state(): Promise<string> {
    const out: string[] = [];
    for (const table of ["audit_events", "invoices", "journal_entries", "journal_lines", "number_counters", "parties", "posting_settings", "purchase_orders", "sales_order_lines", "sales_orders", "settlements", "stock_moves", "valuation_layers"]) {
      const found = await test.owner.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ozeno.${table} t WHERE company_id = $1 ORDER BY 1`, [this.id]);
      out.push(table, ...found.rows.map((row) => row.row));
    }
    return out.join("\n");
  }

  /* ---- Shorthands that return the id ---- */
  async sale(lines: readonly object[] = [{ description: "Work", quantity: "1", unitPriceMinor: "10000", taxRateBps: 0 }]): Promise<string> {
    const id = randomUUID();
    await this.ok("crm.order.create", { id, partyId: this.party, orderDate: "2026-07-10", lines });
    return id;
  }
  /** A confirmed order for the product. */
  async goodsSale(quantity = "3"): Promise<string> {
    const orderId = await this.sale([{ productId: this.product, description: "Bolt", quantity, unitPriceMinor: "900", taxRateBps: 0 }]);
    await this.ok("crm.order.confirm", { orderId, confirmedDate: "2026-07-10" });
    return orderId;
  }
  async stock(quantity = "10", unitCostMinor = "500"): Promise<void> {
    await this.ok("inventory.opening_stock.post", { productId: this.product, quantity, unitCostMinor, postingDate: "2026-07-01" });
  }
  deliver(orderId: string, quantity: string, rest: object = {}, role?: string): Promise<Response> {
    return this.run("crm.order.deliver_line", { orderId, lineNo: 1, quantity, deliveryDate: "2026-07-12", ...rest }, role);
  }
  async purchase(quantity = "10", unitPriceMinor = "500"): Promise<string> {
    const id = randomUUID();
    await this.ok("purchase.order.create", { id, vendorPartyId: this.party, orderDate: "2026-07-10", lines: [{ productId: this.product, quantity, unitPriceMinor, taxRateBps: 0 }] });
    return id;
  }
  async bill(unitPriceMinor = "10000", taxRateBps = 0): Promise<string> {
    const id = randomUUID();
    await this.ok("accounting.bill.post", { id, partyId: this.party, issueDate: "2026-07-10", lines: [{ description: "Rent", quantity: "1", unitPriceMinor, taxRateBps, accountId: this.account("6000") }] });
    return id;
  }
  async pay(invoiceId: string, amountMinor: string, paymentDate = "2026-07-20"): Promise<string> {
    const id = randomUUID();
    await this.ok("accounting.payment.record", { id, invoiceId, amountMinor, paymentDate, accountId: this.account("1000") });
    return id;
  }
  async invoice(id: string): Promise<Invoice> {
    return this.read(`records/invoice/${id}`);
  }
}

async function company(): Promise<Company> {
  const made = new Company(`orders-${++companies}`);
  await provisionCompany(test, TENANT, made.id, made.id);
  for (const role of ROLES) {
    await grant(test, users[role]!, TENANT, made.id, role);
  }
  await made.ok("company.setup", { firstMonth: "2026-07", warehouseCode: "MAIN", warehouseName: "Main" });
  for (const account of (await made.read<{ accounts: Dashboard["accounts"] }>("workspace")).accounts) {
    made.accounts.set(account.code, account.id);
  }
  made.party = randomUUID();
  await made.ok("crm.contact.create", { id: made.party, kind: "organization", name: "Acme" });
  made.product = randomUUID();
  await made.ok("inventory.product.create", { id: made.product, sku: "BOLT", name: "Bolt", uom: "unit", costingMethod: "fifo" });
  return made;
}

beforeAll(async () => {
  test = await createTestDatabase();
  ({ app } = createOzenoApp({ pool: test.app, secureCookies: false, log: () => undefined }));
  for (const role of ROLES) {
    users[role] = await createUser(test, `${role}@orders.test`, PASSWORD);
  }
  await provisionCompany(test, TENANT, "first", "First");
  for (const role of ROLES) {
    await grant(test, users[role]!, TENANT, "first", role);
    cookies[role] = await signIn(app, `${role}@orders.test`, PASSWORD);
  }
}, 180_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 180_000);

/** What must hold after anything at all. */
async function expectSound(target: Company): Promise<void> {
  const data = { ...(await target.whole()), trialBalance: await target.read<TrialBalance>("trial-balance") };
  const net = (code: string) => BigInt(data.trialBalance.accounts.find((row) => row.accountId === target.account(code))?.netDebitMinusCredit ?? "0");
  const unpaid = (direction: Invoice["direction"]) =>
    data.invoices.filter((invoice) => invoice.direction === direction && invoice.status !== "voided").reduce((sum, invoice) => sum + BigInt(invoice.unpaid.minorUnits), 0n);
  // Every quantity and cost in these tests is whole, so the value needs no rounding.
  const stock = data.inventory.valuationLayers.reduce((sum, layer) => sum + (layer.remainingValue === undefined ? BigInt(layer.remainingQty) * BigInt(layer.unitCost.minorUnits) : BigInt(layer.remainingValue.minorUnits)), 0n);
  expect({ balanced: data.trialBalance.isBalanced, receivable: net("1100"), payable: -net("2000"), inventory: net("1300") }).toEqual({
    balanced: true,
    receivable: unpaid("customer_invoice"),
    payable: unpaid("vendor_bill"),
    inventory: stock,
  });
}

describe("I-SET-02: an empty company can do a whole month", () => {
  it("buys, receives, pays, sells, invoices and collects, and every account ends where it should", async () => {
    const it = await company();
    const purchase = await it.purchase("10", "500");
    await it.ok("purchase.order.confirm", { orderId: purchase, confirmedDate: "2026-07-10" }, "accountant");
    const lineId = (await it.purchaseOrders())[0]!.lines[0]!.lineId;
    await it.ok("purchase.order.receive_line", { orderId: purchase, lineId, quantity: "10", receiveDate: "2026-07-12" });
    await it.ok("purchase.order.bill_and_post", { orderId: purchase, issueDate: "2026-07-13", lines: [{ lineId, billedQty: "10", billedUnitPriceMinor: "500" }] });
    expect(await it.balances()).toEqual({ "1300": "5000", "2000": "-5000" });
    const bill = (await it.invoices())[0]!;
    await it.pay(bill.id, "5000");

    await it.ok("crm.opportunity.create", { partyId: it.party, title: "First sale", expectedRevenueMinor: "20000" }, "sales");
    const sale = randomUUID();
    await it.ok("crm.order.create", { id: sale, partyId: it.party, orderDate: "2026-07-15", lines: [{ productId: it.product, description: "Bolt", quantity: "2", unitPriceMinor: "10000", discountBps: 1000, taxRateBps: 1100 }] }, "sales");
    await it.ok("crm.order.confirm", { orderId: sale, confirmedDate: "2026-07-15" }, "sales");
    await it.ok("crm.order.deliver_line", { orderId: sale, lineNo: 1, quantity: "2", deliveryDate: "2026-07-15" }, "warehouse");
    await it.ok("crm.order.invoice_and_post", { orderId: sale, issueDate: "2026-07-16", dueDate: "2026-08-15" }, "sales");
    const invoice = (await it.invoices()).find((candidate) => candidate.direction === "customer_invoice")!;
    expect(invoice).toMatchObject({ total: { minorUnits: "19980" }, unpaid: { minorUnits: "19980" }, dueDate: "2026-08-15", isMatched: false });
    await it.pay(invoice.id, "19980");

    expect(await it.balances()).toEqual({ "1000": "14980", "1300": "4000", "2200": "-1980", "4000": "-18000", "5000": "1000" });
    await expectSound(it);
    const [salesOrders, purchaseOrders, invoices] = [await it.salesOrders(), await it.purchaseOrders(), await it.invoices()];
    expect([salesOrders, purchaseOrders, invoices].map((list) => list.map((row) => row.status))).toEqual([["invoiced"], ["billed"], ["paid", "paid"]]);
  });
});

describe("I-SET-03: any sequence keeps the books sound", () => {
  const amount = fc.integer({ min: 1, max: 30_000 }).map(String);
  const day = fc.integer({ min: 10, max: 31 }).map((n) => `2026-07-${n}`);
  const pick = fc.nat(50);
  const follow = fc.record({
    do: fc.constantFrom("confirm" as const, "cancel" as const, "invoice" as const, "receive" as const, "bill order" as const, "pay" as const, "pay all" as const, "reverse" as const, "void" as const, "deliver" as const, "write off" as const),
    pick,
    amount,
    day,
  });
  const step = fc.oneof(
    fc.record({ do: fc.constant("sale" as const), amount, tax: fc.constantFrom(0, 1100), off: fc.constantFrom(0, 1250) }),
    fc.record({ do: fc.constant("goods sale" as const), amount, quantity: fc.integer({ min: 1, max: 9 }).map(String) }),
    fc.record({ do: fc.constant("purchase" as const), amount, quantity: fc.integer({ min: 1, max: 20 }).map(String) }),
    fc.record({ do: fc.constant("bill" as const), amount, tax: fc.constantFrom(0, 1000) }),
    fc.record({ do: fc.constant("opening invoice" as const), amount, mine: fc.boolean() }),
    fc.record({ do: fc.constant("opening stock" as const), amount, quantity: fc.integer({ min: 1, max: 9 }).map(String) }),
    fc.record({ do: fc.constant("journal" as const), amount }),
    { arbitrary: follow, weight: 10 },
  );

  it("whatever is accepted or refused along the way", async () => {
    const seen = new Set<string>();
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 20, maxLength: 40 }), async (steps) => {
        const it = await company();
        for (const now of steps) {
          const data = await it.whole();
          // Mostly a record the step can work on, and sometimes any record, to be refused.
          const one = <T>(list: readonly T[], fits: (item: T) => boolean): T | undefined => {
            if (!("pick" in now)) {
              return undefined;
            }
            const fitting = now.pick % 4 === 0 ? list : list.filter(fits);
            return fitting[now.pick % Math.max(1, fitting.length)];
          };
          const settlements = data.invoices.flatMap((invoice) => invoice.settlements ?? []);
          const begun = now.do === "confirm" ? ["draft", "rfq"] : now.do === "receive" ? ["confirmed", "partially_received"] : now.do === "bill order" ? ["partially_received", "received"] : ["confirmed"];
          const sale = one(data.salesOrders, (order) => begun.includes(order.status));
          const goods = one(data.salesOrders, (order) => order.lines[0]!.productId !== undefined && ["confirmed", "invoiced"].includes(order.status));
          const purchase = one(data.purchaseOrders, (order) => begun.includes(order.status));
          const invoice = one(data.invoices, (candidate) => now.do === "void" || candidate.unpaid.minorUnits !== "0");
          let sent: [string, unknown] | undefined;
          switch (now.do) {
            case "sale":
              sent = ["crm.order.create", { partyId: it.party, orderDate: "2026-07-10", lines: [{ description: "Work", quantity: "1.5", unitPriceMinor: now.amount, taxRateBps: now.tax, discountBps: now.off }] }];
              break;
            case "goods sale":
              sent = ["crm.order.create", { partyId: it.party, orderDate: "2026-07-10", lines: [{ productId: it.product, description: "Bolt", quantity: now.quantity, unitPriceMinor: now.amount, taxRateBps: 0 }] }];
              break;
            case "deliver":
              sent = goods && ["crm.order.deliver_line", { orderId: goods.id, lineNo: 1, quantity: String(1 + (now.pick % 4)), deliveryDate: now.day }];
              break;
            case "write off":
              sent = ["inventory.stock.write_off", { productId: it.product, quantity: String(1 + (now.pick % 3)), writeOffDate: now.day, reason: "Broken" }];
              break;
            case "purchase":
              sent = ["purchase.order.create", { vendorPartyId: it.party, orderDate: "2026-07-10", lines: [{ productId: it.product, quantity: now.quantity, unitPriceMinor: now.amount, taxRateBps: 0 }] }];
              break;
            case "bill":
              sent = ["accounting.bill.post", { partyId: it.party, issueDate: "2026-07-10", lines: [{ description: "Rent", quantity: "1", unitPriceMinor: now.amount, taxRateBps: now.tax, accountId: it.account("6000") }] }];
              break;
            case "opening invoice":
              sent = ["accounting.opening_invoice.post", { direction: now.mine ? "customer_invoice" : "vendor_bill", partyId: it.party, description: "Old", issueDate: "2026-05-01", postingDate: "2026-07-01", amountMinor: now.amount }];
              break;
            case "opening stock":
              sent = ["inventory.opening_stock.post", { productId: it.product, quantity: now.quantity, unitCostMinor: now.amount, postingDate: "2026-07-01" }];
              break;
            case "journal":
              sent = ["accounting.journal.post", { entryDate: "2026-07-10", memo: "Owner", lines: [{ accountId: it.account("1000"), side: "debit", amountMinor: now.amount }, { accountId: it.account("3000"), side: "credit", amountMinor: now.amount }] }];
              break;
            case "confirm":
              sent = now.pick % 2 === 0 ? sale && ["crm.order.confirm", { orderId: sale.id, confirmedDate: "2026-07-10" }] : purchase && ["purchase.order.confirm", { orderId: purchase.id, confirmedDate: "2026-07-10" }];
              break;
            case "cancel":
              sent = now.pick % 2 === 0 ? sale && ["crm.order.cancel", { orderId: sale.id }] : purchase && ["purchase.order.cancel", { orderId: purchase.id }];
              break;
            case "invoice":
              sent = sale && ["crm.order.invoice_and_post", { orderId: sale.id, issueDate: now.day }];
              break;
            case "receive":
              sent = purchase && ["purchase.order.receive_line", { orderId: purchase.id, lineId: purchase.lines[0]!.lineId, quantity: String(1 + (now.pick % 5)), receiveDate: now.day }];
              break;
            case "bill order":
              sent = purchase && ["purchase.order.bill_and_post", { orderId: purchase.id, issueDate: now.day, lines: [{ lineId: purchase.lines[0]!.lineId, billedQty: "1", billedUnitPriceMinor: purchase.lines[0]!.unitPrice.minorUnits }] }];
              break;
            case "pay":
            case "pay all":
              sent = invoice && ["accounting.payment.record", { invoiceId: invoice.id, amountMinor: now.do === "pay" ? now.amount : invoice.unpaid.minorUnits, paymentDate: now.day, accountId: it.account("1000") }];
              break;
            case "reverse": {
              const settlement = one(settlements, (candidate) => candidate.reversedOn === undefined);
              sent = settlement && ["accounting.payment.reverse", { paymentId: settlement.entryId, reversalDate: now.day }];
              break;
            }
            case "void":
              sent = invoice && ["accounting.invoice.void", { invoiceId: invoice.id, voidDate: now.day }];
              break;
          }
          if (sent !== undefined) {
            const res = await it.run(sent[0], sent[1]);
            expect([sent[0], [200, 400, 409, 422].includes(res.status)]).toEqual([sent[0], true]);
            if (res.status === 200) {
              seen.add(now.do);
            }
            await expectSound(it);
          }
        }
      }),
      { numRuns: 20, seed: 20270102 },
    );
    // A sequence that only ever got refusals would prove nothing.
    expect([...seen].sort()).toEqual(["bill", "bill order", "cancel", "confirm", "deliver", "goods sale", "invoice", "journal", "opening invoice", "opening stock", "pay", "pay all", "purchase", "receive", "reverse", "sale", "void", "write off"].sort());
  }, 180_000);
});

describe("I-SET-07: the same request twice", () => {
  it("records one payment when two arrive together", async () => {
    const it = await company();
    const invoiceId = await it.bill();
    const body = { id: randomUUID(), invoiceId, amountMinor: "4000", paymentDate: "2026-07-20", accountId: it.account("1000") };
    const results = await Promise.all([it.run("accounting.payment.record", body), it.run("accounting.payment.record", body)]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect((await it.invoice(invoiceId)).unpaid.minorUnits).toBe("6000");
    await it.refused("accounting.payment.record", { ...body, amountMinor: "9000" }, 409, /^This record already exists$/);
  });
});

describe("I-SET-09: inactive records", () => {
  it("are refused on every new document, and never block finishing an old one", async () => {
    const it = await company();
    const paid = await it.bill();
    const open = await it.bill();
    const payment = await it.pay(paid, "10000");
    await it.ok("crm.contact.update", { contactId: it.party, isActive: false });
    await it.ok("accounting.account.update", { accountId: it.account("6000"), isActive: false });
    await it.ok("inventory.product.update", { productId: it.product, isActive: false });
    const line = { description: "X", quantity: "1", unitPriceMinor: "100", taxRateBps: 0 };
    await it.refused("crm.opportunity.create", { partyId: it.party, title: "T", expectedRevenueMinor: "1" }, 409, /inactive/);
    await it.refused("crm.order.create", { partyId: it.party, orderDate: "2026-07-10", lines: [line] }, 409, /inactive/);
    await it.refused("purchase.order.create", { vendorPartyId: it.party, orderDate: "2026-07-10", lines: [{ productId: it.product, quantity: "1", unitPriceMinor: "1", taxRateBps: 0 }] }, 409, /inactive/);
    const buyer = randomUUID();
    await it.ok("crm.contact.create", { id: buyer, kind: "person", name: "Buyer" });
    await it.refused("crm.order.create", { partyId: buyer, orderDate: "2026-07-10", lines: [{ ...line, productId: it.product }] }, 409, /BOLT Bolt.*inactive/);
    await it.refused("accounting.bill.post", { partyId: it.party, issueDate: "2026-07-10", lines: [{ ...line, accountId: it.account("4000") }] }, 409, /inactive/);
    await it.refused("accounting.opening_invoice.post", { direction: "vendor_bill", partyId: it.party, description: "Old", issueDate: "2026-05-01", postingDate: "2026-07-01", amountMinor: "5" }, 409, /inactive/);
    await it.refused("inventory.opening_stock.post", { productId: it.product, quantity: "1", unitCostMinor: "1", postingDate: "2026-07-01" }, 409, /inactive/);
    await it.refused(
      "accounting.journal.post",
      { entryDate: "2026-07-10", memo: "M", lines: [{ accountId: it.account("6000"), side: "debit", amountMinor: "1" }, { accountId: it.account("1000"), side: "credit", amountMinor: "1" }] },
      409,
      /inactive/,
    );
    await it.ok("accounting.payment.reverse", { paymentId: payment, reversalDate: "2026-07-21" });
    await it.ok("accounting.invoice.void", { invoiceId: paid, voidDate: "2026-07-22" });
    await it.pay(open, "10000");
  });
});

describe("I-SET-11: taking something back", () => {
  it("returns every account to where it was, and keeps both entries", async () => {
    const it = await company();
    const sale = await it.sale();
    await it.ok("crm.order.confirm", { orderId: sale, confirmedDate: "2026-07-10" });
    await it.ok("crm.order.invoice_and_post", { orderId: sale, issueDate: "2026-07-11" });
    const invoice = (await it.invoices())[0]!;
    const posted = await it.balances();
    const payment = await it.pay(invoice.id, "2500");
    await it.refused("accounting.invoice.void", { invoiceId: invoice.id, voidDate: "2026-07-25" }, 409, /^Reverse its payments first/);
    await it.refused("accounting.payment.reverse", { paymentId: payment, reversalDate: "2026-07-19" }, 400, /cannot be reversed on 2026-07-19/);
    await it.refused("accounting.payment.reverse", { paymentId: payment, reversalDate: "2031-01-01" }, 422, /No open period/);
    await it.ok("accounting.payment.reverse", { paymentId: payment, reversalDate: "2026-07-25" });
    expect(await it.balances()).toEqual(posted);
    await it.refused("accounting.payment.reverse", { paymentId: payment, reversalDate: "2026-07-25" }, 409, /already reversed/);
    expect(await it.invoice(invoice.id)).toMatchObject({ status: "posted", unpaid: { minorUnits: "10000" }, settlements: [{ entryId: payment, reversedOn: "2026-07-25" }] });

    await it.ok("accounting.invoice.void", { invoiceId: invoice.id, voidDate: "2026-07-26" });
    expect(await it.balances()).toEqual({});
    await it.refused("accounting.invoice.void", { invoiceId: invoice.id, voidDate: "2026-07-26" }, 409, /already void/);
    await it.refused("accounting.payment.record", { invoiceId: invoice.id, amountMinor: "1", paymentDate: "2026-07-26", accountId: it.account("1000") }, 409, /void document cannot be paid/);
    const [journalEntries, salesOrders] = [await it.journal(), await it.salesOrders()];
    expect(journalEntries.map((entry) => entry.number).sort()).toEqual(["1", "2", "3", "4"]);
    // The order stays invoiced: a new sale is a new order.
    expect(salesOrders[0]!.status).toBe("invoiced");
  });

  it("is refused for a bill that a purchase order counts on, in the database too", async () => {
    const it = await company();
    const orderId = await it.purchase("2");
    await it.ok("purchase.order.confirm", { orderId, confirmedDate: "2026-07-10" });
    const lineId = (await it.purchaseOrders())[0]!.lines[0]!.lineId;
    await it.ok("purchase.order.receive_line", { orderId, lineId, quantity: "2", receiveDate: "2026-07-11" });
    await it.ok("purchase.order.bill_and_post", { orderId, issueDate: "2026-07-12", lines: [{ lineId, billedQty: "2", billedUnitPriceMinor: "500" }] });
    const bill = (await it.invoices())[0]!;
    expect(bill.isMatched).toBe(true);
    await it.refused("accounting.invoice.void", { invoiceId: bill.id, voidDate: "2026-07-13" }, 409, /purchase order/);
    const ctx = { tenantId: TENANT, companyId: it.id, actorType: "human", actorId: "x" } as const;
    const direct = tx(test, ctx, (db) => voidInvoiceCommand(db, ctx, { invoiceId: bill.id, reversalDate: "2026-07-13" }));
    await expect(direct).rejects.toMatchObject({ cause: { message: expect.stringMatching(/matched to a purchase order/) as unknown } });
  });

  it("I-VOID-04: refuses to void before the payment was reversed", async () => {
    const it = await company();
    const sale = await it.sale();
    await it.ok("crm.order.confirm", { orderId: sale, confirmedDate: "2026-07-10" });
    await it.ok("crm.order.invoice_and_post", { orderId: sale, issueDate: "2026-07-11" });
    const invoice = (await it.invoices())[0]!;
    await it.ok("accounting.payment.reverse", { paymentId: await it.pay(invoice.id, "2500"), reversalDate: "2026-08-05" });
    await it.refused("accounting.invoice.void", { invoiceId: invoice.id, voidDate: "2026-07-21" }, 400, /^Its payment was reversed on 2026-08-05, so it cannot be voided on 2026-07-21$/);
    await it.ok("accounting.invoice.void", { invoiceId: invoice.id, voidDate: "2026-08-05" });
    expect(await it.balances()).toEqual({});
  });
});

describe("orders", () => {
  it("are numbered per company, and a cancelled one keeps its number", async () => {
    const [a, b] = [await company(), await company()];
    const first = await a.sale();
    await a.ok("crm.order.cancel", { orderId: first });
    await a.sale();
    await b.sale();
    await a.purchase();
    const numbers = async (target: Company) => [(await target.salesOrders()).map((order) => order.number), (await target.purchaseOrders()).map((order) => order.number)];
    expect([await numbers(a), await numbers(b)]).toEqual([[["2", "1"], ["1"]], [["1"], []]]);
    await expect(test.owner.query("UPDATE ozeno.sales_orders SET number = 9 WHERE id = $1", [first])).rejects.toThrow(/Only the status/);
  });

  it("can be cancelled until something came of them, in the database too", async () => {
    const it = await company();
    const sale = await it.sale();
    await it.ok("crm.order.confirm", { orderId: sale, confirmedDate: "2026-07-10" });
    await it.ok("crm.order.invoice_and_post", { orderId: sale, issueDate: "2026-07-11" });
    await it.refused("crm.order.cancel", { orderId: sale }, 409, /invoiced order cannot be cancelled/);
    const untouched = await it.purchase();
    await it.ok("purchase.order.confirm", { orderId: untouched, confirmedDate: "2026-07-10" });
    await it.ok("purchase.order.cancel", { orderId: untouched });
    await it.refused("purchase.order.cancel", { orderId: untouched }, 409, /already cancelled/);
    const received = await it.purchase();
    await it.ok("purchase.order.confirm", { orderId: received, confirmedDate: "2026-07-10" });
    const lineId = (await it.purchaseOrders()).find((order) => order.id === received)!.lines[0]!.lineId;
    await it.ok("purchase.order.receive_line", { orderId: received, lineId, quantity: "1", receiveDate: "2026-07-11" });
    await it.refused("purchase.order.cancel", { orderId: received }, 409, /goods were received/);
    for (const [table, id] of [["sales_orders", sale], ["purchase_orders", received]]) {
      await expect(test.owner.query(`UPDATE ozeno.${table!} SET status = 'cancelled' WHERE id = $1`, [id])).rejects.toThrow(/cannot move from/);
    }
  });

  it("say what is wrong with a date, a total, a stage or a deal", async () => {
    const it = await company();
    const line = { description: "X", quantity: "1", unitPriceMinor: "100", taxRateBps: 0 };
    const order = { partyId: it.party, orderDate: "2026-07-10", lines: [line] };
    await it.refused("crm.order.create", { ...order, lines: [{ ...line, unitPriceMinor: "0" }] }, 400, /more than zero/);
    await it.refused("crm.order.create", { ...order, validUntil: "2026-07-09" }, 400, /before the order date/);
    await it.refused("crm.order.confirm", { orderId: await it.sale(), confirmedDate: "2026-07-09" }, 400, /cannot be confirmed on/);
    await it.refused("purchase.order.create", { vendorPartyId: it.party, orderDate: "2026-07-10", expectedDate: "2026-07-01", lines: [{ productId: it.product, quantity: "1", unitPriceMinor: "1", taxRateBps: 0 }] }, 400, /before the order date/);
    await it.refused("crm.opportunity.create", { partyId: it.party, title: "T", expectedRevenueMinor: "1", stageId: "won" }, 409, /open stage/, "stageId");
    const other = randomUUID();
    await it.ok("crm.contact.create", { id: other, kind: "person", name: "Other" });
    const deal = randomUUID();
    await it.ok("crm.opportunity.create", { id: deal, partyId: other, title: "T", expectedRevenueMinor: "1" });
    await it.refused("crm.order.create", { ...order, opportunityId: deal }, 409, /another customer/, "opportunityId");
    await it.refused("crm.order.create", { ...order, lines: [{ ...line, quantity: "99999999999999", unitPriceMinor: "9".repeat(20) }] }, 400, /out of range/);
    for (const wrong of [{ ...order, lines: [] }, { ...order, orderDate: "2026-02-30" }, { ...order, lines: [{ ...line, quantity: "0" }] }, { ...order, currency: "EUR" }, { ...order, lines: [{ ...line, unitPriceMinor: 100 }] }]) {
      expect((await it.run("crm.order.create", wrong)).status).toBe(400);
    }
  });

  it("need a sales account, and an existing company can choose one", async () => {
    const it = await company();
    await test.owner.query("UPDATE ozeno.posting_settings SET sales_account_id = NULL, opening_balance_account_id = NULL WHERE company_id = $1", [it.id]);
    await it.refused("crm.order.create", { partyId: it.party, orderDate: "2026-07-10", lines: [{ description: "X", quantity: "1", unitPriceMinor: "1", taxRateBps: 0 }] }, 409, /Settings/);
    await it.refused("inventory.opening_stock.post", { productId: it.product, quantity: "1", unitCostMinor: "1", postingDate: "2026-07-01" }, 409, /Settings/);
    const choice = { salesAccountId: it.account("4000"), openingBalanceAccountId: it.account("3100") };
    await it.refused("accounting.default_accounts.save", { ...choice, salesAccountId: it.account("1000") }, 409, /revenue/, "salesAccountId");
    await it.refused("accounting.default_accounts.save", { ...choice, openingBalanceAccountId: it.account("4000") }, 409, /equity/, "openingBalanceAccountId");
    await it.ok("accounting.default_accounts.save", choice, "accountant");
    await it.sale();
  });
});

describe("I-SET-08: deliveries", () => {
  it("never exceed the order or the stock, also two at once", async () => {
    const it = await company();
    await it.stock("4");
    const order = await it.goodsSale("3");
    const race = await Promise.all([it.deliver(order, "2"), it.deliver(order, "2")]);
    expect(race.map((res) => res.status).sort()).toEqual([200, 422]);
    await it.refused("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "2", deliveryDate: "2026-07-12" }, 422, /^Only 1 left to deliver/);
    const [a, b] = [await it.goodsSale("2"), await it.goodsSale("2")];
    const short = await Promise.all([it.deliver(a, "2"), it.deliver(b, "2")]);
    expect(short.map((res) => res.status).sort()).toEqual([200, 422]);
    await it.refused("inventory.stock.write_off", { productId: it.product, quantity: "1", writeOffDate: "2026-07-12", reason: "Lost" }, 422, /^Only 0 Bolt available at/);
    expect(await it.balances()).toEqual({ "3100": "-2000", "5000": "2000" });
    await expectSound(it);
  });

  it("can come in parts, before and after the invoice, and the same request counts once", async () => {
    const it = await company();
    await it.stock();
    const order = await it.goodsSale("3");
    const id = randomUUID();
    expect((await it.deliver(order, "1", { id })).status).toBe(200);
    const again = await it.deliver(order, "1", { id });
    expect([again.status, await again.json()]).toEqual([409, { error: "This record already exists" }]);
    await it.refused("crm.order.cancel", { orderId: order }, 409, /Goods were delivered/);
    await it.ok("crm.order.invoice_and_post", { orderId: order, issueDate: "2026-07-13" });
    expect(await it.rows("deliveries")).toMatchObject([{ remaining: "2" }]);
    expect((await it.deliver(order, "2")).status).toBe(200);
    const after = { deliveries: await it.rows("deliveries"), salesOrders: await it.salesOrders(), journalEntries: await it.journal() };
    expect([after.deliveries, after.salesOrders[0]!.lines[0]]).toEqual([[], expect.objectContaining({ quantity: "3", deliveredQty: "3" })]);
    expect(after.journalEntries.map((entry) => entry.memo)).toContain(`Delivery of SO ${after.salesOrders[0]!.number}`);
    await expectSound(it);
  });

  it("say why they are refused", async () => {
    const it = await company();
    await it.stock();
    const line = { lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" };
    const draft = await it.sale([{ productId: it.product, description: "Bolt", quantity: "1", unitPriceMinor: "1", taxRateBps: 0 }]);
    await it.refused("crm.order.deliver_line", { ...line, orderId: draft }, 409, /^Confirm this order/);
    const work = await it.sale();
    await it.ok("crm.order.confirm", { orderId: work, confirmedDate: "2026-07-10" });
    await it.refused("crm.order.deliver_line", { ...line, orderId: work }, 400, /names no product/);
    const goods = await it.goodsSale();
    await it.refused("crm.order.deliver_line", { ...line, orderId: goods, deliveryDate: "2026-07-09" }, 400, /cannot be delivered on/);
    await it.refused("crm.order.deliver_line", { ...line, orderId: goods, lineNo: 2 }, 400, /no line 2/);
    await it.refused("crm.order.deliver_line", { ...line, orderId: "nope" }, 404, /not found/);
    for (const wrong of [{ ...line, orderId: goods, quantity: 1 }, { ...line, orderId: goods, lineNo: 0 }, { ...line, orderId: goods, unitCostMinor: "1" }]) {
      expect((await it.run("crm.order.deliver_line", wrong)).status).toBe(400);
    }
    await it.refused("crm.order.create", { partyId: it.party, orderDate: "2026-07-10", lines: [{ productId: "nope", description: "X", quantity: "1", unitPriceMinor: "1", taxRateBps: 0 }] }, 409, /conflicts/);
  });

  it("are checked by the database too", async () => {
    const it = await company();
    await it.stock();
    const order = await it.goodsSale("3");
    expect((await it.deliver(order, "1")).status).toBe(200);
    const raw = (sql: string) => test.owner.query(sql, [order]);
    await expect(raw("UPDATE ozeno.sales_order_lines SET delivered_qty = 2 WHERE order_id = $1")).rejects.toThrow(/does not match its stock moves/);
    await expect(raw("UPDATE ozeno.sales_order_lines SET delivered_qty = 0 WHERE order_id = $1")).rejects.toThrow(/cannot decrease/);
    await expect(raw("UPDATE ozeno.sales_order_lines SET delivered_qty = 4 WHERE order_id = $1")).rejects.toThrow(/check constraint/);
    await expect(raw("UPDATE ozeno.sales_order_lines SET quantity = 9 WHERE order_id = $1")).rejects.toThrow(/Only the delivered quantity/);
    await expect(raw("DELETE FROM ozeno.sales_order_lines WHERE order_id = $1")).rejects.toThrow();
    await expect(raw("UPDATE ozeno.sales_orders SET status = 'cancelled' WHERE id = $1")).rejects.toThrow(/has deliveries/);
    const draft = await it.sale([{ productId: it.product, description: "Bolt", quantity: "1", unitPriceMinor: "1", taxRateBps: 0 }]);
    await expect(test.owner.query("UPDATE ozeno.sales_order_lines SET delivered_qty = 1 WHERE order_id = $1", [draft])).rejects.toThrow(/Only a confirmed order/);
    // A move of something else, or to somewhere else, does not count as this line's delivery.
    const ctx = { tenantId: TENANT, companyId: it.id, actorType: "human", actorId: "x" } as const;
    const other = randomUUID();
    await it.ok("inventory.product.create", { id: other, sku: "NUT", name: "Nut", uom: "unit", costingMethod: "fifo" });
    await it.ok("inventory.opening_stock.post", { productId: other, quantity: "5", unitCostMinor: "100", postingDate: "2026-07-01" });
    const places = await test.owner.query<{ id: string; type: string }>("SELECT l.id, l.type FROM ozeno.locations l WHERE l.company_id = $1 AND (l.type <> 'internal' OR l.id IN (SELECT stock_location_id FROM ozeno.warehouses))", [it.id]);
    const place = (type: string) => places.rows.find((row) => row.type === type)!.id;
    const linked = (productId: string, to: string) =>
      tx(test, ctx, async (db) => {
        const before = await loadInventoryState(db, ctx);
        const move = { ...ctx, id: randomUUID(), productId, sourceLocationId: place("internal"), destLocationId: place(to), quantity: toDecimalString("1"), moveDate: "2026-07-12" };
        const result = postStockMoveWithValuation(before, move, { accounts: await requireValuationAccounts(db, ctx), periods: await loadPeriods(db, ctx), entryId: randomUUID() });
        await persistStockResult(db, ctx, before, result, { salesOrderId: order, salesLineNo: 1 });
        await db.execute(sql`UPDATE ozeno.sales_order_lines SET delivered_qty = delivered_qty + 1 WHERE order_id = ${order}`);
      });
    for (const attempt of [linked(other, "customer"), linked(it.product, "inventory_loss")]) {
      await expect(attempt).rejects.toThrow(/does not match its stock moves/);
    }
    await linked(it.product, "customer");
  });
});

describe("stock going out", () => {
  it("is taken from the chosen place, and a write-off is a stock loss", async () => {
    const it = await company();
    await it.stock("4");
    const ctx = { tenantId: TENANT, companyId: it.id, actorType: "human", actorId: "x" } as const;
    const shop = randomUUID();
    const room = (await test.owner.query<{ id: string }>("SELECT stock_location_id AS id FROM ozeno.warehouses WHERE company_id = $1", [it.id])).rows[0]!.id;
    await tx(test, ctx, async (db) => {
      await createLocation(db, ctx, { id: shop, code: "SHOP", name: "Shop", type: "internal" });
      await postStockMove(db, ctx, { id: randomUUID(), productId: it.product, sourceLocationId: room, destLocationId: shop, quantity: "3", moveDate: "2026-07-02" });
    });
    const order = await it.goodsSale("2");
    await it.refused("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "2", deliveryDate: "2026-07-12" }, 422, /^Only 1 Bolt available/);
    expect((await it.deliver(order, "2", { sourceLocationId: shop })).status).toBe(200);
    await it.ok("inventory.stock.write_off", { productId: it.product, quantity: "1", writeOffDate: "2026-07-12", reason: "Broken", sourceLocationId: shop });
    const left = (await it.rows<Stock>("stock")).filter((row) => row.productId === it.product && row.onHand !== "0");
    expect(left).toMatchObject([{ locationId: room, onHand: "1" }]);
    expect(await it.balances()).toEqual({ "1300": "500", "3100": "-2000", "5000": "1000", "5100": "500" });
    await expectSound(it);
  });

  it("names an inactive product when it is refused", async () => {
    const it = await company();
    await it.stock();
    const order = await it.goodsSale("2");
    await test.owner.query("UPDATE ozeno.products SET is_active = false WHERE id = $1", [it.product]);
    await it.refused("crm.order.deliver_line", { orderId: order, lineNo: 1, quantity: "1", deliveryDate: "2026-07-12" }, 400, /^BOLT Bolt is inactive$/);
    await it.refused("inventory.stock.write_off", { productId: it.product, quantity: "1", writeOffDate: "2026-07-12", reason: "Broken" }, 400, /^BOLT Bolt is inactive$/);
  });
});

describe("I-SET-10: what the warehouse sees", () => {
  it("is what to send and to whom, without a price or a cost", async () => {
    const it = await company();
    await it.stock("10", "51234");
    const order = await it.sale([{ description: "Advice at 77.77", quantity: "1", unitPriceMinor: "7777", taxRateBps: 0 }, { productId: it.product, description: "Bolt at 88.88", quantity: "3", unitPriceMinor: "8888", taxRateBps: 0 }]);
    const list = (role: string) => call(app, "/api/v1/lists/deliveries", it.session(role));
    expect(await (await list("warehouse")).json()).toEqual({ rows: [] });
    await it.ok("crm.order.confirm", { orderId: order, confirmedDate: "2026-07-10" });
    const delivered = await it.ok("crm.order.deliver_line", { orderId: order, lineNo: 2, quantity: "1.5", deliveryDate: "2026-07-11" }, "warehouse");
    const body: unknown = await (await list("warehouse")).json();
    const line = { orderId: order, orderNumber: "1", lineNo: 2, orderDate: "2026-07-10", customer: "Acme", productId: it.product, sku: "BOLT", product: "Bolt", uom: "unit", ordered: "3", delivered: "1.5", remaining: "1.5" };
    const room = (await test.owner.query<{ id: string }>("SELECT stock_location_id AS id FROM ozeno.warehouses WHERE company_id = $1", [it.id])).rows[0]!.id;
    expect(body).toEqual({ rows: [{ ...line, places: [{ locationId: room, location: expect.any(String) as unknown, available: "8.5" }] }] });
    const written = await it.ok("inventory.stock.write_off", { productId: it.product, quantity: "1", writeOffDate: "2026-07-12", reason: "Broken" }, "warehouse");
    for (const answer of [delivered, body, written, await everyAnswer(app, it.session("warehouse"))]) {
      // A random id can hold the same digits as a price.
      const text = JSON.stringify(answer).replaceAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "an id");
      expect(text).not.toMatch(/8888|7777|88\.88|77\.77|51234|76851|minorUnits|entryId/);
    }
    expect(delivered).not.toHaveProperty("entry");
    expect((await list("accountant")).status).toBe(200);
    expect((await call(app, "/api/v1/lists/deliveries", { tenant: TENANT, company: it.id })).status).toBe(401);
    expect((await it.journal()).map((entry) => entry.memo)).toContain("Stock written off: Broken");
  });
});

describe("payments", () => {
  it("go to an active bank or cash account, never above what is left", async () => {
    const it = await company();
    const invoiceId = await it.bill();
    const body = { invoiceId, amountMinor: "100", paymentDate: "2026-07-20" };
    for (const code of ["1100", "1200", "1300", "2000", "4000", "6000"]) {
      await it.refused("accounting.payment.record", { ...body, accountId: it.account(code) }, 409, /bank or cash/, "accountId");
    }
    await it.refused("accounting.payment.record", { ...body, accountId: "nope" }, 409, /bank or cash/, "accountId");
    const cash = randomUUID();
    await it.ok("accounting.account.create", { id: cash, code: "1050", name: "Petty cash", type: "asset" });
    await it.ok("accounting.payment.record", { ...body, accountId: cash });
    await it.ok("accounting.account.update", { accountId: cash, isActive: false });
    await it.refused("accounting.payment.record", { ...body, accountId: cash }, 409, /bank or cash/, "accountId");
    await it.refused("accounting.payment.record", { ...body, amountMinor: "9901", accountId: it.account("1000") }, 422, /more than what is left/);
    await it.refused("accounting.payment.record", { ...body, paymentDate: "2026-07-09", accountId: it.account("1000") }, 400, /before the date/);
    await it.refused("accounting.payment.reverse", { paymentId: randomUUID(), reversalDate: "2026-07-20" }, 404, /Payment not found/);
    // An entry that is not a payment cannot be taken back as one.
    const invoice = (await it.journal()).find((entry) => entry.lines.some((line) => line.accountId === it.account("6000")))!;
    await it.refused("accounting.payment.reverse", { paymentId: invoice.id, reversalDate: "2026-07-20" }, 404, /Payment not found/);
  });
});

describe("journal entries and opening balances", () => {
  it("keep out of the accounts that documents own, and must balance", async () => {
    const it = await company();
    const entry = (accountId: string, credit = "100") => ({ entryDate: "2026-07-10", memo: "M", lines: [{ accountId, side: "debit", amountMinor: "100" }, { accountId: it.account("1000"), side: "credit", amountMinor: credit }] });
    for (const code of ["1100", "1300", "2000", "2100"]) {
      await it.refused("accounting.journal.post", entry(it.account(code)), 409, /kept by/, "lines.0.accountId");
      await it.refused("accounting.bill.post", { partyId: it.party, issueDate: "2026-07-10", lines: [{ description: "X", quantity: "1", unitPriceMinor: "1", taxRateBps: 0, accountId: it.account(code) }] }, 409, /kept by/, "lines.0.accountId");
    }
    await it.refused("accounting.journal.post", entry(it.account("6000"), "99"), 422, /not equal/);
    await it.refused("accounting.journal.post", { ...entry(it.account("6000")), entryDate: "2026-06-30" }, 422, /No open period/);
    for (const wrong of [{ ...entry(it.account("6000")), memo: " " }, { ...entry(it.account("6000")), lines: [entry("x").lines[0]] }]) {
      expect((await it.run("accounting.journal.post", wrong)).status).toBe(400);
    }
    await it.ok("accounting.journal.post", entry(it.account("6000")));
    expect((await it.journal())[0]).toMatchObject({ number: "1", memo: "M" });
  });

  it("bring in invoices, bills and stock against the opening balance account", async () => {
    const it = await company();
    const base = { partyId: it.party, description: "Old 88", issueDate: "2026-03-05", dueDate: "2026-04-05", postingDate: "2026-07-01" };
    await it.ok("accounting.opening_invoice.post", { ...base, direction: "customer_invoice", amountMinor: "7000" });
    await it.ok("accounting.opening_invoice.post", { ...base, direction: "vendor_bill", amountMinor: "3000" });
    await it.ok("inventory.opening_stock.post", { productId: it.product, quantity: "4", unitCostMinor: "250", postingDate: "2026-07-01" });
    await it.refused("inventory.opening_stock.post", { productId: it.product, quantity: "0.1", unitCostMinor: "1", postingDate: "2026-07-01" }, 400, /nothing to post/);
    // Stock interim is back at zero, so it is not in the list.
    expect(await it.balances()).toEqual({ "1100": "7000", "1300": "1000", "2000": "-3000", "3100": "-5000" });
    const data = { stock: await it.rows<Stock>("stock"), invoices: await it.invoices() };
    expect(data.stock.find((row) => row.productId === it.product)?.onHand).toBe("4");
    expect(data.invoices.map((invoice) => invoice.dueDate)).toEqual(["2026-04-05", "2026-04-05"]);
    await it.refused("accounting.opening_invoice.post", { ...base, direction: "vendor_bill", amountMinor: "1", postingDate: "2026-03-05" }, 422, /No open period/);
    await it.refused("accounting.opening_invoice.post", { ...base, direction: "vendor_bill", amountMinor: "1", issueDate: "2026-07-02" }, 409, /cannot be before/, "postingDate");
    await expectSound(it);
  });

  it("put no id in any text that people read", async () => {
    const it = await company();
    const invoiceId = await it.bill("1000", 1000);
    const payment = await it.pay(invoiceId, "1100");
    await it.ok("accounting.payment.reverse", { paymentId: payment, reversalDate: "2026-07-21" });
    await it.ok("inventory.opening_stock.post", { productId: it.product, quantity: "4", unitCostMinor: "250", postingDate: "2026-07-01" });
    const memos = (await it.journal()).flatMap((entry) => [entry.memo, ...entry.lines.map((line) => line.memo)]);
    expect(memos.filter((memo) => memo !== undefined && /[0-9a-f]{8}-/.test(memo))).toEqual([]);
  });
});

describe("proposals", () => {
  it("show an order's number as assigned on approval, and approve after other orders took numbers", async () => {
    const it = await company();
    const scope = { tenant: TENANT, company: it.id, cookie: cookies["owner"] };
    const { token } = (await (await call(app, "/api/v1/agents", { method: "POST", body: { name: "Bot", permissions: AGENT_PERMISSIONS }, ...scope })).json()) as { token: string };
    const res = await app.request("/api/v1/proposals", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "crm.order.create", input: { partyId: it.party, orderDate: "2026-07-10", lines: [{ description: "Work", quantity: "2", unitPriceMinor: "100", taxRateBps: 0 }] } }),
    });
    const proposal = (await res.json()) as { id: string; subject: string; preview: { version: number; changes: { table: string; fields: { field: string; after: string }[] }[] } };
    expect(proposal.subject).toBe("Acme, 2 Work");
    expect(proposal.preview.changes.find((change) => change.table === "sales_orders")?.fields.find((field) => field.field === "number")?.after).toBe("assigned on approval");
    expect(await it.rows("sales-orders")).toEqual([]);
    await it.sale();
    const approved = await call(app, `/api/v1/proposals/${proposal.id}/approve`, { method: "POST", body: { version: proposal.preview.version }, ...scope });
    expect(approved.status).toBe(200);
    expect((await it.salesOrders()).map((order) => order.number)).toEqual(["2", "1"]);
  });
});
