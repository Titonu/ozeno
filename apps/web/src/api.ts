import type { EpistemicState } from "@ozeno/zenui";

export interface MoneyDto {
  readonly minorUnits: string;
  readonly currency: string;
  readonly scale: number;
}

export interface PartyDto {
  readonly id: string;
  readonly kind: "person" | "organization";
  readonly name: string;
  readonly email?: string;
  readonly parentPartyId?: string;
}

export interface AccountDto {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly type: string;
}

export interface InvoiceDto {
  readonly id: string;
  readonly direction: "customer_invoice" | "vendor_bill";
  readonly partyId: string;
  readonly currency: string;
  readonly scale: number;
  readonly issueDate: string;
  readonly status: string;
  readonly amountPaid: MoneyDto;
}

export interface LedgerLineDto {
  readonly accountId: string;
  readonly debit: MoneyDto;
  readonly credit: MoneyDto;
  readonly memo?: string;
}

export interface JournalEntryDto {
  readonly id: string;
  readonly currency: string;
  readonly postedAt: string;
  readonly status: string;
  readonly lines: readonly LedgerLineDto[];
}

export interface TrialBalanceAccountDto {
  readonly accountId: string;
  readonly debitTotal: string;
  readonly creditTotal: string;
  readonly netDebitMinusCredit: string;
}

export interface TrialBalanceDto {
  readonly accounts: readonly TrialBalanceAccountDto[];
  readonly totalDebits: string;
  readonly totalCredits: string;
  readonly isBalanced: boolean;
}

export interface PipelineStageDto {
  readonly id: string;
  readonly name: string;
  readonly sequence: number;
  readonly category: "open" | "won" | "lost";
  readonly defaultProbabilityBps: number;
}

export interface OpportunityDto {
  readonly id: string;
  readonly partyId: string;
  readonly title: string;
  readonly stageId: string;
  readonly expectedRevenue: MoneyDto;
  readonly probabilityBps: number;
  readonly probabilitySource: string;
}

export interface WeightedPipelineDto {
  readonly currency: string;
  readonly scale: number;
  readonly totalExpected: MoneyDto;
  readonly totalWeighted: MoneyDto;
  readonly openCount: number;
  readonly wonTotal: MoneyDto;
}

export interface StageEventDto {
  readonly eventType: string;
  readonly opportunityId: string;
  readonly fromStageId: string;
  readonly toStageId: string;
  readonly occurredAt: string;
}

export interface SalesOrderDto {
  readonly id: string;
  readonly partyId: string;
  readonly currency: string;
  readonly scale: number;
  readonly orderDate: string;
  readonly status: string;
  readonly invoiceId?: string;
}

export interface InventoryAvailabilityDto {
  readonly productId: string;
  readonly sku: string;
  readonly name: string;
  readonly costingMethod: string;
  readonly locationId: string;
  readonly locationCode: string;
  readonly locationName: string;
  readonly onHand: string;
  readonly reserved: string;
  readonly available: string;
}

export interface ValuationLayerDto {
  readonly id: string;
  readonly productId: string;
  readonly moveId: string;
  readonly remainingQty: string;
  readonly unitCost: MoneyDto;
  readonly remainingValue?: MoneyDto;
  readonly receivedDate: string;
}

export interface PurchaseOrderLineDto {
  readonly lineId: string;
  readonly productId: string;
  readonly description: string;
  readonly orderedQty: string;
  readonly receivedQty: string;
  readonly billedQty: string;
  readonly unitPrice: MoneyDto;
  readonly taxRateBps: number;
}

export interface PurchaseOrderDto {
  readonly id: string;
  readonly vendorPartyId: string;
  readonly currency: string;
  readonly scale: number;
  readonly orderDate: string;
  readonly status: string;
  readonly lines: readonly PurchaseOrderLineDto[];
}

export interface StoredProposalDto {
  readonly id: string;
  readonly domain: string;
  readonly title: string;
  readonly currentState: Record<string, unknown>;
  readonly proposal: {
    readonly id: string;
    readonly mode: string;
    readonly status: "pending" | "committed" | "rejected";
    readonly epistemicState: EpistemicState;
    readonly before: Record<string, unknown>;
    readonly after: Record<string, unknown>;
    readonly expectedVersionHash: string;
    readonly actorId: string;
  };
}

export interface AuditEventDto {
  readonly seq: number;
  readonly entity: string;
  readonly recordId: string;
  readonly actorId: string;
  readonly action: string;
  readonly prevHash: string;
  readonly hash: string;
  readonly createdAt: string;
}

