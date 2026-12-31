import {
  computeTrialBalance,
  type AccountType,
  type BankStatementLine,
  type DocumentDirection,
  type Invoice,
  type InvoiceStatus,
} from "@ozeno/accounting";
import type { Opportunity, PipelineStageDefinition } from "@ozeno/crm";
import type {
  InventoryState,
  Product,
  ReorderRule,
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
  type SecurityContext,
} from "@ozeno/kernel";
import type { PurchaseOrder, PurchaseOrderStatus } from "@ozeno/purchase";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildDailyBrief,
  computePulseKpis,
  narrateBrief,
  precedingPeriod,
  PulseError,
  runPulseQuery,
  translatePulseQuery,
  type DailyBrief,
  type PulseBriefNarrator,
  type PulseConfig,
  type PulseFinding,
  type PulseProposalRef,
  type PulseRow,
  type PulseSource,
  type PulseWindow,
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
  grantedPermissions: new Map(),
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
  cashAccountIds: [CASH],
  cogsAccountIds: [COGS],
  inventoryAssetAccountId: INV,
  stockInterimAccountId: INTERIM,
  purchasePriceVarianceAccountId: PPV,
};

const CONFIG_NO_PPV: PulseConfig = {
  cashAccountIds: [CASH],
  cogsAccountIds: [COGS],
  inventoryAssetAccountId: INV,
  stockInterimAccountId: INTERIM,
};

const WINDOW: PulseWindow = {
  asOfDate: "2026-04-30",
  period: { from: "2026-04-01", to: "2026-04-30" },
};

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

const PROPOSALS: readonly PulseProposalRef[] = [
  { ...scope, status: "pending" },
  { ...scope, status: "pending" },
  { ...scope, status: "committed" },
];

function buildSource(overrides: Partial<PulseSource> = {}): PulseSource {
  return {
    accounts: ACCOUNTS,
    journalEntries: LEDGER,
    invoices: BASE_INVOICES,
    opportunities: OPPORTUNITIES,
    pipelineStages: STAGES,
    inventory: INVENTORY,
    purchaseOrders: PURCHASE_ORDERS,
    proposals: PROPOSALS,
    ...overrides,
  };
}

function bankLine(id: string, status: BankStatementLine["status"]): BankStatementLine {
  return {
    ...scope,
    id,
    bankAccountId: CASH,
    txDate: "2026-04-03",
    amount: usd(-100n),
    reference: `REF-${id}`,
    counterparty: "Acme",
    fingerprint: `fp-${id}`,
    status,
  };
}

const RULE_WIDGET: ReorderRule = {
  ...scope,
  id: "rule-widget",
  productId: "p-widget",
  locationId: "loc-main",
  minQty: toDecimalString("10"),
  maxQty: toDecimalString("20"),
  isActive: true,
};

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
  if (row.currency === undefined || row.scale === undefined || typeof value !== "bigint") {
    throw new Error(`Expected a money row for measure ${measure}`);
  }
  return { currency: row.currency, scale: row.scale, minorUnits: value };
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
  const issueDate = spec.issueDate > WINDOW.asOfDate ? WINDOW.asOfDate : spec.issueDate;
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

