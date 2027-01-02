import {
  computeTrialBalance,
  type AccountType,
  type DocumentDirection,
  type Invoice,
  type InvoiceStatus,
} from "@ozeno/accounting";
import type { Opportunity, PipelineStageDefinition } from "@ozeno/crm";
import type {
  InventoryState,
  Product,
  StockLocation,
  StockMove,
  StockReservation,
  ValuationLayer,
} from "@ozeno/inventory";
import {
  createMoney,
  TenantIsolationError,
  toDecimalString,
  validateAndPostEntry,
  type CurrencyCode,
  type JournalEntry,
  type Money,
  type Party,
  type SecurityContext,
} from "@ozeno/kernel";
import type { PurchaseOrder, PurchaseOrderStatus } from "@ozeno/purchase";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  briefDays,
  buildBrief,
  computeTotals,
  stockLowOf,
  PulseError,
  runPulseQuery,
  type DailyBrief,
  type PulseConfig,
  type PulseRow,
  type PulseSource,
} from "../src/index.js";

const TENANT = "tenant-pulse";
const COMPANY = "co-pulse";
const scope = { tenantId: TENANT, companyId: COMPANY } as const;
const USD = "USD" as CurrencyCode;
const EUR = "EUR" as CurrencyCode;
const IDR = "IDR" as CurrencyCode;

const ctx: SecurityContext = {
  tenantId: TENANT,
  companyId: COMPANY,
  actorType: "human",
  actorId: "user-pulse",
};

const CASH = "1000-cash";
const AR = "1100-ar";
const INV = "1300-inv";
const AP = "2100-ap";
const INTERIM = "2300-interim";
const REV = "4000-rev";
const COGS = "5000-cogs";
const PPV = "5100-ppv";
const POOL = [CASH, REV, COGS, INV] as const;

function account(id: string, type: AccountType) {
  return { ...scope, id, code: id, name: id, type, isActive: true };
}

const ACCOUNTS = [
  account(CASH, "asset"),
  account(AR, "asset"),
  account(INV, "asset"),
  account(AP, "liability"),
  account(INTERIM, "liability"),
  account(REV, "revenue"),
  account(COGS, "expense"),
  account(PPV, "expense"),
];

const CONFIG: PulseConfig = {
  currency: USD,
  scale: 2,
  cashAccountIds: [CASH],
  documentAccountIds: [AR, INV],
  cogsAccountId: COGS,
  stockInterimAccountId: INTERIM,
  purchasePriceVarianceAccountId: PPV,
};

/** Its last 30 days are April, and the 30 before are 2 to 31 March. */
const TODAY = "2026-04-30";
const APRIL = { from: "2026-04-01", to: "2026-04-30" };

const usd = (minorUnits: bigint): Money => createMoney(minorUnits, USD, 2);

function post(
  id: string,
  entryDate: string,
  debitAccountId: string,
  creditAccountId: string,
  amount: bigint,
  currency: CurrencyCode = USD,
  scale = 2,
): JournalEntry {
  return validateAndPostEntry({
    id,
    tenantId: TENANT,
    companyId: COMPANY,
    currency,
    entryDate,
    lines: [
      {
        accountId: debitAccountId,
        debit: createMoney(amount, currency, scale),
        credit: createMoney(0n, currency, scale),
      },
      {
        accountId: creditAccountId,
        debit: createMoney(0n, currency, scale),
        credit: createMoney(amount, currency, scale),
      },
    ],
  });
}

const LEDGER: readonly JournalEntry[] = [
  post("je-1", "2026-03-15", CASH, REV, 100000n),
  post("je-2", "2026-03-15", COGS, INV, 40000n),
  post("je-3", "2026-04-10", CASH, REV, 50000n),
  post("je-4", "2026-04-10", COGS, INV, 30000n),
  post("je-5", "2026-05-01", CASH, REV, 999n),
  post("je-6", "2026-04-12", INV, INTERIM, 7000n),
  post("je-7", "2026-04-13", PPV, INTERIM, 601n),
];

interface InvoiceOptions {
  readonly issueDate?: string;
  readonly dueDate?: string;
  readonly paid?: bigint;
  readonly currency?: CurrencyCode;
  readonly scale?: number;
}

function makeInvoice(
  id: string,
  partyId: string,
  direction: DocumentDirection,
  amount: bigint,
  status: InvoiceStatus,
  options: InvoiceOptions = {},
): Invoice {
  const currency = options.currency ?? USD;
  const scale = options.scale ?? 2;
  return {
    id,
    ...scope,
    direction,
    partyId,
    currency,
    scale,
    issueDate: options.issueDate ?? "2026-04-01",
    ...(options.dueDate === undefined ? {} : { dueDate: options.dueDate }),
    lines: [
      {
        description: id,
        quantity: "1",
        unitPrice: createMoney(amount, currency, scale),
        taxRateBps: 0,
        revenueOrExpenseAccountId: REV,
      },
    ],
    status,
    amountPaid: createMoney(options.paid ?? 0n, currency, scale),
  };
}

const INV_A = makeInvoice("inv-a", "p1", "customer_invoice", 40001n, "posted", {
  issueDate: "2026-03-01",
  dueDate: "2026-03-30",
});
const INV_B = makeInvoice("inv-b", "p2", "customer_invoice", 59999n, "posted", {
  issueDate: "2026-04-30",
});
const INV_DRAFT = makeInvoice("inv-d", "p3", "customer_invoice", 1000n, "draft");
const INV_VOID = makeInvoice("inv-v", "p1", "customer_invoice", 5000n, "voided");
const BILL = makeInvoice("bill-1", "p9", "vendor_bill", 25000n, "partially_paid", {
  issueDate: "2026-04-05",
  paid: 5000n,
});
const BASE_INVOICES: readonly Invoice[] = [INV_A, INV_B, INV_DRAFT, INV_VOID, BILL];

