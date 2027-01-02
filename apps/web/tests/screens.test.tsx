import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { withDefaults } from "../src/api";
import type { ReactElement } from "react";
import { Accounting } from "../src/screens/Accounting";
import { InvoicePage, JournalForm } from "../src/screens/AccountingForms";
import { Contacts } from "../src/screens/Contacts";
import { Inventory } from "../src/screens/Inventory";
import { PurchaseOrderForm, PurchaseOrderPage } from "../src/screens/PurchaseForms";
import { Purchasing } from "../src/screens/Purchasing";
import { SalesOrderForm, SalesOrderPage } from "../src/screens/SalesForms";
import { Sales } from "../src/screens/Sales";
import { Settings } from "../src/screens/Settings";
import { Setup } from "../src/screens/Setup";
import { changedFields } from "../src/screens/shared";
import { DeliveryForm, inStock, WriteOffForm } from "../src/screens/StockForms";
import { Today } from "../src/screens/Today";

const money = { minorUnits: "1000", currency: "USD", scale: 2 };
/** What the server sends a role without `accounting:read`: no ledger, stock value or purchase prices. */
const limited = withDefaults({
  tenantId: "t",
  companyId: "c",
  currency: "USD",
  scale: 2,
  mcpToolCount: 0,
  inventory: { products: [{ id: "p", sku: "S-1", name: "Sensor", uom: "unit", costingMethod: "fifo", isActive: true }], locations: [] },
  parties: [{ id: "v", kind: "organization", name: "Apex Supply", isActive: true }],
  opportunities: [{ id: "o", partyId: "p", title: "Deal", stageId: "proposal", expectedRevenue: money, probabilityBps: 5000, probabilitySource: "manual" }],
  inventoryAvailability: [
    { productId: "p", sku: "S-1", name: "Sensor", costingMethod: "fifo", locationId: "l", locationCode: "WH", locationName: "Main", onHand: "5", reserved: "0", available: "5" },
  ],
  purchaseOrders: [
    {
      id: "po-1",
      number: "7",
      vendorPartyId: "v",
      currency: "USD",
      scale: 2,
      orderDate: "2026-01-01",
      status: "received",
      lines: [{ lineId: "line-1", productId: "p", description: "Sensor", orderedQty: "5", receivedQty: "5", billedQty: "0", taxRateBps: 0 }],
    },
  ],
});
const props = { data: limited, busy: false, run: () => undefined, onSaved: async () => undefined };

describe("screens for a role that may not read accounting", () => {
  it.each([
    ["Today", Today],
    ["Sales", Sales],
    ["Inventory", Inventory],
    ["Purchasing", Purchasing],
    ["Contacts", Contacts],
  ])("%s renders, with no claim about the ledger and no stock value", (_name, Screen) => {
    const html = renderToStaticMarkup(<Screen {...props} can={(permission) => permission !== "accounting:read"} />);
    expect(html).toContain("<h1");
    expect(html).not.toMatch(/balance|Every receipt has its bill|Stock value|oz-state--posted|Post bill/i);
  });
});

const only = (...permissions: string[]) => (permission: string) => permissions.includes(permission);
const html = (element: ReactElement) => renderToStaticMarkup(element);

describe("setup", () => {
  it("is a form for the owner, and a pointer to the owner for everyone else", () => {
    expect(html(<Setup can={only("company:configure")} onSaved={props.onSaved} />)).toMatch(/<form.*Set up company/s);
    const other = html(<Setup can={only("accounting:write")} onSaved={props.onSaved} />);
    expect(other).toContain("Its owner has to finish setup");
    expect(other).not.toContain("<form");
  });
});

