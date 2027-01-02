import { formatAmount, formatBps } from "@ozeno/zenui";
import type { DashboardData, PreviewChangeDto } from "./api";
import { entryName, invoiceName, purchaseName, saleName } from "./documents";
import { inWords, statusOf, type DocumentKind } from "./status";

/** The names the reader may see for recorded ids, by the kind of record. */
export type Names = Readonly<Record<"account" | "party" | "product" | "location" | "stage" | "opportunity" | "purchaseLine" | "order" | "invoice" | "entry", ReadonlyMap<string, string>>>;

/** A line's id is unique only within its order, so an id used twice with different words stays an id. */
function purchaseLineNames(data: DashboardData): ReadonlyMap<string, string> {
  const found = new Map<string, Set<string>>();
  for (const line of data.purchaseOrders.flatMap((order) => order.lines)) {
    found.set(line.lineId, (found.get(line.lineId) ?? new Set()).add(line.description));
  }
  return new Map([...found].flatMap(([id, [only, ...others]]) => (only === undefined || others.length > 0 ? [] : [[id, only] as const])));
}

export function namesIn(data: DashboardData): Names {
  return {
    account: new Map(data.accounts.map((account) => [account.id, `${account.code} ${account.name}`])),
    party: new Map(data.parties.map((party) => [party.id, party.name])),
    product: new Map(data.inventory.products.map((product) => [product.id, product.name])),
    location: new Map(data.inventory.locations.map((location) => [location.id, location.name])),
    stage: new Map(data.pipelineStages.map((stage) => [stage.id, stage.name])),
    opportunity: new Map(data.opportunities.map((opportunity) => [opportunity.id, opportunity.title])),
    purchaseLine: purchaseLineNames(data),
    // Warehouse staff know a sales order only from its deliveries.
    order: new Map([...data.deliveries.map((line) => [line.orderId, saleName({ number: line.orderNumber })] as const), ...data.salesOrders.map((order) => [order.id, saleName(order)] as const), ...data.purchaseOrders.map((order) => [order.id, purchaseName(order)] as const)]),
    invoice: new Map(data.invoices.map((invoice) => [invoice.id, invoiceName(invoice)])),
    entry: new Map(data.journalEntries.map((entry) => [entry.id, entryName(entry)])),
  };
}

const NAMED: Readonly<Record<string, keyof Names>> = {
  account_id: "account",
  revenue_account_id: "account",
  party_id: "party",
  vendor_party_id: "party",
  product_id: "product",
  source_location_id: "location",
  dest_location_id: "location",
  location_id: "location",
  preferred_vendor_party_id: "party",
  stage_id: "stage",
  from_stage_id: "stage",
  to_stage_id: "stage",
  opportunity_id: "opportunity",
  purchase_line_id: "purchaseLine",
  order_id: "order",
  purchase_order_id: "order",
  sales_order_id: "order",
  invoice_id: "invoice",
  entry_id: "entry",
  posted_entry_id: "entry",
  reversal_entry_id: "entry",
  reversal_of_id: "entry",
};

const AMOUNTS: ReadonlySet<string> = new Set([
  "debit",
  "credit",
  "amount",
  "amount_currency",
  "unit_price",
  "unit_cost",
  "remaining_value",
  "expected_revenue",
  "grand_total",
  "functional_total",
]);

const NUMBERS: ReadonlySet<string> = new Set(["quantity", "ordered_qty", "received_qty", "billed_qty", "delivered_qty", "remaining_qty", "min_qty", "max_qty", "multiple_qty", "fx_rate", "booking_rate"]);

const CODES: ReadonlySet<string> = new Set(["status", "direction", "probability_source", "source_type", "from_category", "to_category", "kind", "type"]);

const DOCUMENTS: Readonly<Record<string, DocumentKind>> = { invoices: "invoice", sales_orders: "salesOrder", purchase_orders: "purchaseOrder" };