describe("Pulse KPI pack: exact fixture values (spec §3.2)", () => {
  it("computes cash, AR/AP, net cash, margin, pipeline, inventory and interim balances", () => {
    const kpis = computePulseKpis(ctx, buildSource(), CONFIG, WINDOW);

    expect(kpis.cashBalance).toEqual([usd(150000n)]);
    expect(kpis.openAr).toEqual([usd(100000n)]);
    expect(kpis.openAp).toEqual([usd(20000n)]);
    expect(kpis.overdueAr).toEqual([usd(40001n)]);
    expect(kpis.overdueAp).toEqual([usd(20000n)]);
    expect(kpis.netCashPosition).toEqual([usd(230000n)]);
    expect(kpis.revenue).toEqual([usd(50000n)]);
    expect(kpis.cogs).toEqual([usd(30000n)]);
    expect(kpis.grossMarginBps).toEqual([{ currency: USD, scale: 2, bps: 4000 }]);
    expect(kpis.weightedPipeline).toEqual([usd(501n)]);
    expect(kpis.inventoryValue).toEqual([usd(1000n)]);
    expect(kpis.inventoryValueByProduct).toEqual([
      { productId: "p-a", value: usd(500n) },
      { productId: "p-b", value: usd(500n) },
    ]);
    expect(kpis.stockInterimBalance).toEqual([usd(7601n)]);
    expect(kpis.openPoCount).toBe(3);
    expect(kpis.reorderAlertCount).toBeNull();
    expect(kpis.pendingProposalCount).toBe(2);
    expect(kpis.unreconciledBankLineCount).toBeNull();
  });

  it("excludes entries after asOfDate from cash and keeps the period window for revenue", () => {
    const kpis = computePulseKpis(ctx, buildSource(), CONFIG, WINDOW);
    expect(kpis.cashBalance).toEqual([usd(150000n)]);
    expect(kpis.revenue).toEqual([usd(50000n)]);
  });

  it("treats a legacy 1.5 x 333 layer without remainingValue as 500 minor units", () => {
    const kpis = computePulseKpis(ctx, buildSource(), CONFIG, WINDOW);
    expect(kpis.inventoryValueByProduct.find((p) => p.productId === "p-b")?.value).toEqual(usd(500n));
  });

  it("excludes won opportunities and weights open ones with half-up rounding (1001 @ 50% = 501)", () => {
    const kpis = computePulseKpis(ctx, buildSource(), CONFIG, WINDOW);
    expect(kpis.weightedPipeline).toEqual([usd(501n)]);
  });

  it("counts open purchase orders across all statuses (confirmed, partially_received, received)", () => {
    expect(computePulseKpis(ctx, buildSource(), CONFIG, WINDOW).openPoCount).toBe(3);
  });

  it("returns null reorder and bank counts and skips detectors when inputs are absent", () => {
    const kpis = computePulseKpis(ctx, buildSource(), CONFIG, WINDOW);
    expect(kpis.reorderAlertCount).toBeNull();
    expect(kpis.unreconciledBankLineCount).toBeNull();

    const brief = buildDailyBrief(ctx, buildSource(), CONFIG_NO_PPV, WINDOW);
    expect(brief.skipped.map((s) => s.code)).toEqual([
      "ppv_spike",
      "stockout_risk",
      "unreconciled_bank_lines",
      "as_of_open_items",
    ]);
  });

  it("counts reorder alerts and emits stockout_risk when a reorder rule is present", () => {
    const source = buildSource({ reorderRules: [RULE_WIDGET] });
    const brief = buildDailyBrief(ctx, source, CONFIG, WINDOW);
    expect(brief.kpis.reorderAlertCount).toBe(1);
    expect(brief.findings.map((f) => [f.id, f.severity])).toContainEqual([
      "stockout_risk:rule-widget",
      "warning",
    ]);
    expect(brief.skipped.map((s) => s.code)).not.toContain("stockout_risk");
  });

  it("ignores inactive reorder rules", () => {
    const source = buildSource({ reorderRules: [{ ...RULE_WIDGET, isActive: false }] });
    expect(computePulseKpis(ctx, source, CONFIG, WINDOW).reorderAlertCount).toBe(0);
  });

  it("rejects invalid windows with PulseError", () => {
    expect(() =>
      computePulseKpis(ctx, buildSource(), CONFIG, { asOfDate: "2026-02-30", period: WINDOW.period }),
    ).toThrow(PulseError);
    expect(() =>
      computePulseKpis(ctx, buildSource(), CONFIG, {
        asOfDate: "2026-04-30",
        period: { from: "2026-04-30", to: "2026-04-01" },
      }),
    ).toThrow(PulseError);
  });

  it("precedingPeriod returns the equal-length window ending the day before period.from", () => {
    expect(precedingPeriod({ from: "2026-03-01", to: "2026-03-31" })).toEqual({
      from: "2026-01-29",
      to: "2026-02-28",
    });
  });
});

