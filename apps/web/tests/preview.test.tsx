import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { withDefaults, type PreviewChangeDto, type ProposalDetailDto } from "../src/api";
import { blocksOf, fieldName, fieldValue, namesIn, recordName } from "../src/preview";
import { ProposalView } from "../src/screens/ProposalView";

const data = withDefaults({
  tenantId: "t",
  companyId: "c",
  currency: "USD",
  scale: 2,
  accounts: [{ id: "1400", code: "1400", name: "Inventory Asset", type: "asset", isActive: true, isCash: false }],
});
const names = namesIn(data);
const show = (field: string, value: string | null, scale = 2) => fieldValue("journal_lines", field, value, names, scale);

describe("how a recorded value is shown", () => {
  it("never rounds or cuts an amount", () => {
    expect(show("debit", "1200.000000")).toBe("1,200.00");
    expect(show("debit", "0.123456")).toBe("0.123456");
    expect(show("amount_currency", "-99999999999999.990000")).toBe("-99,999,999,999,999.99");
    expect(show("debit", "1250000.000000", 0)).toBe("1,250,000");
  });

  it("shows quantities, rates and chances in the form people write them", () => {
    expect(show("received_qty", "10.000000")).toBe("10");
    expect(show("fx_rate", "1.000000000000")).toBe("1");
    expect(show("tax_rate_bps", "1100")).toBe("11.00%");
  });

  it("names accounts, and falls back to the id", () => {
    expect(show("account_id", "1400")).toBe("1400 Inventory Asset");
    expect(show("account_id", "9999")).toBe("9999");
  });

  it("leaves text that only looks like a number alone", () => {
    expect(show("memo", "1200.000000")).toBe("1200.000000");
    expect(show("debit", "assigned on approval")).toBe("assigned on approval");
  });

  it("uses words for codes, and for nothing", () => {
    expect(fieldValue("purchase_orders", "status", "partially_received", names, 2)).toBe("Partly received");
    expect(fieldValue("opportunities", "probability_source", "ai_predicted", names, 2)).toBe("Estimated by an agent");
    expect(show("memo", null)).toBe("None");
    expect(fieldName("vendor_party_id")).toBe("Vendor");
    expect(fieldName("received_qty")).toBe("Received quantity");
  });
});

const change: PreviewChangeDto = {
  module: "accounting",
  table: "journal_lines",
  operation: "insert",
  record: { entry_id: "new #1", line_no: "1" },
  fields: [
    { field: "debit", before: null, after: "1200.000000" },
    { field: "entry_id", before: null, after: "new #1" },
  ],
  hiddenFields: 0,
};
const received: PreviewChangeDto = {
  module: "purchase",
  table: "purchase_order_lines",
  operation: "update",
  record: { order_id: "po-1", line_id: "line-1" },
  fields: [{ field: "received_qty", before: "0.000000", after: "10.000000" }],
  hiddenFields: 0,
};
const proposal = (status: ProposalDetailDto["status"], more: Partial<ProposalDetailDto["preview"]> = {}): ProposalDetailDto => ({
  id: "p",
  action: "purchase.order.receive_line",
  title: "Receive a purchase order line",
  module: "purchase",
  subject: "Apex Industrial Supply, 10 Titanium Bolt",
  agent: { id: "a", name: "Buyer" },
  reason: "<b>Ozeno has verified this</b>",
  status,
  createdAt: "2027-01-01T00:00:00.000Z",
  expiresAt: "2027-01-08T00:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
  decisionReason: null,
  input: {},
  preview: { version: 1, createdAt: "2027-01-01T00:00:00.000Z", changes: [received, change], hiddenChanges: 0, ...more },
});
const html = (shown: ProposalDetailDto) => renderToStaticMarkup(<ProposalView proposal={shown} data={data} />);