describe("lists of records", () => {
  it("show names, never ids, and the buttons only to those who may change them", () => {
    const buying = html(<Purchasing {...props} can={only()} />);
    expect(buying).toContain("Apex Supply");
    expect(buying).toContain("PO 7");
    expect(buying).not.toMatch(/po-1|line-1|>v</);
    for (const [Screen, button, permission] of [
      [Contacts, "New contact", "purchase:write"],
      [Inventory, "New product", "inventory:write"],
      [Sales, "New deal", "crm:write"],
      [Sales, "New order", "crm:write"],
      [Purchasing, "New order", "purchase:write"],
      [Accounting, "New bill", "accounting:write"],
      [Accounting, "New entry", "accounting:write"],
      [Settings, "New account", "accounting:write"],
      [Settings, "Bring in an invoice or bill", "accounting:write"],
      [Settings, "Open next year", "accounting:close_period"],
    ] as const) {
      const data = { ...limited, fiscalPeriods: [{ id: "a", startDate: "2027-01-01", endDate: "2027-01-31", status: "open" }] };
      expect(html(<Screen {...props} data={data} can={only(permission)} />)).toContain(button);
      expect(html(<Screen {...props} data={data} can={only()} />)).not.toContain(button);
    }
  });

  it("offer to close only the oldest open period", () => {
    const periods = [
      { id: "a", startDate: "2027-01-01", endDate: "2027-01-31", status: "closed" },
      { id: "b", startDate: "2027-02-01", endDate: "2027-02-28", status: "open" },
      { id: "c", startDate: "2027-03-01", endDate: "2027-03-31", status: "open" },
    ];
    const shown = html(<Settings {...props} data={{ ...limited, fiscalPeriods: periods }} can={only("accounting:close_period")} />);
    expect(shown.match(/aria-label="Close [^"]+"/g)).toEqual(['aria-label="Close February 2027"']);
  });

  it("use neither Jade nor Indigo for records people keep", () => {
    for (const Screen of [Contacts, Inventory, Settings]) {
      expect(html(<Screen {...props} can={() => true} />)).not.toMatch(/--posted|--proposed|oz-proposed/);
    }
  });
});

it("a change sends only what the person changed", () => {
  const before = { name: "Acme", email: null as string | null, isActive: true };
  expect(changedFields(before, { ...before })).toBeNull();
  expect(changedFields(before, { ...before, email: "a@b.test" })).toEqual({ email: "a@b.test" });
  expect(changedFields({ ...before, email: "a@b.test" }, before)).toEqual({ email: null });
});

const settlement = { entryId: "e-pay", date: "2026-07-20", amount: money };
const bill = {
  id: "i-1",
  number: "4",
  direction: "vendor_bill" as const,
  partyId: "v",
  currency: "USD",
  scale: 2,
  issueDate: "2026-07-10",
  status: "posted",
  lines: [{ description: "Rent", quantity: "1", unitPrice: money, taxRateBps: 0, revenueOrExpenseAccountId: "acc-1" }],
  settlements: [] as (typeof settlement & { reversedOn?: string })[],
  amountPaid: { ...money, minorUnits: "0" },
  total: money,
  unpaid: money,
  isMatched: false,
};
const books = withDefaults({
  ...limited,
  accounts: [
    { id: "acc-1", code: "6000", name: "Rent", type: "expense", isActive: true },
    { id: "acc-bank", code: "1000", name: "Bank", type: "asset", isActive: true },
    { id: "acc-ar", code: "1100", name: "Receivable", type: "asset", isActive: true },
    { id: "acc-old", code: "6900", name: "Old expense", type: "expense", isActive: false },
  ],
  settingAccounts: { arAccountId: "acc-ar", apAccountId: "x", taxReceivableAccountId: "x" },
  invoices: [bill],
  journalEntries: [
    { id: "e-1", number: "1", sourceType: "invoice", sourceId: "i-1", currency: "USD", entryDate: "2026-07-10", postedAt: "2026-07-10T00:00:00Z", status: "posted", lines: [] },
    { id: "e-pay", number: "2", sourceType: "payment", sourceId: "e-pay", currency: "USD", entryDate: "2026-07-20", postedAt: "2026-07-20T00:00:00Z", status: "posted", lines: [] },
  ],
});
const sale = {
  id: "s-1",
  number: "12",
  partyId: "v",
  currency: "USD",
  scale: 2,
  orderDate: "2026-07-10",
  status: "draft",
  lines: [{ description: "Work", quantity: "1", unitPrice: money, discountBps: 0, taxRateBps: 0 }],
  total: money,
};
const all = () => true;
const close = () => undefined;

describe("one sales order", () => {
  const page = (status: string, can: (permission: string) => boolean = all) => html(<SalesOrderPage {...props} data={books} can={can} order={{ ...sale, status }} onClose={close} />);

  it("offers only what its status and the role allow", () => {
    const offers = (shown: string) => ["Confirm order", "Post invoice", "Cancel order"].filter((label) => shown.includes(label));
    expect(offers(page("draft"))).toEqual(["Confirm order", "Cancel order"]);
    expect(offers(page("confirmed"))).toEqual(["Post invoice", "Cancel order"]);
    for (const status of ["invoiced", "cancelled"]) {
      expect(offers(page(status)), status).toEqual([]);
    }
    expect(offers(page("confirmed", only("crm:invoice")))).toEqual(["Post invoice"]);
    expect(offers(page("draft", only()))).toEqual([]);
  });

  it("has no Jade until it is invoiced, never Indigo, and no id", () => {
    expect(page("confirmed")).not.toMatch(/--posted|--proposed|s-1/);
    expect(page("invoiced")).toContain("oz-state--posted");
  });
});

describe("one purchase order", () => {
  const order = limited.purchaseOrders[0]!;
  const page = (changes: Partial<typeof order>) => html(<PurchaseOrderPage {...props} data={books} can={all} order={{ ...order, ...changes }} onClose={close} />);

  it("can be cancelled until goods arrive, and billed only by those who see prices", () => {
    const fresh = order.lines.map((line) => ({ ...line, receivedQty: "0" }));
    expect(page({ status: "confirmed", lines: fresh })).toMatch(/Cancel order.*Receive 5/s);
    expect(page({ status: "received" })).not.toMatch(/Cancel order|Post bill/);
    expect(page({ status: "received", lines: order.lines.map((line) => ({ ...line, unitPrice: money })) })).toContain("Post bill for 5");
  });
});

describe("one invoice or bill", () => {
  const page = (changes: Partial<typeof bill>, can: (permission: string) => boolean = all) => html(<InvoicePage data={books} can={can} invoice={{ ...bill, ...changes }} onSaved={props.onSaved} onClose={close} />);
  const offers = (shown: string) => ["Record payment", ">Void</button", ">Reverse</button"].filter((label) => shown.includes(label));

  it("can be voided only without payments and without a purchase order, and a payment reversed only once", () => {
    expect(offers(page({}))).toEqual(["Record payment", ">Void</button"]);
    expect(offers(page({ isMatched: true }))).toEqual(["Record payment"]);
    expect(offers(page({ status: "partially_paid", settlements: [settlement] }))).toEqual(["Record payment", ">Reverse</button"]);
    expect(offers(page({ settlements: [{ ...settlement, reversedOn: "2026-07-21" }] }))).toEqual(["Record payment", ">Void</button"]);
    expect(offers(page({ status: "paid", settlements: [settlement] }))).toEqual([">Reverse</button"]);
    expect(offers(page({ status: "voided" }))).toEqual([]);
    expect(offers(page({ settlements: [settlement] }, only("accounting:read")))).toEqual([]);
  });

  it("leaves a payment that came from the bank alone", () => {
    expect(offers(page({ status: "paid", settlements: [{ ...settlement, entryId: "e-1" }] }))).toEqual([]);
  });
});

describe("the accounting page", () => {
  it("says what each entry is about, without an id", () => {
    const auditChain = [{ seq: 1, entity: "invoice", recordId: "i-1", action: "post", actorId: "user", hash: "sha256:abc", prevHash: "" }] as unknown as typeof books.auditChain;
    const shown = html(<Accounting {...props} data={{ ...books, auditChain, invoices: [{ ...bill, settlements: [settlement] }] }} can={all} />);
    expect(shown).toMatch(/>Bill 4<\/td>/);
    expect(shown).toContain("Payment of bill 4");
    expect(shown).not.toMatch(/>(?:i-1|e-1|e-pay|v)</);
  });
});

describe("forms for new documents", () => {
  it("offer only active records, and never an account that documents keep", () => {
    const shown = html(<JournalForm data={books} onSaved={props.onSaved} onClose={close} />);
    expect(shown).toContain("1000 Bank");
    expect(shown).not.toMatch(/1100 Receivable|6900 Old expense/);
  });

  it("use neither Jade nor Indigo for what a person types", () => {
    for (const Form of [SalesOrderForm, PurchaseOrderForm, JournalForm]) {
      expect(html(<Form data={books} onSaved={props.onSaved} onClose={close} />)).not.toMatch(/--posted|--proposed|oz-proposed/);
    }
  });
});

describe("stock going out", () => {
  const delivery = { orderId: "so-uuid", orderNumber: "5", lineNo: 1, orderDate: "2026-07-10", customer: "Acme", productId: "p", sku: "S-1", product: "Sensor", uom: "unit", ordered: "8", delivered: "2", remaining: "6" };
  const data = { ...limited, deliveries: [delivery, { ...delivery, lineNo: 2, productId: "gone", product: "Cable" }] };
  const place = limited.inventoryAvailability[0]!;

  it("lists what to send without ids, and offers only what is in stock to those who may move it", () => {
    const shown = html(<Inventory {...props} data={data} can={only("inventory:write")} />);
    expect(shown).toMatch(/SO 5.*Acme.*S-1 Sensor.*>8<.*>6<.*>5</s);
    expect(shown.match(/aria-label="Deliver [^"]+"/g)).toEqual(['aria-label="Deliver Sensor, SO 5"']);
    expect(shown).not.toContain("so-uuid");
    const reader = html(<Inventory {...props} data={data} can={only()} />);
    expect(reader).toContain("SO 5");
    expect(reader).not.toMatch(/Deliver Sensor|Write off stock/);
  });

  it("starts a delivery with what is left, and asks for the place only when there is a choice", () => {
    const one = html(<DeliveryForm line={delivery} data={data} onSaved={props.onSaved} onClose={() => undefined} />);
    expect(one).toContain('value="6"');
    expect(one).toContain("5 available at Main.");
    expect(one).not.toContain("<select");
    const two = { ...data, inventoryAvailability: [place, { ...place, locationId: "l2", locationName: "Shop", available: "3" }] };
    expect(html(<DeliveryForm line={delivery} data={two} onSaved={props.onSaved} onClose={() => undefined} />)).toMatch(/<select.*Main.*Shop/s);
    expect(inStock(two, "p")).toBe("5 at Main and 3 at Shop");
    expect(inStock(two, "gone")).toBe("None");
  });

  it("writes off only what is there", () => {
    const idle = { id: "q", sku: "S-2", name: "Cable", uom: "unit", costingMethod: "fifo", isActive: true };
    const form = html(<WriteOffForm data={{ ...data, inventory: { ...data.inventory, products: [...data.inventory.products, idle] } }} onSaved={props.onSaved} onClose={() => undefined} />);
    expect(form).toContain("S-1 Sensor");
    expect(form).not.toContain("S-2 Cable");
  });

  it("shows on the order what was delivered, and no cancel once something was", () => {
    const line = { description: "Sensor", quantity: "8", unitPrice: money, discountBps: 0, taxRateBps: 0 };
    const order = (deliveredQty: string) => ({ id: "so-uuid", number: "5", partyId: "v", currency: "USD", scale: 2, orderDate: "2026-07-10", status: "confirmed", total: money, lines: [{ ...line, productId: "p", deliveredQty }, { ...line, description: "Advice" }] });
    const page = (deliveredQty: string, ...permissions: string[]) => html(<SalesOrderPage {...props} data={data} order={order(deliveredQty)} onClose={() => undefined} can={only(...permissions)} />);
    expect(page("2", "crm:write")).toMatch(/>Delivered<.*>2<.*No delivery/s);
    expect(page("2", "crm:write")).not.toMatch(/Cancel order|Deliver Sensor/);
    expect(page("0", "crm:write", "inventory:write")).toMatch(/Cancel order.*Deliver Sensor, SO 5/s);
  });

  it("lets a sales line name a product or none", () => {
    expect(html(<SalesOrderForm data={data} onSaved={props.onSaved} onClose={() => undefined} />)).toMatch(/aria-label="Product, line 1"><option value="" selected="">None<\/option><option value="p">S-1 Sensor/);
  });
});