const STAGES: readonly PipelineStageDefinition[] = [
  { ...scope, id: "st-open", name: "Qualify", sequence: 1, category: "open", defaultProbabilityBps: 5000 },
  { ...scope, id: "st-won", name: "Won", sequence: 2, category: "won", defaultProbabilityBps: 10000 },
  { ...scope, id: "st-lost", name: "Lost", sequence: 3, category: "lost", defaultProbabilityBps: 0 },
];

const OPPORTUNITIES: readonly Opportunity[] = [
  {
    ...scope,
    id: "opp-1",
    partyId: "p1",
    ownerId: "owner-1",
    title: "Renewal",
    stageId: "st-open",
    expectedRevenue: usd(1001n),
    probabilityBps: 5000,
    probabilitySource: "manual",
  },
  {
    ...scope,
    id: "opp-2",
    partyId: "p2",
    ownerId: "owner-1",
    title: "Closed",
    stageId: "st-won",
    expectedRevenue: usd(5000n),
    probabilityBps: 10000,
    probabilitySource: "manual",
  },
];

function product(id: string): Product {
  return {
    ...scope,
    id,
    sku: id,
    name: id,
    uom: "ea",
    tracking: "none",
    costingMethod: "fifo",
    isActive: true,
  };
}

const LOCATIONS: readonly StockLocation[] = [
  { ...scope, id: "loc-main", code: "MAIN", name: "Main", type: "internal", isActive: true },
];

const MOVES: readonly StockMove[] = [
  {
    ...scope,
    id: "m-in-a",
    productId: "p-a",
    sourceLocationId: "loc-vendor",
    destLocationId: "loc-main",
    quantity: toDecimalString("2"),
    moveDate: "2026-03-10",
  },
  {
    ...scope,
    id: "m-in-b",
    productId: "p-b",
    sourceLocationId: "loc-vendor",
    destLocationId: "loc-main",
    quantity: toDecimalString("1.5"),
    moveDate: "2026-03-12",
  },
];

const RESERVATIONS: readonly StockReservation[] = [
  {
    ...scope,
    id: "res-1",
    productId: "p-a",
    locationId: "loc-main",
    quantity: toDecimalString("1"),
    referenceId: "so-1",
    status: "active",
  },
];

const LAYER_WITH_REMAINING: ValuationLayer = {
  ...scope,
  id: "l-a",
  productId: "p-a",
  moveId: "m-in-a",
  remainingQty: toDecimalString("2"),
  unitCost: usd(250n),
  remainingValue: usd(500n),
  receivedDate: "2026-03-10",
};

const LAYER_DERIVED: ValuationLayer = {
  ...scope,
  id: "l-b",
  productId: "p-b",
  moveId: "m-in-b",
  remainingQty: toDecimalString("1.5"),
  unitCost: usd(333n),
  receivedDate: "2026-03-12",
};

const INVENTORY: InventoryState = {
  products: [product("p-a"), product("p-b"), product("p-widget")],
  locations: LOCATIONS,
  moves: MOVES,
  reservations: RESERVATIONS,
  valuationLayers: [LAYER_WITH_REMAINING, LAYER_DERIVED],
};

const PO_STATUSES: readonly PurchaseOrderStatus[] = [
  "rfq",
  "sent",
  "confirmed",
  "partially_received",
  "received",
  "billed",
  "cancelled",
];

const PURCHASE_ORDERS: readonly PurchaseOrder[] = PO_STATUSES.map((status) => ({
  ...scope,
  id: `po-${status}`,
  vendorPartyId: "v1",
  currency: USD,
  scale: 2,
  orderDate: "2026-04-02",
  lines: [
    {
      lineId: "l1",
      productId: "p-a",
      description: "Part",
      orderedQty: toDecimalString("1"),
      receivedQty: toDecimalString("0"),
      billedQty: toDecimalString("0"),
      unitPrice: usd(1000n),
      taxRateBps: 0,
      expenseOrInterimAccountId: INTERIM,
    },
  ],
  status,
}));

const PARTIES: readonly Party[] = ["p1", "p2", "p3", "p4", "p9"].map((id) => ({ ...scope, id, kind: "organization", name: `Contact ${id}`, isActive: true }));

function buildSource(overrides: Partial<PulseSource> = {}): PulseSource {
  return {
    accounts: ACCOUNTS,
    parties: PARTIES,
    journalEntries: LEDGER,
    invoices: BASE_INVOICES,
    opportunities: OPPORTUNITIES,
    pipelineStages: STAGES,
    inventory: INVENTORY,
    purchaseOrders: PURCHASE_ORDERS,
    ...overrides,
  };
}

/** The ledger part is always there: computeTotals applies no permission. */
function totalsOf(source: PulseSource, config = CONFIG, today = TODAY) {
  const { ledger, ...rest } = computeTotals(ctx, source, config, today);
  return { ...rest, ...ledger! };
}
const briefOf = (overrides: Partial<PulseSource> = {}, config = CONFIG, today = TODAY): DailyBrief => buildBrief(computeTotals(ctx, buildSource(overrides), config, today));
const checksOf = (brief: DailyBrief) => brief.findings.map((finding) => finding.check);

/* Helpers for independent per-group arithmetic and record comparison. */

interface Group {
  readonly currency: CurrencyCode;
  readonly scale: number;
}

const GROUPS: readonly Group[] = [
  { currency: USD, scale: 2 },
  { currency: EUR, scale: 2 },
  { currency: IDR, scale: 0 },
  { currency: USD, scale: 0 },
];

function unitKey(unit: { readonly currency: string; readonly scale: number }): string {
  return `${unit.currency}:${unit.scale}`;
}

function sumByUnit(
  items: readonly { readonly currency: string; readonly scale: number; readonly minorUnits: bigint }[],
): Record<string, bigint> {
  const totals: Record<string, bigint> = {};
  for (const item of items) {
    const key = unitKey(item);
    totals[key] = (totals[key] ?? 0n) + item.minorUnits;
  }
  return totals;
}

function nonZero(totals: Record<string, bigint>): Record<string, bigint> {
  return Object.fromEntries(Object.entries(totals).filter(([, value]) => value !== 0n));
}

