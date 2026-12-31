/**
 * @ozeno/server — P1 Unified Hono API & MCP Runtime (AGPLv3)
 *
 * Contract source of truth: specs/server.spec.md
 * Invariants: Fail-closed X-Tenant-Id / X-Company-Id scope gate, exact string-serialized BigInt
 * monetary payloads (zero JS float conversion over the wire), tamper-evident SHA-256 audit chain,
 * SAVEPOINT proposal staging & optimistic approval, 24 compiled scoped MCP tools across P1 Zenblocks.
 */

import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  appendAuditEvent,
  compileZenblockMcpTools,
  createMoney,
  CurrencyMismatchError,
  InvalidLedgerLineError,
  InvalidMoneyError,
  OptimisticLockError,
  PartyError,
  PermissionDeniedError,
  ProposalStateError,
  registerParty,
  runInSavepointSandbox,
  TenantIsolationError,
  toDecimalString,
  UnbalancedEntryError,
  verifyAuditChain,
  type AgentProposal,
  type AuditEvent,
  type CurrencyCode,
  type JournalEntry,
  type CompiledMcpTool,
  type Party,
  type SecurityContext,
  type ZenblockDefinition,
} from "@ozeno/kernel";
import {
  ACCOUNTING_BANK_RECON_ZENBLOCK,
  ACCOUNTING_FX_ZENBLOCK,
  ACCOUNTING_INVOICE_ZENBLOCK,
  AccountError,
  computeTrialBalance,
  InvalidInvoiceError,
  InvalidInvoiceStateError,
  OverpaymentError,
  PeriodClosedError,
  postInvoice,
  registerAccount,
  type Account,
  type FiscalPeriod,
  type Invoice,
  type PostingAccounts,
} from "@ozeno/accounting";
import {
  advanceOpportunityStage,
  computeWeightedPipeline,
  confirmSalesOrder,
  convertOrderToDraftInvoice,
  createDefaultPipelineStages,
  CRM_SALES_ZENBLOCK,
  InvalidSalesOrderStateError,
  OpportunityError,
  SalesOrderError,
  type Opportunity,
  type PipelineStageDefinition,
  type SalesOrder,
  type StageTransitionEvent,
} from "@ozeno/crm";
import {
  computeStockAvailability,
  InsufficientStockError,
  INVENTORY_ZENBLOCK,
  LocationError,
  postStockMoveWithValuation,
  ProductError,
  registerLocation,
  registerProduct,
  StockMoveError,
  type InventoryState,
  type InventoryValuationAccounts,
} from "@ozeno/inventory";
import {
  confirmPurchaseOrder,
  createMatchedVendorBill,
  InvalidPurchaseOrderStateError,
  OverReceiptError,
  PURCHASE_ZENBLOCK,
  PurchaseOrderError,
  receivePurchaseOrderLine,
  ThreeWayMatchError,
  type PurchaseOrder,
} from "@ozeno/purchase";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";
import {
  CodecError,
  decodeJsonWithBigInt,
  decodeWorkspaceState,
  encodeJsonWithBigInt,
  encodeWorkspaceState,
  initServerPgSchema,
  MemoryWorkspaceStore,
  PgWorkspaceStore,
  type WorkspaceStore,
} from "./store.js";

export {
  CodecError,
  decodeJsonWithBigInt,
  decodeWorkspaceState,
  encodeJsonWithBigInt,
  encodeWorkspaceState,
  initServerPgSchema,
  MemoryWorkspaceStore,
  PgWorkspaceStore,
  type WorkspaceStore,
};

/* -------------------------------------------------------------------------- */
/* Workspace State Contract                                                   */
/* -------------------------------------------------------------------------- */

export interface StoredProposal {
  readonly id: string;
  readonly domain: "accounting" | "crm" | "inventory" | "purchase";
  readonly title: string;
  readonly currentState: Record<string, unknown>;
  readonly proposal: AgentProposal<Record<string, unknown>>;
}

export interface WorkspaceState {
  readonly tenantId: string;
  readonly companyId: string;
  readonly currency: CurrencyCode;
  readonly scale: number;
  readonly parties: readonly Party[];
  readonly accounts: readonly Account[];
  readonly postingAccounts: PostingAccounts;
  readonly valuationAccounts: InventoryValuationAccounts;
  readonly fiscalPeriods: readonly FiscalPeriod[];
  readonly invoices: readonly Invoice[];
  readonly journalEntries: readonly JournalEntry[];
  readonly pipelineStages: readonly PipelineStageDefinition[];
  readonly opportunities: readonly Opportunity[];
  readonly stageEvents: readonly StageTransitionEvent[];
  readonly salesOrders: readonly SalesOrder[];
  readonly inventory: InventoryState;
  readonly purchaseOrders: readonly PurchaseOrder[];
  readonly proposals: readonly StoredProposal[];
  readonly auditChain: readonly AuditEvent[];
}

export interface OzenoAppOptions {
  readonly initialState?: WorkspaceState;
  readonly store?: WorkspaceStore;
  readonly staticDir?: string;
  readonly allowCorsOrigin?: string;
  /** Must be explicitly enabled by policy before agents can commit directly in autopilot mode. */
  readonly allowAutopilot?: boolean;
}