const FIELD_NAMES: Readonly<Record<string, string>> = {
  party_id: "Customer or vendor",
  vendor_party_id: "Vendor",
  source_location_id: "From",
  dest_location_id: "To",
  from_stage_id: "From stage",
  to_stage_id: "To stage",
  from_category: "From outcome",
  to_category: "To outcome",
  entry_id: "Journal entry",
  posted_entry_id: "Journal entry",
  reversal_entry_id: "Opposite entry",
  reversal_of_id: "Opposite of",
  source_id: "Source",
  source_type: "Source type",
  settled_on: "Paid on",
  issue_date: "Date",
  due_date: "Due on",
  revenue_account_id: "Account",
  discount_bps: "Discount",
  line_no: "Line",
  ordered_qty: "Ordered quantity",
  received_qty: "Received quantity",
  billed_qty: "Billed quantity",
  delivered_qty: "Delivered quantity",
  sales_line_no: "Order line",
  min_qty: "Minimum",
  max_qty: "Target",
  multiple_qty: "Order multiple",
  preferred_vendor_party_id: "Preferred vendor",
  location_id: "Place",
  remaining_qty: "Remaining quantity",
  amount_currency: "Amount in its currency",
  functional_total: "Total in the company's currency",
  grand_total: "Total",
  fx_rate: "Exchange rate",
  booking_rate: "Exchange rate",
  tax_rate_bps: "Tax rate",
  probability_bps: "Chance of winning",
  probability_source: "Chance set by",
  move_id: "Stock movement",
  scale: "Decimal places",
  is_active: "Active",
  is_cash: "Bank or cash",
  sku: "Code",
  uom: "Unit",
  costing_method: "Costing",
};

/** What a person checks first. Fields not listed follow in the recorded order. */
const FIRST: readonly string[] = [
  "line_no",
  "account_id",
  "product_id",
  "description",
  "debit",
  "credit",
  "quantity",
  "unit_price",
  "discount_bps",
  "party_id",
  "direction",
  "grand_total",
  "status",
  "from_stage_id",
  "to_stage_id",
  "stage_id",
  "source_location_id",
  "dest_location_id",
];

const rank = (field: string) => (FIRST.includes(field) ? FIRST.indexOf(field) : FIRST.length);

export function inReadingOrder<T>(items: readonly T[], fieldOf: (item: T) => string): readonly T[] {
  return [...items].sort((a, b) => rank(fieldOf(a)) - rank(fieldOf(b)));
}

/** Right-aligned in a table. */
export function isFigure(field: string): boolean {
  return AMOUNTS.has(field) || NUMBERS.has(field) || field.endsWith("_bps");
}

export function fieldName(field: string): string {
  return FIELD_NAMES[field] ?? inWords(field.replace(/_id$/, ""));
}

/** Groups thousands and keeps every recorded digit. Only trailing zeros beyond `places` go. */
function decimal(value: string, places: number): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (match === null) {
    return value;
  }
  const fraction = (match[3] ?? "").replace(/0+$/, "").padEnd(places, "0");
  return `${match[1]}${formatAmount(match[2]!, 0)}${fraction === "" ? "" : `.${fraction}`}`;
}

/** A recorded value in the reader's words. Anything this list does not know is shown as recorded. */
export function fieldValue(table: string, field: string, value: string | null, names: Names, scale: number): string {
  if (value === null) {
    return "None";
  }
  if (AMOUNTS.has(field)) {
    return decimal(value, scale);
  }
  if (NUMBERS.has(field)) {
    return decimal(value, 0);
  }
  if (field.endsWith("_bps") && /^\d{1,4}$|^10000$/.test(value)) {
    return formatBps(Number(value));
  }
  if (CODES.has(field)) {
    const document = field === "status" ? DOCUMENTS[table] : undefined;
    return value === "ai_predicted" ? "Estimated by an agent" : document === undefined ? inWords(value) : statusOf(document, value).word;
  }
  if (field === "is_active" || field === "is_cash") {
    return value === "true" ? "Yes" : "No";
  }
  if (field === "costing_method") {
    return COSTING.get(value) ?? inWords(value);
  }
  return nameOf(field, value, names) ?? value;
}

/** The name of the record a field points to, when the reader may see it. */
function nameOf(field: string, value: string, names: Names): string | undefined {
  if (field === "source_id") {
    return names.invoice.get(value) ?? names.entry.get(value);
  }
  const kind = NAMED[field];
  return kind === undefined ? undefined : names[kind].get(value);
}

/** How the cost of what is sold is worked out. */
export const COSTING: ReadonlyMap<string, string> = new Map([
  ["fifo", "First in, first out"],
  ["avco", "Average cost"],
  ["standard", "Standard cost"],
]);