describe("Pulse daily brief: detectors, ordering and exact thresholds (spec §3.4)", () => {
  it("emits the exact fixture findings in severity-then-id order", () => {
    const brief = buildDailyBrief(ctx, buildSource(), CONFIG, WINDOW);
    expect(brief.findings.map((f) => [f.id, f.severity])).toEqual([
      ["ar_concentration:USD:2:p1", "warning"],
      ["ar_concentration:USD:2:p2", "warning"],
      ["margin_compression:USD:2", "warning"],
      ["overdue_receivables:USD:2", "warning"],
      ["ppv_spike:USD:2", "warning"],
      ["overdue_payables:USD:2", "info"],
      ["pending_proposals:all", "info"],
    ]);
    expect(brief.skipped.map((s) => s.code)).toEqual([
      "stockout_risk",
      "unreconciled_bank_lines",
      "as_of_open_items",
    ]);
    expect(brief.epistemicState).toBe("ozeno_jade");
  });

  it("flags an overdue receivable 31 days past due as a warning with its oldest age", () => {
    const finding = buildDailyBrief(ctx, buildSource(), CONFIG, WINDOW).findings.find(
      (f) => f.id === "overdue_receivables:USD:2",
    );
    expect(finding?.severity).toBe("warning");
    expect(finding?.message).toContain("oldest 31 days");
  });

  it("downgrades an overdue receivable exactly 30 days past due to info", () => {
    const invoices = BASE_INVOICES.map((i) => (i.id === "inv-a" ? { ...i, dueDate: "2026-03-31" } : i));
    const brief = buildDailyBrief(ctx, buildSource({ invoices }), CONFIG, WINDOW);
    expect(brief.findings.find((f) => f.id === "overdue_receivables:USD:2")?.severity).toBe("info");
  });

  it("does not flag a party exactly at the 4000 bps AR concentration boundary", () => {
    const invoices = [
      makeInvoice("inv-a", "p1", "customer_invoice", 40000n, "posted", {
        issueDate: "2026-03-01",
        dueDate: "2026-03-30",
      }),
      makeInvoice("inv-b", "p2", "customer_invoice", 60000n, "posted", { issueDate: "2026-04-30" }),
      INV_DRAFT,
      INV_VOID,
      BILL,
    ];
    const brief = buildDailyBrief(ctx, buildSource({ invoices }), CONFIG, WINDOW);
    expect(brief.findings.filter((f) => f.code === "ar_concentration").map((f) => f.id)).toEqual([
      "ar_concentration:USD:2:p2",
    ]);
  });

  it("flags net PPV above 200 bps of COGS and ignores it at the exact boundary", () => {
    const at601 = buildDailyBrief(ctx, buildSource(), CONFIG, WINDOW);
    expect(at601.findings.map((f) => f.id)).toContain("ppv_spike:USD:2");

    const journalEntries = [...LEDGER.slice(0, 6), post("je-7b", "2026-04-13", PPV, INTERIM, 600n)];
    const at600 = buildDailyBrief(ctx, buildSource({ journalEntries }), CONFIG, WINDOW);
    expect(at600.findings.map((f) => f.code)).not.toContain("ppv_spike");
  });

  it("emits margin_compression when margin falls by at least 500 bps versus the preceding period", () => {
    const brief = buildDailyBrief(ctx, buildSource(), CONFIG, WINDOW);
    expect(brief.findings.find((f) => f.code === "margin_compression")?.message).toContain(
      "from 6000 to 4000 bps",
    );
  });

  it("reports unreconciled bank lines when statement lines are provided", () => {
    const bankStatementLines = [bankLine("bl-1", "unmatched"), bankLine("bl-2", "unmatched"), bankLine("bl-3", "reconciled")];
    const brief = buildDailyBrief(ctx, buildSource({ bankStatementLines }), CONFIG, WINDOW);
    expect(brief.kpis.unreconciledBankLineCount).toBe(2);
    expect(brief.findings.map((f) => [f.id, f.severity])).toContainEqual([
      "unreconciled_bank_lines:all",
      "info",
    ]);
    expect(brief.skipped.map((s) => s.code)).not.toContain("unreconciled_bank_lines");
  });

  it("places a critical ledger_unbalanced finding before every warning and info", () => {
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
    const brief = buildDailyBrief(ctx, buildSource({ journalEntries: [...LEDGER, corrupt] }), CONFIG, WINDOW);
    expect(brief.findings[0]).toMatchObject({
      id: "ledger_unbalanced:USD:2",
      code: "ledger_unbalanced",
      severity: "critical",
    });
    expect(brief.findings.slice(1).map((f) => f.severity)).not.toContain("critical");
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
    expect(result.epistemicState).toBe("ozeno_jade");
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      keys: { partyId: "p2" },
      currency: USD,
      scale: 2,
      values: { open_amount: 59999n },
    });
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

    expect(find("asset", "2026-03")?.values).toEqual({ net: 60000n, line_count: 2 });
    expect(find("revenue", "2026-03")?.values).toEqual({ net: -100000n, line_count: 1 });
    expect(find("expense", "2026-03")?.values).toEqual({ net: 40000n, line_count: 1 });
    expect(find("asset", "2026-04")?.values).toEqual({ net: 27000n, line_count: 3 });
    expect(find("revenue", "2026-04")?.values).toEqual({ net: -50000n, line_count: 1 });
    expect(find("expense", "2026-04")?.values).toEqual({ net: 30601n, line_count: 2 });
    expect(find("liability", "2026-04")?.values).toEqual({ net: -7601n, line_count: 2 });
    expect(find("asset", "2026-05")?.values).toEqual({ net: 999n, line_count: 1 });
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
      result.rows.map((r) => [r.currency, r.scale, r.values["open_amount"]]),
    ).toEqual([
      [EUR, 2, 700n],
      [USD, 0, 900n],
      [USD, 2, 300n],
    ]);
    expect(computePulseKpis(ctx, source, CONFIG, WINDOW).openAr).toEqual([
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
  const EARLY: PulseWindow = { asOfDate: "2026-04-10", period: { from: "2026-04-01", to: "2026-04-10" } };

  it("counts an invoice paid after asOfDate as open at asOfDate, and drops it once paid", () => {
    const source = buildSource({ invoices: [paidLater] });
    const early = computePulseKpis(ctx, source, CONFIG, EARLY);
    expect(early.openAr).toEqual([usd(10000n)]);
    expect(early.overdueAr).toEqual([usd(10000n)]);

    const current = computePulseKpis(ctx, source, CONFIG, WINDOW);
    expect(current.openAr).toEqual([]);
    expect(current.overdueAr).toEqual([]);
  });

  it("keeps the pivot open_amount at current state", () => {
    const result = runPulseQuery(ctx, buildSource({ invoices: [paidLater] }), {
      dataset: "invoices",
      dimensions: ["partyId"],
      measures: ["open_amount"],
    });
    expect(result.rows[0]?.values["open_amount"]).toBe(0n);
  });

  it("drops zero as-of rows so no empty currency group appears", () => {
    const kpis = computePulseKpis(ctx, buildSource({ invoices: [paidLater] }), CONFIG, WINDOW);
    expect(kpis.openAr).toEqual([]);
    expect(kpis.netCashPosition).toEqual(computePulseKpis(ctx, buildSource({ invoices: [] }), CONFIG, WINDOW).netCashPosition);
  });

  it("reports legacy invoices with unexplained payments in skipped with the affected count", () => {
    const brief = buildDailyBrief(ctx, buildSource(), CONFIG, WINDOW);
    expect(brief.skipped).toContainEqual({
      code: "as_of_open_items",
      reason: "1 invoice(s) have payments without dates; counted as paid at every date",
    });
  });

  it("does not report as_of_open_items when every payment is dated", () => {
    const brief = buildDailyBrief(ctx, buildSource({ invoices: [paidLater] }), CONFIG, WINDOW);
    expect(brief.skipped.map((s) => s.code)).not.toContain("as_of_open_items");
  });
});

describe("Pulse BYOK ports (spec §3.5)", () => {
  it("narrates over a clone: a mutating narrator cannot change the original brief", async () => {
    const brief = buildDailyBrief(ctx, buildSource(), CONFIG, WINDOW);
    const snapshot = structuredClone(brief);
    const narrator: PulseBriefNarrator = {
      narrate: async (b) => {
        (b.findings as PulseFinding[]).push({
          id: "tampered",
          code: "pending_proposals",
          severity: "critical",
          message: "tampered",
        });
        (b.kpis.cashBalance as Money[]).length = 0;
        return "ok";
      },
    };

    const out = await narrateBrief(brief, narrator);

    expect(out).toEqual({ text: "ok", epistemicState: "zenith_indigo" });
    expect(brief).toEqual(snapshot);
    expect(brief.findings).toHaveLength(snapshot.findings.length);
    expect(brief.kpis.cashBalance).toEqual([usd(150000n)]);
  });

  it("returns zenith_indigo epistemic state for translated queries and accepts a valid spec", async () => {
    const out = await translatePulseQuery("top customers", {
      translate: async () => ({ dataset: "invoices", dimensions: ["partyId"], measures: ["open_amount"] }),
    });
    expect(out.epistemicState).toBe("zenith_indigo");
    expect(out.spec.dataset).toBe("invoices");
  });

  it("rejects translator output with unknown dataset, field, extra key, op gt, or between on a non-time field", async () => {
    const rejected: readonly unknown[] = [
      { dataset: "unknown_set", measures: ["count"] },
      { dataset: "invoices", dimensions: ["secretColumn"], measures: ["count"] },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "secretColumn", op: "eq", value: "x" }] },
      { dataset: "invoices", measures: ["count"], extra: 1 },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "issueDate", op: "gt", value: "2026-01-01" }] },
      { dataset: "invoices", measures: ["count"], filters: [{ field: "partyId", op: "between", from: "a", to: "z" }] },
    ];
    for (const payload of rejected) {
      await expect(translatePulseQuery("q", { translate: async () => payload })).rejects.toThrow();
    }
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

          const kpis = computePulseKpis(ctx, source, CONFIG, WINDOW);
          expect(computePulseKpis(ctx, source, CONFIG, WINDOW)).toEqual(kpis);

          const brief: DailyBrief = buildDailyBrief(ctx, source, CONFIG, WINDOW);
          expect(buildDailyBrief(ctx, source, CONFIG, WINDOW)).toEqual(brief);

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

  const BASE_WITH_OPTIONALS = buildSource({
    reorderRules: [
      {
        ...scope,
        id: "rule-1",
        productId: "p-a",
        locationId: "loc-main",
        minQty: toDecimalString("1"),
        maxQty: toDecimalString("5"),
        isActive: true,
      },
    ],
    bankStatementLines: [bankLine("bl-1", "unmatched")],
  });

  const INJECTORS: readonly ((source: PulseSource, target: Scope) => PulseSource)[] = [
    (s, t) => ({ ...s, accounts: [...s.accounts, withScope(ACCOUNTS[0]!, t)] }),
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
    (s, t) => ({ ...s, proposals: [...s.proposals, withScope(PROPOSALS[0]!, t)] }),
    (s, t) => ({ ...s, reorderRules: [...(s.reorderRules ?? []), withScope(BASE_WITH_OPTIONALS.reorderRules![0]!, t)] }),
    (s, t) => ({
      ...s,
      bankStatementLines: [...(s.bankStatementLines ?? []), withScope(bankLine("bl-x", "unmatched"), t)],
    }),
  ];

  const FOREIGN_SCOPES: readonly Scope[] = [
    { tenantId: "tenant-other", companyId: COMPANY },
    { tenantId: TENANT, companyId: "co-other" },
  ];

  it("throws TenantIsolationError from computePulseKpis, buildDailyBrief and runPulseQuery", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: INJECTORS.length - 1 }),
        fc.constantFrom(...FOREIGN_SCOPES),
        (index, target) => {
          const source = INJECTORS[index]!(BASE_WITH_OPTIONALS, target);
          expect(() => computePulseKpis(ctx, source, CONFIG, WINDOW)).toThrow(TenantIsolationError);
          expect(() => buildDailyBrief(ctx, source, CONFIG, WINDOW)).toThrow(TenantIsolationError);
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
          const kpis = computePulseKpis(ctx, buildSource({ invoices, journalEntries: entries }), CONFIG, WINDOW);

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
            if (spec.date > WINDOW.asOfDate) continue;
            const key = unitKey(spec.group);
            expectedCash[key] = (expectedCash[key] ?? 0n) + spec.amount;
          }

          expect(sumByUnit(kpis.openAr)).toEqual(expectedAr);
          expect(sumByUnit(kpis.openAp)).toEqual(expectedAp);
          expect(sumByUnit(kpis.cashBalance)).toEqual(expectedCash);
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
            proposals: [],
            inventory: { products: [], locations: [], moves: [], reservations: [], valuationLayers },
          });
          const kpis = computePulseKpis(ctx, source, CONFIG, WINDOW);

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
            nonZero(sumByUnit(kpis.openAr)),
          );
          expect(pivotSums("invoices", "open_amount", ["direction"], (r) => r.keys["direction"] === "vendor_bill")).toEqual(
            nonZero(sumByUnit(kpis.openAp)),
          );
          expect(invoiceTotal).toEqual(nonZero(sumByUnit([...kpis.openAr, ...kpis.openAp])));
          expect(pivotSums("invoices", "open_amount", ["partyId"])).toEqual(invoiceTotal);

          const weightedTotal = pivotSums("opportunities", "weighted_revenue", []);
          expect(weightedTotal).toEqual(nonZero(sumByUnit(kpis.weightedPipeline)));
          expect(pivotSums("opportunities", "weighted_revenue", ["stageId"])).toEqual(weightedTotal);

          const valueTotal = pivotSums("inventory_valuation", "value", []);
          expect(valueTotal).toEqual(nonZero(sumByUnit(kpis.inventoryValue)));
          expect(nonZero(sumByUnit(kpis.inventoryValueByProduct.map((p) => p.value)))).toEqual(valueTotal);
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
        const kpis = computePulseKpis(ctx, buildSource({ journalEntries: entries }), CONFIG, WINDOW);

        const upToAsOf = computeTrialBalance(entries.filter((e) => e.entryDate <= WINDOW.asOfDate));
        const inWindow = computeTrialBalance(
          entries.filter((e) => e.entryDate >= WINDOW.period.from && e.entryDate <= WINDOW.period.to),
        );
        expect(upToAsOf.isBalanced).toBe(true);
        expect(inWindow.isBalanced).toBe(true);

        expect(sumByUnit(kpis.cashBalance)["USD:2"] ?? 0n).toBe(balance(upToAsOf, CASH));
        expect(sumByUnit(kpis.revenue)["USD:2"] ?? 0n).toBe(-balance(inWindow, REV));
        expect(sumByUnit(kpis.cogs)["USD:2"] ?? 0n).toBe(balance(inWindow, COGS));
      }),
      { numRuns: 1000 },
    );
  });
});