export interface DashboardData {
  readonly tenantId: string;
  readonly companyId: string;
  readonly currency: string;
  readonly scale: number;
  readonly parties: readonly PartyDto[];
  readonly accounts: readonly AccountDto[];
  readonly invoices: readonly InvoiceDto[];
  readonly journalEntries: readonly JournalEntryDto[];
  readonly trialBalance: TrialBalanceDto;
  readonly pipelineStages: readonly PipelineStageDto[];
  readonly opportunities: readonly OpportunityDto[];
  readonly weightedPipeline: WeightedPipelineDto | null;
  readonly stageEvents: readonly StageEventDto[];
  readonly salesOrders: readonly SalesOrderDto[];
  readonly inventory: {
    readonly valuationLayers: readonly ValuationLayerDto[];
  };
  readonly inventoryAvailability: readonly InventoryAvailabilityDto[];
  readonly purchaseOrders: readonly PurchaseOrderDto[];
  readonly proposals: readonly StoredProposalDto[];
  readonly auditChain: readonly AuditEventDto[];
  readonly auditChainValid: boolean;
  readonly mcpToolCount: number;
}

export interface McpToolDto {
  readonly name: string;
  readonly resource: string;
  readonly requiredAction: string;
}

export interface McpToolsResponse {
  readonly count: number;
  readonly tools: readonly McpToolDto[];
}

const API_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  "x-tenant-id": "tenant-demo",
  "x-company-id": "company-hq",
  "x-actor-id": "founder-1",
};

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...API_HEADERS,
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        throw err;
      }
      parsed = undefined;
    }
  }
  if (!res.ok) {
    const errorMessage =
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `Request failed (HTTP ${res.status})`;
    throw new Error(errorMessage);
  }
  if (parsed === undefined) {
    throw new Error(`Invalid or empty JSON response (HTTP ${res.status})`);
  }
  return parsed as T;
}

export function fetchDashboard(): Promise<DashboardData> {
  return apiRequest<DashboardData>("/api/v1/dashboard");
}

export function fetchMcpTools(): Promise<McpToolsResponse> {
  return apiRequest<McpToolsResponse>("/api/v1/mcp/tools");
}

export function approveAgentProposal(id: string): Promise<unknown> {
  return apiRequest(`/api/v1/agents/proposals/${encodeURIComponent(id)}/approve`, {
    method: "POST",
    body: JSON.stringify({ approverId: "founder-1" }),
  });
}

export function stageDemoProposal(): Promise<unknown> {
  return apiRequest("/api/v1/agents/proposals", {
    method: "POST",
    body: JSON.stringify({
      domain: "inventory",
      title: "Cycle-count variance: Jakarta Main Warehouse (prod-sensor)",
      mode: "copilot",
      actorId: "agent-warehouse",
      before: { productId: "prod-sensor", location: "WH-JKT", onHand: "25" },
      after: { productId: "prod-sensor", location: "WH-JKT", onHand: "24", reason: "Damaged housing" },
    }),
  });
}

export function advanceOpportunity(id: string, targetStageId: string): Promise<unknown> {
  return apiRequest(`/api/v1/crm/opportunities/${encodeURIComponent(id)}/advance`, {
    method: "POST",
    body: JSON.stringify({
      targetStageId,
      probabilityBps: targetStageId === "negotiation" ? 8000 : undefined,
      probabilitySource: targetStageId === "negotiation" ? "ai_predicted" : undefined,
    }),
  });
}

export function convertSalesOrderToInvoice(id: string, invoiceId: string): Promise<unknown> {
  return apiRequest(`/api/v1/crm/orders/${encodeURIComponent(id)}/invoice`, {
    method: "POST",
    body: JSON.stringify({ invoiceId, issueDate: "2026-04-12" }),
  });
}

export function receivePoLine(poId: string, lineId: string, quantity: string): Promise<unknown> {
  return apiRequest(`/api/v1/purchase/orders/${encodeURIComponent(poId)}/receive`, {
    method: "POST",
    body: JSON.stringify({ lineId, quantity, receiveDate: "2026-04-10" }),
  });
}

export function billPo(
  poId: string,
  billId: string,
  lineId: string,
  billedQty: string,
  billedUnitPriceMinor: string,
): Promise<unknown> {
  return apiRequest(`/api/v1/purchase/orders/${encodeURIComponent(poId)}/bill`, {
    method: "POST",
    body: JSON.stringify({
      billId,
      issueDate: "2026-04-11",
      maxPriceVarianceBps: 0,
      lines: [{ lineId, billedQty, billedUnitPriceMinor }],
    }),
  });
}