function rowMoney(row: PulseRow, measure: string): { currency: string; scale: number; minorUnits: bigint } {
  const value = row.values[measure];
  if (typeof value !== "object") {
    throw new Error(`Expected a money row for measure ${measure}`);
  }
  return value;
}

const isOpenStatus = (status: InvoiceStatus): boolean => status === "posted" || status === "partially_paid";

const openMinor = (invoice: Invoice): bigint =>
  isOpenStatus(invoice.status)
    ? invoice.lines[0]!.unitPrice.minorUnits - invoice.amountPaid.minorUnits
    : 0n;

function balance(tb: ReturnType<typeof computeTrialBalance>, accountId: string): bigint {
  return tb.accounts.find((a) => a.accountId === accountId)?.netDebitMinusCredit ?? 0n;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

const toIsoDate = (d: Date): string => d.toISOString().slice(0, 10);
const dateArb = fc
  .date({ min: new Date("2026-01-01T00:00:00.000Z"), max: new Date("2026-06-30T00:00:00.000Z") })
  .map(toIsoDate);
const marchMayArb = fc
  .date({ min: new Date("2026-03-01T00:00:00.000Z"), max: new Date("2026-05-31T00:00:00.000Z") })
  .map(toIsoDate);
const amountArb = fc.bigInt({ min: 1n, max: 1_000_000n });
const groupArb = fc.constantFrom(...GROUPS);

interface InvoiceSpec {
  readonly group: Group;
  readonly direction: DocumentDirection;
  readonly status: InvoiceStatus;
  readonly partyId: string;
  readonly amount: bigint;
  readonly paidTenth: number;
  readonly issueDate: string;
}

const invoiceSpecArb: fc.Arbitrary<InvoiceSpec> = fc.record({
  group: groupArb,
  direction: fc.constantFrom<DocumentDirection>("customer_invoice", "vendor_bill"),
  status: fc.constantFrom<InvoiceStatus>("draft", "posted", "partially_paid", "paid", "voided"),
  partyId: fc.constantFrom("p1", "p2", "p3"),
  amount: amountArb,
  paidTenth: fc.integer({ min: 0, max: 9 }),
  issueDate: dateArb,
});

function toInvoice(spec: InvoiceSpec, index: number): Invoice {
  const issueDate = spec.issueDate > TODAY ? TODAY : spec.issueDate;
  return makeInvoice(`inv-${index}`, spec.partyId, spec.direction, spec.amount, spec.status, {
    issueDate,
    paid: spec.status === "paid" ? spec.amount : (spec.amount * BigInt(spec.paidTenth)) / 10n,
    currency: spec.group.currency,
    scale: spec.group.scale,
  });
}

interface EntrySpec {
  readonly group: Group;
  readonly date: string;
  readonly amount: bigint;
}

const entrySpecArb: fc.Arbitrary<EntrySpec> = fc.record({
  group: groupArb,
  date: dateArb,
  amount: amountArb,
});

const CUSTOMER_INVOICE_COUNT_SPEC = { dataset: "invoices", measures: ["count"] };

describe("brief totals: exact fixture values (specs/pulse-slice2.spec.md §3)", () => {
  it("computes cash, what is owed, sales, stock, deals and orders", () => {
    expect(totalsOf(buildSource())).toEqual({
      days: { today: TODAY, period: APRIL, previous: { from: "2026-03-02", to: "2026-03-31" } },
      currency: USD,
      scale: 2,
      posted: [{ debits: usd(227601n), credits: usd(227601n) }],
      cash: [usd(150000n)],
      unmarkedPaymentAccounts: [],
      customers: { open: [usd(100000n)], late: [{ amount: usd(40001n), oldestDays: 31 }] },
      suppliers: { open: [usd(20000n)], late: [{ amount: usd(20000n), oldestDays: 25 }] },
      largestDebtors: [
        { contact: { id: "p2", name: "Contact p2" }, amount: usd(59999n), customers: 2 },
        { contact: { id: "p1", name: "Contact p1" }, amount: usd(40001n), customers: 2 },
      ],
      revenue: { now: [usd(50000n)], before: [usd(100000n)] },
      costOfGoodsSold: { now: [usd(30000n)], before: [usd(40000n)] },
      goodsNotBilled: [usd(7601n)],
      priceVariance: [usd(601n)],
      // 500 kept on the layer, and 1.5 x 333 rounded to 500.
      stockValue: [usd(1000n)],
      // 1001 at 50% is 501; a won deal is not open.
      openDeals: [usd(501n)],
      openPurchaseOrders: 3,
      stockLow: { low: 0, late: 0, first: [] },
    });
  });

  it("covers the last 30 days with today, and the 30 before, across months and leap days", () => {
    expect(briefDays("2024-03-01")).toEqual({
      today: "2024-03-01",
      period: { from: "2024-02-01", to: "2024-03-01" },
      previous: { from: "2024-01-02", to: "2024-01-31" },
    });
    for (const day of ["2026-02-30", "30 April", ""]) {
      expect(() => briefDays(day)).toThrow(PulseError);
    }
  });

  it("names the accounts payments went through without the mark, but never receivables, tax or stock", () => {
    const paidInto = (accountId: string, reversedOn?: string) => {
      const entry = post("je-pay", "2026-04-20", accountId, AR, 100n);
      const invoice: Invoice = { ...makeInvoice("i", "p1", "customer_invoice", 100n, "paid", { paid: 100n }), settlements: [{ entryId: "je-pay", date: "2026-04-20", amount: usd(100n), ...(reversedOn === undefined ? {} : { reversedOn }) }] };
      return { accounts: [...ACCOUNTS, { ...account("1050-till", "asset"), name: "Till" }], journalEntries: [entry], invoices: [invoice] };
    };
    expect(totalsOf(buildSource(paidInto("1050-till"))).unmarkedPaymentAccounts).toEqual([{ id: "1050-till", name: "1050-till Till" }]);
    expect(totalsOf(buildSource(paidInto("1050-till", "2026-05-01"))).unmarkedPaymentAccounts).toHaveLength(1);
    for (const source of [paidInto(CASH), paidInto("1050-till", "2026-04-30")]) {
      expect(totalsOf(buildSource(source)).unmarkedPaymentAccounts).toEqual([]);
    }
    expect(totalsOf(buildSource(paidInto("1050-till")), CONFIG, "2026-04-19").unmarkedPaymentAccounts).toEqual([]);
  });
});

describe("the brief: figures", () => {
  it("adds up cash after settling and the margins", () => {
    expect(briefOf().figures).toMatchObject({
      cash: [usd(150000n)],
      customersOwe: { total: [usd(100000n)], late: [usd(40001n)] },
      suppliersAreOwed: { total: [usd(20000n)], late: [usd(20000n)] },
      cashAfterSettling: [usd(230000n)],
      grossMargin: { now: [{ currency: USD, bps: 4000 }], before: [{ currency: USD, bps: 6000 }] },
    });
  });

  it("says why a figure is unknown, and never shows it as zero", () => {
    const { cashAccountIds: _cash, cogsAccountId: _cogs, stockInterimAccountId: _interim, purchasePriceVarianceAccountId: _ppv, ...rest } = CONFIG;
    const brief = briefOf({}, { ...rest, cashAccountIds: [] });
    for (const figure of ["cash", "cashAfterSettling", "costOfGoodsSold", "grossMargin", "goodsNotBilled"] as const) {
      expect(brief.figures[figure]).toEqual({ unknown: expect.any(String) as unknown });
    }
    // A check that could not run is listed with its reason, never left out.
    expect(brief.notChecked).toEqual([
      { check: "margin_fell", reason: "This company has no stock accounts yet" },
      { check: "payment_account_unmarked", reason: "Mark your bank and cash accounts in Settings" },
    ]);
  });

  it("shows nothing owed and nothing sold as zero in the company's currency", () => {
    const { figures, findings, notChecked } = briefOf({ journalEntries: [], invoices: [], opportunities: [], purchaseOrders: [], inventory: { ...INVENTORY, valuationLayers: [] } });
    const zero = [usd(0n)];
    expect(figures).toEqual({
      cash: zero,
      customersOwe: { total: zero, late: zero },
      suppliersAreOwed: { total: zero, late: zero },
      cashAfterSettling: zero,
      revenue: { now: zero, before: zero },
      costOfGoodsSold: { now: zero, before: zero },
      grossMargin: { now: [], before: [] },
      goodsNotBilled: zero,
      stockValue: zero,
      openDeals: zero,
      openPurchaseOrders: 0,
    });
    expect(findings).toEqual([]);
    expect(notChecked).toEqual([{ check: "margin_fell", reason: "No sales in both periods to compare" }]);
  });

  it("holds only the parts it was given", () => {
    const { days, currency, scale, openPurchaseOrders } = computeTotals(ctx, buildSource(), CONFIG, TODAY);
    expect(buildBrief({ days, currency, scale, openPurchaseOrders: openPurchaseOrders! })).toEqual({ ...days, findings: [], notChecked: [], figures: { openPurchaseOrders: 3 } });
  });
});

describe("the brief: what needs a look (specs/pulse-slice2.spec.md §4)", () => {
  it("lists the fixture's findings as data, in a fixed order", () => {
    const brief = briefOf();
    expect(brief.findings).toEqual([
      { check: "customers_late", state: "attention", amount: usd(40001n), oldestDays: 31 },
      { check: "suppliers_late", state: "attention", amount: usd(20000n), oldestDays: 25 },
      { check: "margin_fell", state: "attention", currency: USD, beforeBps: 6000, nowBps: 4000 },
      { check: "purchase_prices_drifted", state: "attention", variance: usd(601n), costOfGoodsSold: usd(30000n) },
    ]);
    expect(brief.notChecked).toEqual([]);
  });

  it("calls an invoice late from the day after it is due", () => {
    const due = (dueDate: string) => checksOf(briefOf({ invoices: [makeInvoice("i", "p1", "customer_invoice", 100n, "posted", { dueDate })] }));
    expect(due("2026-04-30")).toEqual(expect.not.arrayContaining(["customers_late"]));
    expect(due("2026-04-29")).toContain("customers_late");
  });

  it("flags a customer over 40% only when three or more owe", () => {
    const owing = (...amounts: bigint[]) =>
      briefOf({ invoices: amounts.map((amount, i) => makeInvoice(`i-${i}`, `p${i + 1}`, "customer_invoice", amount, "posted", { issueDate: TODAY })) }).findings.filter((f) => f.check === "one_customer_owes_most");
    expect(owing(1000n)).toEqual([]);
    expect(owing(900n, 100n)).toEqual([]);
    expect(owing(4000n, 3000n, 3000n)).toEqual([]);
    expect(owing(4001n, 3000n, 2999n)).toEqual([{ check: "one_customer_owes_most", state: "attention", contact: { id: "p1", name: "Contact p1" }, amount: usd(4001n), shareBps: 4001 }]);
    expect(owing(4500n, 4500n, 1000n)).toHaveLength(2);
  });

  it("flags a margin that fell by 5 points, not by 4.99", () => {
    const cost = (amount: bigint) => checksOf(briefOf({ journalEntries: [...LEDGER.slice(0, 3), post("je-4", "2026-04-10", COGS, INV, amount)] }));
    expect(cost(22500n)).toContain("margin_fell");
    expect(cost(22497n)).not.toContain("margin_fell");
  });

  it("flags price variance over 2% of the cost of goods sold, in either direction, and is silent without the account", () => {
    const variance = (debit: string, credit: string, amount: bigint) => checksOf(briefOf({ journalEntries: [...LEDGER.slice(0, 6), post("je-7", "2026-04-13", debit, credit, amount)] }));
    expect(variance(PPV, INTERIM, 600n)).not.toContain("purchase_prices_drifted");
    expect(variance(PPV, INTERIM, 601n)).toContain("purchase_prices_drifted");
    expect(variance(INTERIM, PPV, 601n)).toContain("purchase_prices_drifted");
    const { purchasePriceVarianceAccountId: _ppv, ...without } = CONFIG;
    const brief = briefOf({}, without);
    expect(checksOf(brief)).not.toContain("purchase_prices_drifted");
    expect(brief.notChecked).toEqual([]);
  });

  it("puts a ledger that does not balance before everything else", () => {
    const corrupt: JournalEntry = {
      id: "je-corrupt",
      ...scope,
      currency: USD,
      lines: [
        { accountId: CASH, debit: usd(100n), credit: usd(0n) },
        { accountId: REV, debit: usd(0n), credit: usd(90n) },
      ],
      entryDate: "2026-04-02",
      postedAt: "2026-04-02T00:00:00.000Z",
      status: "posted",
    };
    expect(briefOf({ journalEntries: [...LEDGER, corrupt] }).findings[0]).toEqual({ check: "ledger_unbalanced", state: "stopped", debits: usd(227701n), credits: usd(227691n) });
  });

  it("names an unmarked payment account, or says that it could not check while no account is marked", () => {
    const totals = computeTotals(ctx, buildSource(), CONFIG, TODAY);
    const till = { id: "till", name: "1050 Till" };
    const ledger = { ...totals.ledger!, unmarkedPaymentAccounts: [till] };
    expect(buildBrief({ ...totals, ledger }).findings.at(-1)).toEqual({ check: "payment_account_unmarked", state: "attention", account: till });
    const { cash: _cash, ...noCash } = ledger;
    const unmarked = buildBrief({ ...totals, ledger: noCash });
    expect(checksOf(unmarked)).not.toContain("payment_account_unmarked");
    expect(unmarked.notChecked).toContainEqual({ check: "payment_account_unmarked", reason: "Mark your bank and cash accounts in Settings" });
  });
});

describe("Pulse pivot executor: allowlisted queries (spec §3.3)", () => {
  it("truncates an orderBy open_amount desc query to the largest party", () => {
    const result = runPulseQuery(ctx, buildSource(), {
      dataset: "invoices",
      dimensions: ["partyId"],
      measures: ["open_amount"],
      orderBy: { field: "open_amount", direction: "desc" },
      limit: 1,
    });
    expect(result.truncated).toBe(true);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ keys: { partyId: "p2" }, values: { open_amount: usd(59999n) } });
    // Everything that matched, not only the row that fits.
    expect([result.matched, result.totals]).toEqual([3, [{ open_amount: usd(40001n + 59999n + 20000n) }]]);
  });

  it("groups ledger lines by accountType and month with exact nets and line counts", () => {
    const result = runPulseQuery(ctx, buildSource(), {
      dataset: "ledger_lines",
      dimensions: ["accountType"],
      measures: ["net", "line_count"],
      timeGrain: "month",
    });
    const find = (accountType: string, period: string): PulseRow | undefined =>
      result.rows.find((r) => r.keys["accountType"] === accountType && r.keys["period"] === period);

    expect(find("asset", "2026-03")?.values).toEqual({ net: usd(60000n), line_count: 2 });
    expect(find("revenue", "2026-03")?.values).toEqual({ net: usd(-100000n), line_count: 1 });
    expect(find("expense", "2026-03")?.values).toEqual({ net: usd(40000n), line_count: 1 });
    expect(find("asset", "2026-04")?.values).toEqual({ net: usd(27000n), line_count: 3 });
    expect(find("revenue", "2026-04")?.values).toEqual({ net: usd(-50000n), line_count: 1 });
    expect(find("expense", "2026-04")?.values).toEqual({ net: usd(30601n), line_count: 2 });
    expect(find("liability", "2026-04")?.values).toEqual({ net: usd(-7601n), line_count: 2 });
    expect(find("asset", "2026-05")?.values).toEqual({ net: usd(999n), line_count: 1 });
  });

  it("keeps EUR, USD and same-currency different-scale groups partitioned", () => {
    const invoices = [
      makeInvoice("e1", "p7", "customer_invoice", 700n, "posted", { currency: EUR }),
      makeInvoice("u1", "p7", "customer_invoice", 300n, "posted"),
      makeInvoice("z1", "p7", "customer_invoice", 900n, "posted", { currency: USD, scale: 0 }),
    ];
    const source = buildSource({ invoices });
    const result = runPulseQuery(ctx, source, {
      dataset: "invoices",
      dimensions: ["partyId"],
      measures: ["open_amount"],
      orderBy: { field: "open_amount", direction: "desc" },
    });
    expect(
      result.rows.map((r) => rowMoney(r, "open_amount")).map((m) => [m.currency, m.scale, m.minorUnits]),
    ).toEqual([
      [EUR, 2, 700n],
      [USD, 0, 900n],
      [USD, 2, 300n],
    ]);
    expect(totalsOf(source).customers.open).toEqual([
      createMoney(700n, EUR, 2),
      createMoney(900n, USD, 0),
      createMoney(300n, USD, 2),
    ]);
  });

  it("applies the allowlisted between filter on the time field", () => {
    const result = runPulseQuery(ctx, buildSource(), {
      dataset: "invoices",
      dimensions: ["direction"],
      measures: ["count"],
      filters: [{ field: "issueDate", op: "between", from: "2026-04-01", to: "2026-04-30" }],
    });
    expect(result.rows.map((r) => r.keys["direction"]).sort()).toEqual(["customer_invoice", "vendor_bill"]);
  });
});