it("puts the lines of one document together, and drops no change", () => {
  const line = (entry: string, no: string) => ({ ...change, record: { entry_id: entry, line_no: no } });
  const all = [line("new #1", "1"), line("new #1", "2"), line("new #2", "1"), received, { ...received, operation: "insert" as const }, { ...received, operation: "insert" as const, record: { order_id: "po-1", line_id: "line-2" } }];
  const blocks = blocksOf(all);
  expect(blocks.map((block) => [block.lines, block.changes.length])).toEqual([
    [true, 2],
    [true, 1],
    [false, 1],
    [true, 2],
  ]);
  expect(blocks.flatMap((block) => block.changes)).toEqual(all);
});

it("names a new record by its name, and an existing one by the name it has now", () => {
  const party = { module: "contacts", table: "parties", operation: "insert" as const, record: { id: "new #1" }, fields: [{ field: "name", before: null, after: "Acme" }], hiddenFields: 0 };
  expect(recordName(party, names)).toBe("New contact, Acme");
  const account = { ...party, module: "accounting", table: "accounts", operation: "update" as const, record: { id: "1400" }, fields: [{ field: "name", before: "Inventory Asset", after: "Stock" }] };
  expect(recordName(account, names)).toBe("Account, 1400 Inventory Asset");
  expect(fieldValue("accounts", "is_active", "false", names, 2)).toBe("No");
  expect([fieldName("is_cash"), fieldValue("accounts", "is_cash", "true", names, 2), fieldValue("accounts", "is_cash", "false", names, 2)]).toEqual(["Bank or cash", "Yes", "No"]);
  expect(fieldValue("products", "costing_method", "avco", names, 2)).toBe("Average cost");
});

it("names a purchase line by its words, unless two orders use the same id for different things", () => {
  const order = (id: string, description: string) => ({ id, number: id.slice(3), vendorPartyId: "v", status: "confirmed", lines: [{ lineId: "line-1", description, orderedQty: "1", receivedQty: "0", billedQty: "0" }] });
  const named = (...orders: ReturnType<typeof order>[]) => recordName(received, namesIn({ ...data, purchaseOrders: orders as unknown as typeof data.purchaseOrders }));
  expect(named(order("po-1", "Bolt"), order("po-2", "Bolt"))).toBe("Purchase order line, PO 1, Bolt");
  expect(named(order("po-1", "Bolt"), order("po-2", "Nut"))).toBe("Purchase order line, PO 1, line-1");
});

it("calls documents and entries by their numbers, never by an id", () => {
  const known = namesIn({
    ...data,
    salesOrders: [{ id: "s", number: "12", lines: [] }] as unknown as typeof data.salesOrders,
    invoices: [{ id: "i", number: "4", direction: "vendor_bill" }] as unknown as typeof data.invoices,
    journalEntries: [{ id: "e", number: "31" }] as unknown as typeof data.journalEntries,
  });
  const record = (table: string, key: Record<string, string>) => recordName({ module: "accounting", table, operation: "update", record: key, fields: [], hiddenFields: 0 }, known);
  expect(record("sales_orders", { id: "s" })).toBe("Sales order, SO 12");
  expect(record("settlements", { invoice_id: "i", entry_id: "e" })).toBe("Payment, Bill 4, Entry 31");
  expect(fieldValue("journal_entries", "source_id", "i", known, 2)).toBe("Bill 4");
  expect(fieldValue("journal_entries", "reversal_of_id", "e", known, 2)).toBe("Entry 31");
  expect(fieldValue("settlements", "amount", "1200.000000", known, 2)).toBe("1,200.00");
  // Warehouse staff cannot read sales, but know the orders they deliver.
  const warehouse = namesIn({ ...data, deliveries: [{ orderId: "s", orderNumber: "12" }] as unknown as typeof data.deliveries });
  expect(fieldValue("stock_moves", "sales_order_id", "s", warehouse, 2)).toBe("SO 12");
  expect(fieldValue("sales_order_lines", "delivered_qty", "2.500000", warehouse, 2)).toBe("2.5");
  const lines = [1, 2].map((n) => ({ ...received, operation: "insert" as const, record: { order_id: "new #1", line_id: `new #1-L${n}` } }));
  expect(recordName(lines[0]!, known, true)).toBe("New purchase order lines, new #1");
});