/** Tables whose records have a name of their own. */
const NAMED_TABLES: Readonly<Record<string, keyof Names>> = { opportunities: "opportunity", parties: "party", accounts: "account", products: "product", sales_orders: "order", purchase_orders: "order", invoices: "invoice", journal_entries: "entry" };

const TABLES: Readonly<Record<string, string>> = {
  parties: "contact",
  accounts: "account",
  products: "product",
  journal_entries: "journal entry",
  journal_lines: "journal line",
  invoices: "invoice or bill",
  invoice_lines: "invoice or bill line",
  valuation_layers: "stock value",
  opportunities: "opportunity",
  stage_events: "stage change",
  sales_orders: "sales order",
  sales_order_lines: "sales order line",
  settlements: "payment",
  stock_moves: "stock movement",
  purchase_orders: "purchase order",
  purchase_order_lines: "purchase order line",
  purchase_bill_lines: "billed line",
  reorder_rules: "stock level",
};

export interface Block {
  /** New lines of one document, to show together as a table. Otherwise records, each with its own fields. */
  readonly lines: boolean;
  readonly changes: readonly PreviewChangeDto[];
}

/** The key of the document a line belongs to, without what tells its lines apart. */
const documentKey = ({ line_no: _no, line_id: _id, ...rest }: PreviewChangeDto["record"]) => rest;

/** Keeps the recorded order and leaves nothing out. */
export function blocksOf(changes: readonly PreviewChangeDto[]): readonly Block[] {
  const keyOf = (change: PreviewChangeDto) =>
    change.operation === "insert" && ("line_no" in change.record || change.table === "purchase_order_lines") ? JSON.stringify([change.table, documentKey(change.record)]) : "";
  const blocks: { key: string; lines: boolean; changes: PreviewChangeDto[] }[] = [];
  for (const change of changes) {
    const key = keyOf(change);
    const last = blocks.at(-1);
    if (last?.key === key) {
      last.changes.push(change);
    } else {
      blocks.push({ key, lines: key !== "", changes: [change] });
    }
  }
  return blocks;
}

/** Tables whose id says nothing to a reader; what the proposal is about names the record. */
const NAMELESS: ReadonlySet<string> = new Set(["reorder_rules"]);

/** Which record a change is about: "New journal entry, new #1", "Purchase order, po-1" or, for a table, "New journal lines, new #1". */
export function recordName(change: PreviewChangeDto, names: Names, plural = false): string {
  const thing = TABLES[change.table] ?? inWords(change.table).toLowerCase();
  const named = NAMED_TABLES[change.table];
  // A record that does not exist yet has its name among the new values.
  const own = (id: string) => (named === undefined ? undefined : (names[named].get(id) ?? change.fields.find(({ field }) => field === "name" || field === "title")?.after ?? undefined));
  const ids = Object.entries(NAMELESS.has(change.table) ? {} : plural ? documentKey(change.record) : change.record).flatMap(([field, value]) =>
    value === null || (field === "line_no" && change.operation === "insert")
      ? []
      : [(field === "id" ? own(value) : field === "line_id" && change.module === "purchase" ? names.purchaseLine.get(value) : nameOf(field, value, names)) ?? value],
  );
  const verb = { insert: "New ", update: "", delete: "Removed " }[change.operation];
  return inWords([`${verb}${thing}${plural ? "s" : ""}`, ...ids].join(", "));
}

const MODULES: readonly (readonly [string, string])[] = [
  ["inventory", "Inventory"],
  ["purchase", "Purchasing"],
  ["crm", "Sales"],
  ["contacts", "Contacts"],
  ["company", "Company"],
  ["accounting", "Accounting"],
];

/** Goods first, then documents, then accounts. A module this list does not know comes last, never left out. */
export function byModule(changes: readonly PreviewChangeDto[]): readonly { readonly name: string; readonly changes: readonly PreviewChangeDto[] }[] {
  const known = new Map(MODULES);
  const order = [...new Set([...known.keys(), ...changes.map((change) => change.module)])];
  return order
    .map((module) => ({ name: known.get(module) ?? inWords(module), changes: changes.filter((change) => change.module === module) }))
    .filter((group) => group.changes.length > 0);
}