describe("I-PULSE-06: random strings are rejected at pivot and translator boundaries", () => {
  it("rejects every random string as a pivot spec and as a translator payload", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), async (text) => {
        expect(() => runPulseQuery(ctx, buildSource(), text)).toThrow();
        await expect(translatePulseQuery(text, { translate: async () => text })).rejects.toThrow();
      }),
      { numRuns: 1000 },
    );
  });
});

describe("I-PULSE-07: pivot money stays partitioned by currency and scale under ordering", () => {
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
    expect(computePulseKpis(ctx, source, CONFIG, WINDOW).inventoryValue).toEqual([
      usd(123456789012469134789012n),
    ]);
  });

  it("I-PULSE-07: narrator and translator output is never ozeno_jade", async () => {
    const brief = buildDailyBrief(ctx, buildSource(), CONFIG, WINDOW);
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.integer({ min: 1, max: 1000 }), async (text, limit) => {
        const narrated = await narrateBrief(brief, { narrate: async () => text });
        const translated = await translatePulseQuery(text, {
          translate: async () => ({ dataset: "invoices", measures: ["count"], limit }),
        });
        expect([narrated.epistemicState, translated.epistemicState]).toEqual(["zenith_indigo", "zenith_indigo"]);
      }),
      { numRuns: 1000 },
    );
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