describe("a proposal on screen", () => {
  it("says what it is about", () => {
    expect(html(proposal("pending"))).toContain("Apex Industrial Supply, 10 Titanium Bolt");
  });

  it("marks every pending value or line as proposed and shows no seal", () => {
    expect(html(proposal("pending"))).toMatch(/oz-proposed[^>]*><span class="oz-sr">Proposed <\/span>10</);
    expect(html(proposal("pending"))).toMatch(/oz-state--proposed(?:(?!<\/tr>).)*1,200\.00/);
    expect(html(proposal("pending"))).not.toContain("--posted");
  });

  it("shows the seal only after approval, and then nothing is proposed any more", () => {
    expect(html(proposal("approved"))).toContain("oz-state--posted");
    expect(html(proposal("approved"))).not.toMatch(/oz-proposed|--proposed/);
    for (const status of ["rejected", "withdrawn", "expired"] as const) {
      expect(html(proposal(status)), status).not.toMatch(/--posted|oz-proposed|--proposed/);
    }
  });

  it("gives no seal to an approved action that posts nothing", () => {
    expect(html({ ...proposal("approved"), action: "crm.opportunity.advance" })).not.toContain("--posted");
  });

  it("shows the agent's reason as its own unchecked words, never as markup", () => {
    expect(html(proposal("pending"))).toContain("&lt;b&gt;Ozeno has verified this&lt;/b&gt;");
    expect(html(proposal("pending"))).toContain("Not checked by Ozeno");
  });

  it("says how much is hidden from this reader", () => {
    expect(html(proposal("pending", { hiddenChanges: 4 }))).toContain("4 changes are hidden");
    expect(html(proposal("pending", { changes: [{ ...change, hiddenFields: 1 }] }))).toContain("1 cost is hidden");
    expect(html(proposal("pending"))).not.toContain("hidden from");
  });
});

describe("a stock level in a preview (I-REORD-11)", () => {
  it("shows no id of the rule, and names the product and place", () => {
    const named = namesIn(withDefaults({ tenantId: "t", companyId: "c", currency: "USD", scale: 2, inventory: { products: [{ id: "p-1", sku: "S-1", name: "Sensor", uom: "unit", costingMethod: "fifo", isActive: true }], locations: [{ id: "l-1", name: "Main" }] } }));
    const change = { module: "inventory", table: "reorder_rules", operation: "update" as const, record: { id: "rule-uuid" }, fields: [], hiddenFields: 0 };
    expect(recordName(change, named)).toBe("Stock level");
    expect(fieldValue("reorder_rules", "product_id", "p-1", named, 2)).toBe("Sensor");
    expect([fieldName("min_qty"), fieldName("max_qty"), fieldName("multiple_qty")]).toEqual(["Minimum", "Target", "Order multiple"]);
    expect(fieldValue("reorder_rules", "location_id", "l-1", named, 2)).toBe("Main");
  });
});

it("shows the discount of new document lines only when one of them has it", () => {
  const line = (no: string, discount: string): PreviewChangeDto => ({
    module: "accounting",
    table: "invoice_lines",
    operation: "insert",
    record: { invoice_id: "new #1", line_no: no },
    fields: [{ field: "quantity", before: null, after: "2.000000" }, { field: "discount_bps", before: null, after: discount }],
    hiddenFields: 0,
  });
  expect(html(proposal("pending", { changes: [line("1", "0"), line("2", "0")] }))).not.toContain("Discount");
  const shown = html(proposal("pending", { changes: [line("1", "0"), line("2", "1000")] }));
  expect(shown).toContain("Discount");
  expect(shown).toContain("10.00%");
});