describe("Pulse as-of open items (accounting-settlements spec §4)", () => {
  const paidLater: Invoice = {
    ...makeInvoice("inv-late", "p4", "customer_invoice", 10000n, "paid", {
      issueDate: "2026-03-01",
      dueDate: "2026-03-31",
      paid: 10000n,
    }),
    postedOn: "2026-03-01",
    settlements: [{ entryId: "je-late", date: "2026-04-15", amount: usd(10000n) }],
  };
  const EARLY = "2026-04-10";

  it("counts an invoice paid later as open today, and drops it once paid", () => {
    const source = buildSource({ invoices: [paidLater] });
    expect(totalsOf(source, CONFIG, EARLY).customers).toEqual({ open: [usd(10000n)], late: [{ amount: usd(10000n), oldestDays: 10 }] });
    expect(totalsOf(source).customers).toEqual({ open: [], late: [] });
  });

  it("keeps the pivot open_amount at current state", () => {
    const result = runPulseQuery(ctx, buildSource({ invoices: [paidLater] }), {
      dataset: "invoices",
      dimensions: ["partyId"],
      measures: ["open_amount"],
    });
    expect(result.rows[0]?.values["open_amount"]).toEqual(usd(0n));
  });

});

describe("I-PULSE-01: determinism and deep-frozen inputs", () => {
  it("returns identical KPIs, briefs and pivots on repeated calls over frozen random inputs", () => {
    fc.assert(
      fc.property(
        fc.array(invoiceSpecArb, { maxLength: 8 }),
        fc.array(entrySpecArb, { maxLength: 8 }),
        (invoiceSpecs, entrySpecs) => {
          const source = deepFreeze(
            buildSource({
              invoices: invoiceSpecs.map(toInvoice),
              journalEntries: entrySpecs.map((spec, i) =>
                post(`je-${i}`, spec.date, CASH, REV, spec.amount, spec.group.currency, spec.group.scale),
              ),
            }),
          );

          const totals = computeTotals(ctx, source, CONFIG, TODAY);
          expect(computeTotals(ctx, source, CONFIG, TODAY)).toEqual(totals);
          expect(buildBrief(totals)).toEqual(buildBrief(totals));

          const query = { dataset: "invoices", dimensions: ["partyId"], measures: ["open_amount"] };
          expect(runPulseQuery(ctx, source, query)).toEqual(runPulseQuery(ctx, source, query));
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-PULSE-02: foreign tenant or company rows fail closed in every source collection", () => {
  type Scope = { readonly tenantId: string; readonly companyId: string };
  const withScope = <T extends Scope>(row: T, target: Scope): T => ({ ...row, ...target });

  const INJECTORS: readonly ((source: PulseSource, target: Scope) => PulseSource)[] = [
    (s, t) => ({ ...s, accounts: [...s.accounts, withScope(ACCOUNTS[0]!, t)] }),
    (s, t) => ({ ...s, parties: [...s.parties, withScope(PARTIES[0]!, t)] }),
    (s, t) => ({ ...s, journalEntries: [...s.journalEntries, withScope(LEDGER[0]!, t)] }),
    (s, t) => ({ ...s, invoices: [...s.invoices, withScope(BASE_INVOICES[0]!, t)] }),
    (s, t) => ({ ...s, opportunities: [...s.opportunities, withScope(OPPORTUNITIES[0]!, t)] }),
    (s, t) => ({ ...s, pipelineStages: [...s.pipelineStages, withScope(STAGES[0]!, t)] }),
    (s, t) => ({ ...s, inventory: { ...s.inventory, products: [...s.inventory.products, withScope(product("p-x"), t)] } }),
    (s, t) => ({ ...s, inventory: { ...s.inventory, locations: [...s.inventory.locations, withScope(LOCATIONS[0]!, t)] } }),
    (s, t) => ({ ...s, inventory: { ...s.inventory, moves: [...s.inventory.moves, withScope(MOVES[0]!, t)] } }),
    (s, t) => ({
      ...s,
      inventory: { ...s.inventory, reservations: [...s.inventory.reservations, withScope(RESERVATIONS[0]!, t)] },
    }),
    (s, t) => ({
      ...s,
      inventory: { ...s.inventory, valuationLayers: [...s.inventory.valuationLayers, withScope(LAYER_DERIVED, t)] },
    }),
    (s, t) => ({ ...s, purchaseOrders: [...s.purchaseOrders, withScope(PURCHASE_ORDERS[0]!, t)] }),
  ];

  const FOREIGN_SCOPES: readonly Scope[] = [
    { tenantId: "tenant-other", companyId: COMPANY },
    { tenantId: TENANT, companyId: "co-other" },
  ];

  it("throws TenantIsolationError from computeTotals and runPulseQuery", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: INJECTORS.length - 1 }),
        fc.constantFrom(...FOREIGN_SCOPES),
        (index, target) => {
          const source = INJECTORS[index]!(buildSource(), target);
          expect(() => computeTotals(ctx, source, CONFIG, TODAY)).toThrow(TenantIsolationError);
          expect(() => runPulseQuery(ctx, source, CUSTOMER_INVOICE_COUNT_SPEC)).toThrow(TenantIsolationError);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-PULSE-03: multi-currency and multi-scale groups equal independent per-group sums", () => {
  it("matches BigInt per-group sums for open AR/AP and cash across currencies and scales", () => {
    fc.assert(
      fc.property(
        fc.array(invoiceSpecArb, { maxLength: 12 }),
        fc.array(entrySpecArb, { maxLength: 12 }),
        (invoiceSpecs, entrySpecs) => {
          const invoices = invoiceSpecs.map(toInvoice);
          const entries = entrySpecs.map((spec, i) =>
            post(`je-${i}`, spec.date, CASH, REV, spec.amount, spec.group.currency, spec.group.scale),
          );
          const kpis = totalsOf(buildSource({ invoices, journalEntries: entries }));

          const expectedAr: Record<string, bigint> = {};
          const expectedAp: Record<string, bigint> = {};
          for (const invoice of invoices) {
            if (!isOpenStatus(invoice.status)) continue;
            const target = invoice.direction === "customer_invoice" ? expectedAr : expectedAp;
            const key = unitKey(invoice);
            target[key] = (target[key] ?? 0n) + openMinor(invoice);
          }
          const expectedCash: Record<string, bigint> = {};
          for (const spec of entrySpecs) {
            if (spec.date > TODAY) continue;
            const key = unitKey(spec.group);
            expectedCash[key] = (expectedCash[key] ?? 0n) + spec.amount;
          }

          expect(sumByUnit(kpis.customers.open)).toEqual(expectedAr);
          expect(sumByUnit(kpis.suppliers.open)).toEqual(expectedAp);
          expect(sumByUnit(kpis.cash!)).toEqual(expectedCash);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-PULSE-04: pivot totals equal ungrouped totals and KPI values", () => {
  const oppSpecArb = fc.record({
    group: groupArb,
    stageId: fc.constantFrom("st-open", "st-won", "st-lost"),
    amount: fc.bigInt({ min: 0n, max: 1_000_000n }),
    bps: fc.integer({ min: 0, max: 10_000 }),
  });
  const layerSpecArb = fc.record({
    group: groupArb,
    productId: fc.constantFrom("p-a", "p-b"),
    qty: fc.integer({ min: 0, max: 50 }),
    unit: fc.bigInt({ min: 0n, max: 100_000n }),
    remaining: fc.option(fc.bigInt({ min: 0n, max: 1_000_000n }), { nil: undefined }),
  });

  it("pivot sums by direction, party, stage, and product match the KPI and ungrouped totals", () => {
    fc.assert(
      fc.property(
        fc.array(invoiceSpecArb, { maxLength: 12 }),
        fc.array(oppSpecArb, { maxLength: 8 }),
        fc.array(layerSpecArb, { maxLength: 8 }),
        (invoiceSpecs, oppSpecs, layerSpecs) => {
          const opportunities: Opportunity[] = oppSpecs.map((spec, i) => ({
            ...scope,
            id: `opp-${i}`,
            partyId: "p1",
            ownerId: "owner-1",
            title: `Opp ${i}`,
            stageId: spec.stageId,
            expectedRevenue: createMoney(spec.amount, spec.group.currency, spec.group.scale),
            probabilityBps: spec.bps,
            probabilitySource: "manual",
          }));
          const valuationLayers: ValuationLayer[] = layerSpecs.map((spec, i) => ({
            ...scope,
            id: `layer-${i}`,
            productId: spec.productId,
            moveId: `m-${i}`,
            remainingQty: toDecimalString(String(spec.qty)),
            unitCost: createMoney(spec.unit, spec.group.currency, spec.group.scale),
            ...(spec.remaining === undefined
              ? {}
              : { remainingValue: createMoney(spec.remaining, spec.group.currency, spec.group.scale) }),
            receivedDate: "2026-03-10",
          }));
          const source = buildSource({
            invoices: invoiceSpecs.map(toInvoice),
            opportunities,
            purchaseOrders: [],
            inventory: { products: [], locations: [], moves: [], reservations: [], valuationLayers },
          });
          const kpis = totalsOf(source);

          const pivotSums = (
            dataset: "invoices" | "opportunities" | "inventory_valuation",
            measure: string,
            dimensions: readonly string[],
            filter: (row: PulseRow) => boolean = () => true,
          ): Record<string, bigint> =>
            nonZero(
              sumByUnit(
                runPulseQuery(ctx, source, { dataset, dimensions, measures: [measure] })
                  .rows.filter(filter)
                  .map((r) => rowMoney(r, measure)),
              ),
            );

          const invoiceTotal = pivotSums("invoices", "open_amount", []);
          expect(pivotSums("invoices", "open_amount", ["direction"], (r) => r.keys["direction"] === "customer_invoice")).toEqual(
            nonZero(sumByUnit(kpis.customers.open)),
          );
          expect(pivotSums("invoices", "open_amount", ["direction"], (r) => r.keys["direction"] === "vendor_bill")).toEqual(
            nonZero(sumByUnit(kpis.suppliers.open)),
          );
          expect(invoiceTotal).toEqual(nonZero(sumByUnit([...kpis.customers.open, ...kpis.suppliers.open])));
          expect(pivotSums("invoices", "open_amount", ["partyId"])).toEqual(invoiceTotal);

          const weightedTotal = pivotSums("opportunities", "weighted_revenue", []);
          expect(weightedTotal).toEqual(nonZero(sumByUnit(kpis.openDeals!)));
          expect(pivotSums("opportunities", "weighted_revenue", ["stageId"])).toEqual(weightedTotal);

          const valueTotal = pivotSums("inventory_valuation", "value", []);
          expect(valueTotal).toEqual(nonZero(sumByUnit(kpis.stockValue!)));
          expect(pivotSums("inventory_valuation", "value", ["productId"])).toEqual(valueTotal);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-PULSE-05: cash, revenue and COGS reconcile with computeTrialBalance", () => {
  it("matches the trial balance over the same date-filtered entries", () => {
    const entrySpecArb5 = fc.record({
      debit: fc.integer({ min: 0, max: POOL.length - 1 }),
      offset: fc.integer({ min: 1, max: POOL.length - 1 }),
      date: marchMayArb,
      amount: amountArb,
    });
    fc.assert(
      fc.property(fc.array(entrySpecArb5, { maxLength: 16 }), (specs) => {
        const entries = specs.map((s, i) =>
          post(`je-${i}`, s.date, POOL[s.debit]!, POOL[(s.debit + s.offset) % POOL.length]!, s.amount),
        );
        const kpis = totalsOf(buildSource({ journalEntries: entries }));

        const upToAsOf = computeTrialBalance(entries.filter((e) => e.entryDate <= TODAY));
        const inWindow = computeTrialBalance(
          entries.filter((e) => e.entryDate >= APRIL.from && e.entryDate <= APRIL.to),
        );
        expect(upToAsOf.isBalanced).toBe(true);
        expect(inWindow.isBalanced).toBe(true);

        expect(sumByUnit(kpis.cash!)["USD:2"] ?? 0n).toBe(balance(upToAsOf, CASH));
        expect(sumByUnit(kpis.revenue.now)["USD:2"] ?? 0n).toBe(-balance(inWindow, REV));
        expect(sumByUnit(kpis.costOfGoodsSold!.now)["USD:2"] ?? 0n).toBe(balance(inWindow, COGS));
      }),
      { numRuns: 1000 },
    );
  });
});

describe("I-PULSE-06: unknown names and random text are refused", () => {
  it("rejects an unknown dataset, field, extra key or operator, and between on a field without dates", () => {
    for (const query of [
      { dataset: "unknown_set", measures: ["count"] },
      { dataset: "invoices", dimensions: ["secretColumn"], measures: ["count"] },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "secretColumn", op: "eq", value: "x" }] },
      { dataset: "invoices", measures: ["count"], extra: 1 },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "issueDate", op: "gt", value: "2026-01-01" }] },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "partyId", op: "between", from: "a", to: "z" }] },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "issueDate", op: "between", from: "2026-02-30" }] },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "issueDate", op: "between", from: "2026-03-01", to: "2026-02-01" }] },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "issueDate", op: "between" }] },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "orderDate", op: "between", from: "2026-01-01" }] },
      { dataset: "invoices", dimensions: ["partyId", "partyId"], measures: ["count"] },
      { dataset: "invoices", dimensions: ["accountId"], measures: ["count"] },
      { dataset: "invoices", measures: ["debit"] },
      { dataset: "opportunities", dimensions: ["ownerId"], measures: ["count"] },
      { dataset: "invoices", measures: ["count"], orderBy: { field: "period", direction: "asc" } },
      { dataset: "invoices", measures: ["count"], limit: 1001 },
    ]) {
      expect(() => runPulseQuery(ctx, buildSource(), query)).toThrow();
    }
  });

  it("rejects every random string", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        expect(() => runPulseQuery(ctx, buildSource(), text)).toThrow();
      }),
      { numRuns: 1000 },
    );
  });
});

