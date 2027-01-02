import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError, type PreviewChangeDto, ProposalDetailDto, ProposalNameKind, ProposalNamesDto } from "../src/api";
import { blocksOf, fieldName, fieldValue, namesOf, recordName } from "../src/preview";
import { Approvals, DecisionView } from "../src/screens/Approvals";
import { waitingCount, type ProposalsState } from "../src/shell";
import { ProposalView } from "../src/screens/ProposalView";

/** What the server sends with a proposal, here with one account. */
const sent: ProposalNamesDto = { account: { "1400": "1400 Inventory Asset" } };
const names = namesOf(sent);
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
  names: sent,
});
const html = (shown: ProposalDetailDto) => renderToStaticMarkup(<ProposalView proposal={shown} scale={2} />);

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

it("names a purchase line by its words, and shows the id when the server sends none", () => {
  expect(recordName(received, namesOf({ order: { "po-1": "PO 1" }, purchaseLine: { "line-1": "Bolt" } }))).toBe("Purchase order line, PO 1, Bolt");
  expect(recordName(received, namesOf({ order: { "po-1": "PO 1" } }))).toBe("Purchase order line, PO 1, line-1");
});

it("calls documents and entries by their numbers, never by an id", () => {
  const known = namesOf({ order: { s: "SO 12" }, invoice: { i: "Bill 4" }, entry: { e: "Entry 31" } });
  const record = (table: string, key: Record<string, string>) => recordName({ module: "accounting", table, operation: "update", record: key, fields: [], hiddenFields: 0 }, known);
  expect(record("sales_orders", { id: "s" })).toBe("Sales order, SO 12");
  expect(record("settlements", { invoice_id: "i", entry_id: "e" })).toBe("Payment, Bill 4, Entry 31");
  expect(fieldValue("journal_entries", "source_id", "i", known, 2)).toBe("Bill 4");
  expect(fieldValue("journal_entries", "reversal_of_id", "e", known, 2)).toBe("Entry 31");
  expect(fieldValue("settlements", "amount", "1200.000000", known, 2)).toBe("1,200.00");
  // Warehouse staff cannot read sales, but the server still names the orders on their delivery list.
  const warehouse = namesOf({ order: { s: "SO 12" } });
  expect(fieldValue("stock_moves", "sales_order_id", "s", warehouse, 2)).toBe("SO 12");
  expect(fieldValue("sales_order_lines", "delivered_qty", "2.500000", warehouse, 2)).toBe("2.5");
  const lines = [1, 2].map((n) => ({ ...received, operation: "insert" as const, record: { order_id: "new #1", line_id: `new #1-L${n}` } }));
  expect(recordName(lines[0]!, known, true)).toBe("New purchase order lines, new #1");
});