export interface OzenoServerInstance {
  readonly app: Hono;
  readonly store: WorkspaceStore;
  readonly getState: () => WorkspaceState;
}

/* -------------------------------------------------------------------------- */
/* Constants & Helpers                                                        */
/* -------------------------------------------------------------------------- */

const P1_ZENBLOCKS: readonly ZenblockDefinition[] = [
  ACCOUNTING_INVOICE_ZENBLOCK,
  ACCOUNTING_BANK_RECON_ZENBLOCK,
  ACCOUNTING_FX_ZENBLOCK,
  CRM_SALES_ZENBLOCK,
  INVENTORY_ZENBLOCK,
  PURCHASE_ZENBLOCK,
];

function hashPayload(payload: unknown): string {
  const safe = toJsonSafe(payload);
  return `sha256:${createHash("sha256").update(JSON.stringify(safe)).digest("hex")}`;
}

function toJsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonSafe(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = toJsonSafe(v);
    }
  }
  return out;
}

function appendAudit(
  chain: readonly AuditEvent[],
  entity: string,
  recordId: string,
  actorId: string,
  action: string,
  payload: unknown,
): readonly AuditEvent[] {
  return appendAuditEvent(chain, {
    entity,
    recordId,
    actorId,
    action,
    payloadHash: hashPayload(payload),
    createdAt: new Date().toISOString(),
  });
}

function resolveActorId(c: Context): string {
  const raw = c.req.header("x-actor-id");
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "api-user";
}

const SCOPE_ID_REGEX = /^[\x21-\x7E]{1,128}$/;