describe("I-PULSE-03: pivot money stays partitioned by currency and scale under ordering", () => {
  it("never merges currencies, orders within each unit by value desc, and sums per (party, unit)", () => {
    fc.assert(
      fc.property(fc.array(invoiceSpecArb, { minLength: 1, maxLength: 12 }), (specs) => {
        const invoices = specs.map(toInvoice);
        const rows = runPulseQuery(ctx, buildSource({ invoices }), {
          dataset: "invoices",
          dimensions: ["partyId"],
          measures: ["open_amount"],
          orderBy: { field: "open_amount", direction: "desc" },
        }).rows;

        const expected: Record<string, bigint> = {};
        for (const invoice of invoices.filter((i) => i.status !== "draft" && i.status !== "voided")) {
          const key = `${invoice.partyId}|${unitKey(invoice)}`;
          expected[key] = (expected[key] ?? 0n) + openMinor(invoice);
        }
        const actual: Record<string, bigint> = {};
        for (const row of rows) {
          const money = rowMoney(row, "open_amount");
          actual[`${row.keys["partyId"]}|${unitKey(money)}`] = money.minorUnits;
        }
        expect(actual).toEqual(expected);

        for (let i = 1; i < rows.length; i++) {
          const prev = rowMoney(rows[i - 1]!, "open_amount");
          const cur = rowMoney(rows[i]!, "open_amount");
          const prevUnit = unitKey(prev);
          const curUnit = unitKey(cur);
          expect(prevUnit <= curUnit).toBe(true);
          if (prevUnit === curUnit) {
            expect(prev.minorUnits >= cur.minorUnits).toBe(true);
          }
        }
      }),
      { numRuns: 1000 },
    );
  });
});