describe("names from the server on a proposal (specs/page-loading.spec.md section 3)", () => {
  /** One field that points to a record of each kind, and what the reader calls that record. */
  const KINDS: Readonly<Record<ProposalNameKind, { readonly field: string; readonly name: string }>> = {
    account: { field: "account_id", name: "1400 Inventory Asset" },
    party: { field: "vendor_party_id", name: "Apex Supply" },
    product: { field: "product_id", name: "Steel flange" },
    location: { field: "dest_location_id", name: "Main store" },
    stage: { field: "to_stage_id", name: "Negotiation" },
    opportunity: { field: "opportunity_id", name: "Bolt contract" },
    purchaseLine: { field: "purchase_line_id", name: "Bolt, M8" },
    order: { field: "sales_order_id", name: "SO 12" },
    invoice: { field: "invoice_id", name: "Bill 4" },
    entry: { field: "entry_id", name: "Entry 31" },
  };
  const kinds = Object.keys(KINDS) as readonly ProposalNameKind[];
  const idOf = (kind: ProposalNameKind) => `uuid-${kind}`;
  const all: ProposalNamesDto = Object.fromEntries(kinds.map((kind) => [kind, { [idOf(kind)]: KINDS[kind].name }]));
  const pointing: PreviewChangeDto = {
    module: "inventory",
    table: "stock_moves",
    operation: "update",
    record: { id: "new #1" },
    fields: kinds.map((kind) => ({ field: KINDS[kind].field, before: idOf(kind), after: idOf(kind) })),
    hiddenFields: 0,
  };
  // The same records as keys of a change, and as the columns of new lines.
  const keyed: PreviewChangeDto = { module: "purchase", table: "purchase_order_lines", operation: "update", record: { order_id: idOf("order"), line_id: idOf("purchaseLine") }, fields: [], hiddenFields: 0 };
  const line: PreviewChangeDto = {
    module: "accounting",
    table: "journal_lines",
    operation: "insert",
    record: { entry_id: idOf("entry"), line_no: "1" },
    fields: [{ field: "account_id", before: null, after: idOf("account") }],
    hiddenFields: 0,
  };
  const shown = (named: ProposalNamesDto | undefined) => {
    const { names: _names, ...rest } = proposal("pending", { changes: [pointing, keyed, line] });
    return html(named === undefined ? rest : { ...rest, names: named });
  };

  it.each(kinds)("shows the name of the %s and not its id", (kind) => {
    expect(shown(all)).toContain(KINDS[kind].name);
    expect(shown(all)).not.toContain(idOf(kind));
  });

  it("draws no id of a named record anywhere", () => {
    expect(shown(all)).not.toContain("uuid-");
    expect(shown(all)).toContain("Purchase order line, SO 12, Bolt, M8");
  });

  it("shows an id without a name as the id", () => {
    const html = shown({ ...all, product: { "another-id": "Nut" } });
    expect(html).toContain(idOf("product"));
    expect(html).not.toContain(KINDS.product.name);
    expect(html).toContain(KINDS.party.name);
  });

  it.each(kinds)("shows the ids of the %s when that kind is absent, and the other names", (absent) => {
    const { [absent]: _gone, ...rest } = all;
    const html = shown(rest);
    expect(html).toContain(idOf(absent));
    for (const kind of kinds.filter((kind) => kind !== absent)) {
      expect(html).not.toContain(idOf(kind));
    }
  });

  it("shows the ids as they are when no names were sent", () => {
    for (const kind of kinds) {
      expect(shown(undefined)).toContain(idOf(kind));
    }
  });

  it("does not mistake a recorded value for a name every object has", () => {
    expect(fieldValue("parties", "party_id", "constructor", namesOf({ party: {} }), 2)).toBe("constructor");
  });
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
    const named = namesOf({ product: { "p-1": "Sensor" }, location: { "l-1": "Main" } });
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

describe("Approvals when something did not load (I-LOAD-12)", () => {
  const workspace = { tenantId: "t", companyId: "c", role: "owner", currency: "USD", scale: 2, needsSetup: false, tooLong: [] };
  const done = async () => undefined;
  const page = (proposals: ProposalsState, opened?: string) =>
    renderToStaticMarkup(
      <Approvals workspace={workspace} {...proposals} chosen={opened ?? null} onChoose={() => undefined} onClose={() => undefined} onCannotOpen={() => undefined} onMessage={() => undefined} onSaved={done} onStale={done} />,
    );
  const listed = { proposals: [proposal("pending")], more: false };
  const empty = { proposals: [], more: false };
  const failure = { error: new ApiError("The database is busy", 503) };

  it("lists what waits from the proposals and the workspace alone", () => {
    const shown = page({ list: listed, failure: null });
    expect(shown).toContain("Waiting for you");
    expect(shown).toContain("Receive a purchase order line");
    expect(shown).not.toMatch(/Try again|out of date|No proposals yet/);
  });

  it("says that there are none only when the list loaded", () => {
    expect(page({ list: empty, failure: null })).toContain("No proposals yet");
    expect(page({ list: null, failure: null })).toMatch(/Loading…/);
    expect(page({ list: null, failure: null })).not.toContain("No proposals yet");
  });

  it("shows a list that never loaded as failed, with Try again", () => {
    const shown = page({ list: null, failure });
    expect(shown).toMatch(/The proposals could not be loaded.*The database is busy.*Try again/);
    expect(shown).not.toMatch(/No proposals yet|Nothing is waiting|Waiting for you/);
  });

  it("keeps the proposal that was opened beside a list that did not load", () => {
    const shown = page({ list: null, failure }, "p");
    expect(shown).toContain("The proposals could not be loaded");
    expect(shown).toContain("oz-decision");
    expect(shown).not.toContain("Nothing is waiting");
  });

  it("keeps an earlier list and says that it may be out of date", () => {
    const shown = page({ list: listed, failure });
    expect(shown).toMatch(/This list may be out of date.*Try again.*Receive a purchase order line/);
    const none = page({ list: empty, failure });
    expect(none).toMatch(/This list may be out of date.*Try again/);
    expect(none).not.toContain("No proposals yet");
  });

  const detail = (state: Parameters<typeof DecisionView>[0]["state"]) =>
    renderToStaticMarkup(
      <DecisionView state={state} onRetry={() => undefined}>
        {(loaded) => <h2>{loaded.title}</h2>}
      </DecisionView>,
    );

  it("shows one proposal loading, then ready", () => {
    expect(detail({ status: "loading" })).toContain("Loading…");
    expect(detail({ status: "ready", value: proposal("pending"), reloading: false })).toBe("<h2>Receive a purchase order line</h2>");
  });

  it("shows one proposal that did not load, with Try again", () => {
    for (const error of [failure.error, new TypeError("Failed to fetch")]) {
      const shown = detail({ status: "failed", error });
      expect(shown).toMatch(/This proposal could not be loaded.*Try again/);
      expect(shown).not.toMatch(/Loading…|Failed to fetch/);
    }
  });

  it("says in the server's words that a proposal is gone, with nothing to try again", () => {
    const shown = detail({ status: "failed", error: new ApiError("Proposal not found", 404) });
    expect(shown).toContain("Proposal not found");
    expect(shown).not.toMatch(/Loading…|Try again/);
  });
});

it("counts what waits for the menu, and says no number it does not know", () => {
  const list = (more: boolean, ...statuses: ProposalDetailDto["status"][]) => ({ proposals: statuses.map((status) => proposal(status)), more });
  expect(waitingCount(null)).toBe("");
  expect(waitingCount(list(false))).toBe("");
  expect(waitingCount(list(false, "approved"))).toBe("");
  expect(waitingCount(list(false, "pending", "pending", "rejected"))).toBe("2");
  expect(waitingCount(list(true, "pending", "pending"))).toBe("2+");
  // Pending ones come first, so one that is not pending means every pending one is listed.
  expect(waitingCount(list(true, "pending", "approved"))).toBe("1");
});