function extractRequestContext(c: Context): SecurityContext | Response {
  const tenantId = c.req.header("x-tenant-id");
  const companyId = c.req.header("x-company-id");

  if (tenantId === undefined || companyId === undefined) {
    return c.json(
      { error: "Missing or blank X-Tenant-Id / X-Company-Id header" },
      400,
    );
  }

  const trimmedTenant = tenantId.trim();
  const trimmedCompany = companyId.trim();

  if (!SCOPE_ID_REGEX.test(trimmedTenant) || !SCOPE_ID_REGEX.test(trimmedCompany)) {
    return c.json(
      { error: "Invalid X-Tenant-Id / X-Company-Id header (must be 1-128 printable ASCII chars)" },
      400,
    );
  }

  return {
    tenantId: trimmedTenant,
    companyId: trimmedCompany,
    actorType: "human",
    actorId: resolveActorId(c),
    grantedPermissions: new Map(),
  };
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function mapDomainError(c: Context, err: unknown): Response {
  const message = err instanceof Error ? err.message : "Unexpected server error";

  if (err instanceof SyntaxError || err instanceof CodecError) {
    return c.json({ error: err instanceof CodecError ? message : "Invalid JSON request body" }, 400);
  }
  if (err instanceof z.ZodError) {
    return c.json({ error: "Validation failed", details: err.issues }, 400);
  }
  if (err instanceof TenantIsolationError || err instanceof PermissionDeniedError) {
    return c.json({ error: message }, 403);
  }
  if (
    err instanceof OptimisticLockError ||
    err instanceof ProposalStateError ||
    err instanceof InvalidInvoiceStateError ||
    err instanceof InvalidSalesOrderStateError ||
    err instanceof InvalidPurchaseOrderStateError
  ) {
    return c.json({ error: message }, 409);
  }
  if (
    err instanceof ThreeWayMatchError ||
    err instanceof OverReceiptError ||
    err instanceof OverpaymentError ||
    err instanceof InsufficientStockError ||
    err instanceof PeriodClosedError ||
    err instanceof UnbalancedEntryError
  ) {
    return c.json({ error: message }, 422);
  }
  if (
    err instanceof InvalidMoneyError ||
    err instanceof InvalidLedgerLineError ||
    err instanceof PartyError ||
    err instanceof AccountError ||
    err instanceof CurrencyMismatchError ||
    err instanceof InvalidInvoiceError ||
    err instanceof OpportunityError ||
    err instanceof SalesOrderError ||
    err instanceof PurchaseOrderError ||
    err instanceof ProductError ||
    err instanceof LocationError ||
    err instanceof StockMoveError
  ) {
    return c.json({ error: message }, 400);
  }
  return c.json({ error: "Internal server error" }, 500);
}

/* -------------------------------------------------------------------------- */
/* Deterministic P1 Seeded Workspace                                          */
/* -------------------------------------------------------------------------- */

export function createSeededWorkspaceState(
  tenantId = "tenant-demo",
  companyId = "company-hq",
): WorkspaceState {
  const currency = "USD" as CurrencyCode;
  const scale = 2;

  const acme: Party = {
    id: "party-acme",
    tenantId,
    companyId,
    kind: "organization",
    name: "Acme Manufacturing Corp",
    email: "billing@acme.example",
    isActive: true,
  };
  const alice: Party = {
    id: "party-alice",
    tenantId,
    companyId,
    kind: "person",
    name: "Alice Tan",
    email: "alice@acme.example",
    parentPartyId: acme.id,
    isActive: true,
  };
  const vendor: Party = {
    id: "party-vendor-1",
    tenantId,
    companyId,
    kind: "organization",
    name: "Apex Industrial Supply",
    email: "ar@apexsupply.example",
    isActive: true,
  };
  const parties = registerParty(
    registerParty(registerParty([], acme), alice),
    vendor,
  );

  let accounts: readonly Account[] = [];
  const coaSeed: readonly Omit<Account, "tenantId" | "companyId" | "isActive">[] = [
    { id: "1010-cash", code: "1010", name: "Operating Bank (USD)", type: "asset" },
    { id: "1100-ar", code: "1100", name: "Accounts Receivable", type: "asset" },
    { id: "1200-tax-in", code: "1200", name: "Input Tax Receivable", type: "asset" },
    { id: "1400-inventory", code: "1400", name: "Inventory Asset", type: "asset" },
    { id: "2100-ap", code: "2100", name: "Accounts Payable", type: "liability" },
    { id: "2150-stock-interim", code: "2150", name: "Stock Interim (GR/IR)", type: "liability" },
    { id: "2200-tax-out", code: "2200", name: "Output Tax Payable", type: "liability" },
    { id: "4000-rev", code: "4000", name: "Software & Hardware Revenue", type: "revenue" },
    { id: "5100-cogs", code: "5100", name: "Cost of Goods Sold", type: "expense" },
    { id: "5200-inv-loss", code: "5200", name: "Inventory Shrinkage", type: "expense" },
  ];
  for (const acc of coaSeed) {
    accounts = registerAccount(accounts, {
      ...acc,
      tenantId,
      companyId,
      isActive: true,
    });
  }

  const postingAccounts: PostingAccounts = {
    arAccountId: "1100-ar",
    apAccountId: "2100-ap",
    taxPayableAccountId: "2200-tax-out",
    taxReceivableAccountId: "1200-tax-in",
  };
  const valuationAccounts: InventoryValuationAccounts = {
    inventoryAssetAccountId: "1400-inventory",
    stockInterimAccountId: "2150-stock-interim",
    cogsAccountId: "5100-cogs",
    inventoryLossAccountId: "5200-inv-loss",
  };
  const fiscalPeriods: readonly FiscalPeriod[] = [
    { id: "fy2026", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
  ];

  // Opening posted customer invoice
  const seedInvoiceDraft: Invoice = {
    id: "inv-seed-1",
    tenantId,
    companyId,
    direction: "customer_invoice",
    partyId: acme.id,
    currency,
    scale,
    issueDate: "2026-04-01",
    lines: [
      {
        description: "Ozeno Platform Annual Subscription",
        quantity: "1",
        unitPrice: createMoney(2_400_000n, currency, scale), // $24,000.00
        taxRateBps: 1000, // 10%
        revenueOrExpenseAccountId: "4000-rev",
      },
    ],
    status: "draft",
    amountPaid: createMoney(0n, currency, scale),
  };
  const postedSeedInvoice = postInvoice(
    seedInvoiceDraft,
    "2026-04-01",
    postingAccounts,
    fiscalPeriods,
    "je-inv-seed-1",
  );

  // Inventory catalog, locations & opening FIFO stock (cleared by matched vendor bill)
  const products = registerProduct(
    registerProduct([], {
      id: "prod-sensor",
      tenantId,
      companyId,
      sku: "SNS-200",
      name: "Industrial IoT Sensor",
      uom: "unit",
      tracking: "none",
      costingMethod: "fifo",
      barcode: "899000100001",
      isActive: true,
    }),
    {
      id: "prod-bolt",
      tenantId,
      companyId,
      sku: "BLT-100",
      name: "Titanium Bolt",
      uom: "unit",
      tracking: "none",
      costingMethod: "fifo",
      barcode: "899000100002",
      isActive: true,
    },
  );
  let locations = registerLocation([], {
    id: "loc-vendor",
    tenantId,
    companyId,
    code: "VEND",
    name: "Vendor Virtual Location",
    type: "vendor",
    isActive: true,
  });
  locations = registerLocation(locations, {
    id: "loc-wh-main",
    tenantId,
    companyId,
    code: "WH-JKT",
    name: "Jakarta Main Warehouse",
    type: "internal",
    warehouseId: "wh-jkt",
    isActive: true,
  });
  locations = registerLocation(locations, {
    id: "loc-wh-bin1",
    tenantId,
    companyId,
    code: "WH-JKT/BIN-1",
    name: "Zone A / Bin 1",
    type: "internal",
    warehouseId: "wh-jkt",
    parentLocationId: "loc-wh-main",
    isActive: true,
  });
  locations = registerLocation(locations, {
    id: "loc-cust",
    tenantId,
    companyId,
    code: "CUST",
    name: "Customer Virtual Location",
    type: "customer",
    isActive: true,
  });
  locations = registerLocation(locations, {
    id: "loc-loss",
    tenantId,
    companyId,
    code: "LOSS",
    name: "Inventory Shrinkage Loss",
    type: "inventory_loss",
    isActive: true,
  });

  const emptyInventory: InventoryState = {
    products,
    locations,
    moves: [],
    reservations: [],
    valuationLayers: [],
  };
  const seedReceipt = postStockMoveWithValuation(
    emptyInventory,
    {
      id: "mv-seed-1",
      tenantId,
      companyId,
      productId: "prod-sensor",
      sourceLocationId: "loc-vendor",
      destLocationId: "loc-wh-main",
      quantity: toDecimalString("25"),
      moveDate: "2026-04-02",
      reference: "po-seed-0",
    },
    {
      unitCost: createMoney(10_000n, currency, scale), // $100.00
      accounts: valuationAccounts,
      periods: fiscalPeriods,
      entryId: "je-inv-rec-seed-1",
      layerId: "layer-seed-1",
    },
  );
  // Clear opening receipt Stock Interim with a matched seed vendor bill
  const seedBill = postInvoice(
    {
      id: "bill-seed-1",
      tenantId,
      companyId,
      direction: "vendor_bill",
      partyId: vendor.id,
      currency,
      scale,
      issueDate: "2026-04-02",
      lines: [
        {
          description: "Industrial IoT Sensor (Opening Stock)",
          quantity: "25",
          unitPrice: createMoney(10_000n, currency, scale),
          taxRateBps: 0,
          revenueOrExpenseAccountId: valuationAccounts.stockInterimAccountId,
        },
      ],
      status: "draft",
      amountPaid: createMoney(0n, currency, scale),
    },
    "2026-04-02",
    postingAccounts,
    fiscalPeriods,
    "je-bill-seed-1",
  );

  // CRM pipeline & confirmed SalesOrder ready for one-click Order-to-Invoice
  const pipelineStages = createDefaultPipelineStages(tenantId, companyId);
  const opp1: Opportunity = {
    id: "opp-demo-1",
    tenantId,
    companyId,
    partyId: acme.id,
    ownerId: "founder-1",
    title: "Acme Factory Rollout Q2",
    stageId: "proposal",
    expectedRevenue: createMoney(4_500_000n, currency, scale), // $45,000.00
    probabilityBps: 5000,
    probabilitySource: "stage_default",
    expectedCloseDate: "2026-06-30",
  };
  const so1 = confirmSalesOrder(
    {
      id: "so-demo-1",
      tenantId,
      companyId,
      partyId: acme.id,
      opportunityId: opp1.id,
      currency,
      scale,
      orderDate: "2026-04-05",
      validUntil: "2026-05-05",
      lines: [
        {
          description: "IoT Telemetry Gateway Pack",
          quantity: "2",
          unitPrice: createMoney(900_000n, currency, scale), // $9,000.00
          discountBps: 1000, // 10%
          taxRateBps: 1100, // 11%
          revenueAccountId: "4000-rev",
        },
      ],
      status: "draft",
    },
    "2026-04-06",
  );

  // Purchase Order ready for Goods Receipt & 3-Way Match
  const po1 = confirmPurchaseOrder(
    {
      id: "po-demo-1",
      tenantId,
      companyId,
      vendorPartyId: vendor.id,
      currency,
      scale,
      orderDate: "2026-04-06",
      expectedDate: "2026-04-15",
      lines: [
        {
          lineId: "po-line-1",
          productId: "prod-bolt",
          description: "Titanium Bolt (Case)",
          orderedQty: toDecimalString("10"),
          receivedQty: toDecimalString("0"),
          billedQty: toDecimalString("0"),
          unitPrice: createMoney(12_000n, currency, scale), // $120.00
          taxRateBps: 0,
          expenseOrInterimAccountId: valuationAccounts.stockInterimAccountId,
        },
      ],
      status: "rfq",
    },
    "2026-04-06",
  );

  // Seed 1 pending Zenith Indigo AI Co-Pilot proposal via SAVEPOINT sandbox
  const seedProposalBefore: Record<string, unknown> = {
    invoiceId: "inv-seed-1",
    reconcileStatus: "unmatched",
    suggestedAction: "Auto-match wire deposit",
  };
  const seedSandbox = runInSavepointSandbox(
    seedProposalBefore,
    "copilot",
    "agent-treasury",
    (draft) => ({
      ...draft,
      reconcileStatus: "matched",
      bankRef: "WIRE-20260403-8841",
    }),
  );
  const proposals: readonly StoredProposal[] = [
    {
      id: seedSandbox.proposal.id,
      domain: "accounting",
      title: "Match $26,400.00 wire deposit to inv-seed-1 (Acme Corp)",
      currentState: seedProposalBefore,
      proposal: seedSandbox.proposal,
    },
  ];

  // Tamper-evident audit chain
  let auditChain: readonly AuditEvent[] = [];
  auditChain = appendAudit(auditChain, "invoice", postedSeedInvoice.invoice.id, "system", "post", {
    entryId: postedSeedInvoice.entry.id,
  });
  auditChain = appendAudit(auditChain, "stock_move", seedReceipt.move.id, "system", "receive", {
    qty: seedReceipt.move.quantity,
  });
  auditChain = appendAudit(auditChain, "agent_proposal", seedSandbox.proposal.id, "agent-treasury", "propose", {
    epistemicState: seedSandbox.proposal.epistemicState,
  });

  return {
    tenantId,
    companyId,
    currency,
    scale,
    parties,
    accounts,
    postingAccounts,
    valuationAccounts,
    fiscalPeriods,
    invoices: [postedSeedInvoice.invoice, seedBill.invoice],
    journalEntries: [postedSeedInvoice.entry, seedReceipt.entry!, seedBill.entry],
    pipelineStages,
    opportunities: [opp1],
    stageEvents: [],
    salesOrders: [so1],
    inventory: seedReceipt.state,
    purchaseOrders: [po1],
    proposals,
    auditChain,
  };
}

/* -------------------------------------------------------------------------- */
/* Request Schemas                                                            */
/* -------------------------------------------------------------------------- */

const AdvanceOppSchema = z.object({
  targetStageId: z.string().trim().min(1),
  probabilityBps: z.number().int().min(0).max(10_000).optional(),
  probabilitySource: z.enum(["stage_default", "manual", "ai_predicted"]).optional(),
  lostReason: z.string().trim().min(1).optional(),
});

const InvoiceOrderSchema = z.object({
  invoiceId: z.string().trim().min(1),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const ReceivePoSchema = z.object({
  lineId: z.string().trim().min(1),
  quantity: z.string().regex(/^(?!0+(?:\.0+)?$)\d{1,14}(?:\.\d{1,6})?$/),
  receiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  lotNumber: z.string().trim().min(1).optional(),
});

const BillPoSchema = z.object({
  billId: z.string().trim().min(1),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  maxPriceVarianceBps: z.number().int().min(0).max(10_000),
  allowOverReceiptBilling: z.boolean().optional(),
  lines: z
    .array(
      z.object({
        lineId: z.string().trim().min(1),
        billedQty: z.string().regex(/^(?!0+(?:\.0+)?$)\d{1,14}(?:\.\d{1,6})?$/),
        billedUnitPriceMinor: z.string().regex(/^\d+$/),
      }),
    )
    .min(1),
});

const StageProposalSchema = z.object({
  domain: z.enum(["accounting", "crm", "inventory", "purchase"]),
  title: z.string().trim().min(1),
  mode: z.enum(["shadow", "copilot", "autopilot"]),
  actorId: z.string().trim().min(1),
  before: z.record(z.unknown()),
  after: z.record(z.unknown()),
});

const ApproveProposalSchema = z.object({
  approverId: z.string().trim().min(1),
});

/* -------------------------------------------------------------------------- */
/* Hono App Factory                                                           */
/* -------------------------------------------------------------------------- */

export function createOzenoApp(options?: OzenoAppOptions): OzenoServerInstance {
  const store: WorkspaceStore =
    options?.store ??
    new MemoryWorkspaceStore(options?.initialState ?? createSeededWorkspaceState());
  const app = new Hono();

  const mcpTools: readonly CompiledMcpTool[] = P1_ZENBLOCKS.flatMap((zb) =>
    compileZenblockMcpTools(zb),
  );

  if (options?.allowCorsOrigin) {
    app.use(
      "/api/*",
      cors({
        origin: options.allowCorsOrigin,
        allowMethods: ["GET", "POST", "OPTIONS"],
        allowHeaders: ["Content-Type", "X-Tenant-Id", "X-Company-Id", "X-Actor-Id"],
      }),
    );
  }

  /* ---- Health & MCP Discovery ---- */
  app.get("/api/v1/health", (c) =>
    c.json({
      status: "ok",
      version: "0.0.1-prealpha",
      persistence: store.kind,
      zenblocks: P1_ZENBLOCKS.map((zb) => zb.name),
      mcpToolCount: mcpTools.length,
    }),
  );

  app.get("/api/v1/mcp/tools", (c) =>
    c.json({
      count: mcpTools.length,
      tools: mcpTools.map((t) => ({
        name: t.name,
        resource: t.resource,
        requiredAction: t.requiredAction,
      })),
    }),
  );

  /* ---- Unified Workspace Snapshot ---- */
  app.get("/api/v1/dashboard", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }

    try {
      const state = await store.read(ctxOrErr);
      if (!state) {
        return c.json(
          { error: `Workspace not accessible for tenant "${ctxOrErr.tenantId}" / company "${ctxOrErr.companyId}"` },
          403,
        );
      }

      const trialBalance = computeTrialBalance(state.journalEntries);
      const weightedPipeline =
        state.opportunities.length > 0
          ? computeWeightedPipeline(state.opportunities, state.pipelineStages)
          : null;

      const activeInternalLocations = state.inventory.locations.filter(
        (loc) => loc.type === "internal" && loc.isActive,
      );
      const inventoryAvailability = state.inventory.products.flatMap((product) =>
        activeInternalLocations.map((loc) => {
          const avail = computeStockAvailability(
            state.inventory.moves,
            state.inventory.reservations,
            state.tenantId,
            state.companyId,
            product.id,
            loc.id,
          );
          return {
            productId: product.id,
            sku: product.sku,
            name: product.name,
            costingMethod: product.costingMethod,
            locationId: loc.id,
            locationCode: loc.code,
            locationName: loc.name,
            ...avail,
          };
        }),
      );

      return c.json(
        toJsonSafe({
          tenantId: state.tenantId,
          companyId: state.companyId,
          currency: state.currency,
          scale: state.scale,
          parties: state.parties,
          accounts: state.accounts,
          invoices: state.invoices,
          journalEntries: state.journalEntries,
          trialBalance,
          pipelineStages: state.pipelineStages,
          opportunities: state.opportunities,
          weightedPipeline,
          stageEvents: state.stageEvents,
          salesOrders: state.salesOrders,
          inventory: state.inventory,
          inventoryAvailability,
          purchaseOrders: state.purchaseOrders,
          proposals: state.proposals,
          auditChain: state.auditChain,
          auditChainValid: verifyAuditChain(state.auditChain),
          mcpToolCount: mcpTools.length,
        }),
      );
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  /* ---- CRM: Advance Opportunity Stage ---- */
  app.post("/api/v1/crm/opportunities/:id/advance", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }

    try {
      const oppId = c.req.param("id");
      const rawBody: unknown = await c.req.json();
      const body = AdvanceOppSchema.parse(rawBody);

      const outcome = await store.transact(ctxOrErr, (state) => {
        const idx = state.opportunities.findIndex((o) => o.id === oppId);
        if (idx === -1) {
          return { nextState: state, result: null };
        }
        const result = advanceOpportunityStage(
          state.opportunities[idx]!,
          body.targetStageId,
          state.pipelineStages,
          {
            ...(body.probabilityBps !== undefined ? { probabilityBps: body.probabilityBps } : {}),
            ...(body.probabilitySource !== undefined
              ? { probabilitySource: body.probabilitySource }
              : {}),
            ...(body.lostReason !== undefined ? { lostReason: body.lostReason } : {}),
          },
        );
        const nextOpps = state.opportunities.map((o, i) =>
          i === idx ? result.opportunity : o,
        );
        const nextAudit = appendAudit(
          state.auditChain,
          "opportunity",
          oppId,
          ctxOrErr.actorId,
          "advance_stage",
          result.event,
        );
        const nextState: WorkspaceState = {
          ...state,
          opportunities: nextOpps,
          stageEvents: [...state.stageEvents, result.event],
          auditChain: nextAudit,
        };
        return {
          nextState,
          result: {
            opportunity: result.opportunity,
            event: result.event,
            auditChainValid: verifyAuditChain(nextState.auditChain),
          },
        };
      });

      if (outcome === null) {
        return c.json({ error: `Opportunity "${oppId}" not found` }, 404);
      }
      return c.json(toJsonSafe(outcome));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  /* ---- CRM: Convert Confirmed Sales Order to Posted Accounting Invoice ---- */
  app.post("/api/v1/crm/orders/:id/invoice", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }

    try {
      const orderId = c.req.param("id");
      const rawBody: unknown = await c.req.json();
      const body = InvoiceOrderSchema.parse(rawBody);
      const entryId = `je-${body.invoiceId}`;

      const outcome = await store.transact(ctxOrErr, (state) => {
        const idx = state.salesOrders.findIndex((o) => o.id === orderId);
        if (idx === -1) {
          return { nextState: state, result: null };
        }
        if (
          state.invoices.some((inv) => inv.id === body.invoiceId) ||
          state.journalEntries.some((je) => je.id === entryId)
        ) {
          throw new ProposalStateError(`Invoice id "${body.invoiceId}" already exists`);
        }

        const converted = convertOrderToDraftInvoice(
          state.salesOrders[idx]!,
          body.invoiceId,
          body.issueDate,
        );
        const posted = postInvoice(
          converted.draftInvoice,
          body.issueDate,
          state.postingAccounts,
          state.fiscalPeriods,
          entryId,
        );

        const nextOrders = state.salesOrders.map((o, i) =>
          i === idx ? converted.order : o,
        );
        const nextEntries = [...state.journalEntries, posted.entry];
        const nextAudit = appendAudit(
          state.auditChain,
          "sales_order",
          orderId,
          ctxOrErr.actorId,
          "convert_and_post_invoice",
          { invoiceId: posted.invoice.id, entryId: posted.entry.id },
        );
        const nextState: WorkspaceState = {
          ...state,
          salesOrders: nextOrders,
          invoices: [...state.invoices, posted.invoice],
          journalEntries: nextEntries,
          auditChain: nextAudit,
        };
        return {
          nextState,
          newJournalEntries: [posted.entry],
          result: {
            order: converted.order,
            invoice: posted.invoice,
            entry: posted.entry,
            trialBalance: computeTrialBalance(nextState.journalEntries),
            auditChainValid: verifyAuditChain(nextState.auditChain),
          },
        };
      });

      if (outcome === null) {
        return c.json({ error: `SalesOrder "${orderId}" not found` }, 404);
      }
      return c.json(toJsonSafe(outcome));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  /* ---- Purchase: Receive PO Line into FIFO Inventory ---- */
  app.post("/api/v1/purchase/orders/:id/receive", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }

    try {
      const poId = c.req.param("id");
      const rawBody: unknown = await c.req.json();
      const body = ReceivePoSchema.parse(rawBody);
      const suffix = randomUUID().slice(0, 8);

      const outcome = await store.transact(ctxOrErr, (state) => {
        const idx = state.purchaseOrders.findIndex((p) => p.id === poId);
        if (idx === -1) {
          return { nextState: state, result: null };
        }
        const res = receivePurchaseOrderLine(
          state.purchaseOrders[idx]!,
          state.inventory,
          {
            lineId: body.lineId,
            quantity: toDecimalString(body.quantity),
            receiveDate: body.receiveDate,
            moveId: `mv-${poId}-${suffix}`,
            vendorLocationId: "loc-vendor",
            destLocationId: "loc-wh-main",
            accounts: state.valuationAccounts,
            periods: state.fiscalPeriods,
            entryId: `je-rec-${poId}-${suffix}`,
            layerId: `layer-${poId}-${suffix}`,
            ...(body.lotNumber !== undefined ? { lotNumber: body.lotNumber } : {}),
          },
        );
        const nextPos = state.purchaseOrders.map((p, i) => (i === idx ? res.order : p));
        const nextEntries = [...state.journalEntries, res.entry];
        const nextAudit = appendAudit(
          state.auditChain,
          "purchase_order",
          poId,
          ctxOrErr.actorId,
          "receive_goods",
          { moveId: res.move.id, entryId: res.entry.id, qty: res.move.quantity },
        );
        const nextState: WorkspaceState = {
          ...state,
          purchaseOrders: nextPos,
          inventory: res.inventoryState,
          journalEntries: nextEntries,
          auditChain: nextAudit,
        };
        return {
          nextState,
          newJournalEntries: [res.entry],
          result: {
            order: res.order,
            move: res.move,
            entry: res.entry,
            trialBalance: computeTrialBalance(nextState.journalEntries),
            auditChainValid: verifyAuditChain(nextState.auditChain),
          },
        };
      });

      if (outcome === null) {
        return c.json({ error: `PurchaseOrder "${poId}" not found` }, 404);
      }
      return c.json(toJsonSafe(outcome));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  /* ---- Purchase: 3-Way Match & Post Vendor Bill (Clears Stock Interim) ---- */
  app.post("/api/v1/purchase/orders/:id/bill", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }

    try {
      const poId = c.req.param("id");
      const rawBody: unknown = await c.req.json();
      const body = BillPoSchema.parse(rawBody);
      const entryId = `je-${body.billId}`;

      const outcome = await store.transact(ctxOrErr, (state) => {
        const idx = state.purchaseOrders.findIndex((p) => p.id === poId);
        if (idx === -1) {
          return { nextState: state, result: null };
        }
        if (
          state.invoices.some((inv) => inv.id === body.billId) ||
          state.journalEntries.some((je) => je.id === entryId)
        ) {
          throw new ProposalStateError(`Bill id "${body.billId}" already exists`);
        }

        const matchLines = body.lines.map((l) => ({
          lineId: l.lineId,
          billedQty: toDecimalString(l.billedQty),
          billedUnitPrice: createMoney(
            BigInt(l.billedUnitPriceMinor),
            state.currency,
            state.scale,
          ),
        }));

        const matched = createMatchedVendorBill(
          state.purchaseOrders[idx]!,
          body.billId,
          body.issueDate,
          matchLines,
          {
            maxPriceVarianceBps: body.maxPriceVarianceBps,
            ...(body.allowOverReceiptBilling !== undefined
              ? { allowOverReceiptBilling: body.allowOverReceiptBilling }
              : {}),
          },
        );

        const posted = postInvoice(
          matched.draftBill,
          body.issueDate,
          state.postingAccounts,
          state.fiscalPeriods,
          entryId,
        );

        const nextPos = state.purchaseOrders.map((p, i) =>
          i === idx ? matched.order : p,
        );
        const nextEntries = [...state.journalEntries, posted.entry];
        const nextAudit = appendAudit(
          state.auditChain,
          "purchase_order",
          poId,
          ctxOrErr.actorId,
          "three_way_match_bill",
          { billId: posted.invoice.id, entryId: posted.entry.id, status: matched.match.status },
        );
        const nextState: WorkspaceState = {
          ...state,
          purchaseOrders: nextPos,
          invoices: [...state.invoices, posted.invoice],
          journalEntries: nextEntries,
          auditChain: nextAudit,
        };
        return {
          nextState,
          newJournalEntries: [posted.entry],
          result: {
            order: matched.order,
            bill: posted.invoice,
            entry: posted.entry,
            match: matched.match,
            trialBalance: computeTrialBalance(nextState.journalEntries),
            auditChainValid: verifyAuditChain(nextState.auditChain),
          },
        };
      });

      if (outcome === null) {
        return c.json({ error: `PurchaseOrder "${poId}" not found` }, 404);
      }
      return c.json(toJsonSafe(outcome));
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  /* ---- AI Agents: SAVEPOINT Staging & Optimistic Approval ---- */
  app.post("/api/v1/agents/proposals", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }

    try {
      const rawBody: unknown = await c.req.json();
      const body = StageProposalSchema.parse(rawBody);
      if (body.mode === "autopilot" && options?.allowAutopilot !== true) {
        throw new PermissionDeniedError(
          'Autopilot mode is disabled by policy; use "shadow" or "copilot"',
        );
      }

      const outcome = await store.stageProposal(ctxOrErr, {
        domain: body.domain,
        title: body.title,
        mode: body.mode,
        actorId: body.actorId,
        before: body.before,
        after: body.after,
      });

      return c.json(
        toJsonSafe({
          id: outcome.stored.id,
          domain: outcome.stored.domain,
          title: outcome.stored.title,
          rolledBack: outcome.rolledBack,
          proposal: outcome.stored.proposal,
          auditChainValid: outcome.auditChainValid,
        }),
        201,
      );
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  app.post("/api/v1/agents/proposals/:id/approve", async (c) => {
    const ctxOrErr = extractRequestContext(c);
    if (ctxOrErr instanceof Response) {
      return ctxOrErr;
    }

    try {
      const propId = c.req.param("id");
      const rawBody: unknown = await c.req.json();
      const body = ApproveProposalSchema.parse(rawBody);

      const outcome = await store.approveProposal(ctxOrErr, propId, body.approverId);
      if (outcome === null) {
        return c.json({ error: `Proposal "${propId}" not found` }, 404);
      }

      return c.json(
        toJsonSafe({
          id: propId,
          proposal: outcome.proposal,
          state: outcome.state,
          auditChainValid: outcome.auditChainValid,
        }),
      );
    } catch (err) {
      return mapDomainError(c, err);
    }
  });

  /* ---- Catch-All for Unknown /api and /api/* Routes ---- */
  app.all("/api", (c) => c.json({ error: "API route not found" }, 404));
  app.all("/api/*", (c) => c.json({ error: "API route not found" }, 404));

  /* ---- Optional Safe Static SPA Serving (2-Container Mode) ---- */
  if (options?.staticDir) {
    const rootDir = path.resolve(options.staticDir);
    const indexPath = path.join(rootDir, "index.html");

    app.get("/*", async (c) => {
      const rawPath = c.req.path;
      const lowerRaw = rawPath.toLowerCase();
      if (lowerRaw.includes("%00") || lowerRaw.includes("%5c")) {
        return c.text("Bad Request", 400);
      }
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        return c.text("Bad Request", 400);
      }
      if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
        return c.text("Bad Request", 400);
      }
      const segments = decodedPath.split("/");
      if (segments.some((seg) => seg === "..")) {
        return c.text("Forbidden", 403);
      }

      const relPath = decodedPath.replace(/^\/+/, "");
      const candidate = path.resolve(rootDir, relPath.length === 0 ? "index.html" : relPath);
      if (candidate !== rootDir && !candidate.startsWith(rootDir + path.sep)) {
        return c.text("Forbidden", 403);
      }

      let realRoot: string;
      try {
        realRoot = await realpath(rootDir);
      } catch {
        return c.text("Not Found", 404);
      }
      const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

      const tryServeFile = async (filePath: string): Promise<Response | null> => {
        let realFile: string;
        try {
          realFile = await realpath(filePath);
        } catch {
          return null;
        }
        if (realFile !== realRoot && !realFile.startsWith(rootPrefix)) {
          return new Response("Forbidden", {
            status: 403,
            headers: { "x-content-type-options": "nosniff" },
          });
        }
        try {
          const info = await stat(realFile);
          if (!info.isFile()) {
            return null;
          }
          const bytes = await readFile(realFile);
          const ext = path.extname(realFile).toLowerCase();
          const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
          const isAsset = realFile.startsWith(path.join(realRoot, "assets") + path.sep);
          const cacheControl = isAsset
            ? "public, max-age=31536000, immutable"
            : ext === ".html"
              ? "no-cache"
              : "public, max-age=3600";
          return new Response(new Uint8Array(bytes), {
            status: 200,
            headers: {
              "content-type": contentType,
              "cache-control": cacheControl,
              "x-content-type-options": "nosniff",
            },
          });
        } catch {
          return null;
        }
      };

      const direct = await tryServeFile(candidate);
      if (direct) {
        return direct;
      }

      // Only fall back to index.html for extensionless SPA routes
      if (path.extname(decodedPath).length > 0) {
        return c.text("Not Found", 404);
      }
      const fallback = await tryServeFile(indexPath);
      return fallback ?? c.text("Not Found", 404);
    });
  }

  return {
    app,
    store,
    getState: () => {
      if (store instanceof MemoryWorkspaceStore) {
        return store.getState();
      }
      throw new Error("getState() is only available for MemoryWorkspaceStore");
    },
  };
}