describe("Pulse hardening", () => {
  it("rejects duplicate measures instead of double-counting", () => {
    expect(() =>
      runPulseQuery(ctx, buildSource(), { dataset: "ledger_lines", measures: ["debit", "debit"] }),
    ).toThrow(/Duplicate measures/);
  });

  it("values layers beyond 20 significant digits exactly", () => {
    const layer: ValuationLayer = {
      ...LAYER_DERIVED,
      remainingQty: toDecimalString("123456789012.345678"),
      unitCost: usd(1_000_000_000_001n),
    };
    const source = buildSource({ inventory: { ...INVENTORY, valuationLayers: [layer] } });
    // 123456789012.345678 * 1000000000001 = 123456789012469134789012.345678
    expect(totalsOf(source).stockValue).toEqual([
      usd(123456789012469134789012n),
    ]);
  });

});

describe("Pulse pivot default status filter", () => {
  const total = (dataset: "invoices" | "purchase_orders", statuses?: string[]) =>
    runPulseQuery(ctx, buildSource(), {
      dataset,
      measures: ["count"],
      filters: statuses ? [{ field: "status", op: "in", values: statuses }] : [],
    }).rows[0]?.values["count"];

  it("hides draft/voided invoices and cancelled POs unless status is filtered", () => {
    expect(total("invoices")).toBe(BASE_INVOICES.length - 2);
    expect(total("invoices", ["draft", "voided"])).toBe(2);
    expect(total("purchase_orders")).toBe(PURCHASE_ORDERS.filter((p) => p.status !== "cancelled").length);
    expect(total("purchase_orders", ["cancelled"])).toBe(
      PURCHASE_ORDERS.filter((p) => p.status === "cancelled").length,
    );
  });
});

describe("the brief keeps three stock levels by name (specs/reorder-rules.spec.md §6)", () => {
  it("counts all of them, and names low ones first, then late ones, each by code", () => {
    const level = (code: string, state: string, lateSince?: string) => ({ code, name: code, state, ...(lateSince === undefined ? {} : { lateSince }) });
    const levels = [level("A", "waiting", "2026-04-01"), level("E", "low"), level("B", "enough"), level("D", "low"), level("C", "waiting"), level("F", "waiting", "2026-04-02")];
    expect(stockLowOf(levels)).toEqual({ low: 2, late: 2, first: [{ code: "D", name: "D", state: "low" }, { code: "E", name: "E", state: "low" }, { code: "A", name: "A", state: "late" }] });
  });
});
