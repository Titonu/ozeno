
import type { PersonKey } from "./demo";
import type { Page, PageRequest } from "./loading";
import type { PushScope, PushServer } from "./push";
import type { PasswordResetDto, SecurityEventDto } from "./security";
import { changeUnderWay, changingSession, currentSession, following, MOST_TRIES, onItsWay, pause, secondsToWait, setFull } from "./traffic";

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
  readonly phone?: string;
  readonly parentPartyId?: string;
  readonly isActive: boolean;
}

export interface AccountDto {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly type: string;
  readonly isActive: boolean;
  /** Marked as a bank or cash account. */
  readonly isCash: boolean;
}

export interface FiscalPeriodDto {
  readonly id: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly status: string;
}

export interface ProductDto {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly uom: string;
  readonly costingMethod: string;
  readonly barcode?: string;
  readonly isActive: boolean;
}

export interface PurchasingLimitsDto {
  readonly maxPriceVarianceBps: number;
  readonly allowUnreceivedBilling: boolean;
}

export interface InvoiceDto {
  readonly id: string;
  readonly number?: string;
  readonly direction: "customer_invoice" | "vendor_bill";
  readonly partyId: string;
  readonly currency: string;
  readonly scale: number;
  readonly issueDate: string;
  readonly dueDate?: string;
  readonly postedOn?: string;
  readonly status: string;
  readonly lines: readonly {
    readonly description: string;
    readonly quantity: string;
    readonly unitPrice: MoneyDto;
    readonly discountBps: number;
    readonly taxRateBps: number;
    /** After the discount, before tax. */
    readonly net: MoneyDto;
    readonly revenueOrExpenseAccountId: string;
  }[];
  readonly settlements?: readonly { readonly entryId: string; readonly date: string; readonly amount: MoneyDto; readonly reversedOn?: string }[];
  readonly amountPaid: MoneyDto;
  readonly total: MoneyDto;
  readonly unpaid: MoneyDto;
  /** Matched to a purchase order, which counts on it. It cannot be voided. */
  readonly isMatched: boolean;
}

export interface LedgerLineDto {
  readonly accountId: string;
  readonly debit: MoneyDto;
  readonly credit: MoneyDto;
  readonly memo?: string;
}

export interface JournalEntryDto {
  readonly id: string;
  readonly number: string;
  readonly memo?: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly reversalOfId?: string;
  readonly currency: string;
  readonly entryDate: string;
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

export interface SalesOrderDto {
  readonly id: string;
  readonly number: string;
  readonly partyId: string;
  readonly opportunityId?: string;
  readonly currency: string;
  readonly scale: number;
  readonly orderDate: string;
  readonly validUntil?: string;
  readonly status: string;
  readonly lines: readonly {
    readonly description: string;
    readonly quantity: string;
    readonly unitPrice: MoneyDto;
    readonly discountBps: number;
    readonly taxRateBps: number;
    /** Both absent on a line that needs no delivery. */
    readonly productId?: string;
    readonly deliveredQty?: string;
  }[];
  readonly total: MoneyDto;
  readonly invoiceId?: string;
}

/** A sales line that still has goods to send. Warehouse staff see it too, so it has no price. */
export interface DeliveryDto {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly lineNo: number;
  readonly orderDate: string;
  readonly customer: string;
  readonly productId: string;
  readonly sku: string;
  readonly product: string;
  readonly uom: string;
  readonly ordered: string;
  readonly delivered: string;
  readonly remaining: string;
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
  /** Absent unless the role can read accounting. */
  readonly unitPrice?: MoneyDto;
  readonly taxRateBps: number;
}

export interface PurchaseOrderDto {
  readonly id: string;
  readonly number: string;
  readonly vendorPartyId: string;
  readonly currency: string;
  readonly scale: number;
  readonly orderDate: string;
  readonly expectedDate?: string;
  readonly status: string;
  readonly lines: readonly PurchaseOrderLineDto[];
  /** Absent unless the role can read accounting. */
  readonly total?: MoneyDto;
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

/** Where a product with a minimum stands. Quantities are exact text. */
export interface StockLevelDto {
  readonly productId: string;
  readonly sku: string;
  readonly name: string;
  readonly unit: string;
  readonly minQty: string;
  readonly maxQty: string;
  readonly multipleQty?: string;
  readonly onHandQty: string;
  readonly onOrderQty: string;
  readonly toDeliverQty: string;
  readonly expectedQty: string;
  readonly state: "low" | "waiting" | "enough";
  /** Since when a waiting product has been late. */
  readonly lateSince?: string;
  /** Only when low. */
  readonly orderQty?: string;
}

/** What every page needs (specs/page-loading.spec.md section 3). A list the role may not read is absent, and so is one named in `tooLong`. */
export interface WorkspaceDto {
  readonly tenantId: string;
  readonly companyId: string;
  readonly role: string;
  readonly currency: string;
  readonly scale: number;
  /** True until the owner has set the company up. */
  readonly needsSetup: boolean;
  /** Absent unless the role can read accounting. */
  readonly stockInterimAccountId?: string;
  /** The accounts that documents post to by themselves. Absent before setup, and unless the role can read accounting. */
  readonly settingAccounts?: {
    readonly arAccountId: string;
    readonly apAccountId: string;
    readonly taxReceivableAccountId: string;
    readonly inventoryAssetAccountId?: string;
    readonly stockInterimAccountId?: string;
    readonly salesAccountId?: string;
    readonly openingBalanceAccountId?: string;
  };
  readonly accounts?: readonly AccountDto[];
  readonly fiscalPeriods?: readonly FiscalPeriodDto[];
  readonly pipelineStages?: readonly PipelineStageDto[];
  readonly locations?: readonly {
    readonly id: string;
    readonly code: string;
    readonly name: string;
    readonly type: string;
    readonly parentLocationId?: string;
    readonly isActive: boolean;
  }[];
  /** The short lists with more than 2,000 rows. */
  readonly tooLong: readonly string[];
}

export interface ContactsQuery {
  readonly search?: string;
  readonly isActive?: boolean;
}

export type Role = "owner" | "accountant" | "sales" | "warehouse" | "viewer";

export interface MembershipDto {
  readonly tenantId: string;
  readonly companyId: string;
  readonly companyName: string;
  readonly role: Role;
  readonly permissions: readonly string[];
}

export interface MeResponse {
  readonly user: { readonly id: string; readonly email: string };
  readonly memberships: readonly MembershipDto[];
  /** Resets of this person's password that somebody else made, and that they have not confirmed yet. */
  readonly resetNotices: readonly PasswordResetDto[];
}

export interface MemberDto {
  readonly userId: string;
  readonly email: string;
  readonly role: Role;
}

export interface InvitationDto {
  readonly id: string;
  readonly email: string;
  readonly role: Role;
  readonly expiresAt: string;
}

export interface InvitationInfoDto {
  readonly email: string;
  readonly role: Role;
  readonly companyName: string;
  readonly hasAccount: boolean;
}

export type ProposalStatus = "pending" | "approved" | "rejected" | "withdrawn" | "expired";

export interface ProposalDto {
  readonly id: string;
  readonly action: string;
  readonly title: string;
  readonly module: string;
  /** What it is about, such as "Apex Industrial Supply, 10 Titanium Bolt". Null for earlier proposals. */
  readonly subject: string | null;
  readonly agent: { readonly id: string; readonly name: string };
  /** The agent's own words, or null. */
  readonly reason: string | null;
  readonly status: ProposalStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
}

/** One row the action would change. Values are text, exactly as PostgreSQL recorded them. */
export interface PreviewChangeDto {
  readonly module: string;
  readonly table: string;
  readonly operation: "insert" | "update" | "delete";
  readonly record: Readonly<Record<string, string | null>>;
  readonly fields: readonly { readonly field: string; readonly before: string | null; readonly after: string | null }[];
  /** Costs in this row that the reader may not see. */
  readonly hiddenFields: number;
}

export interface ProposalDetailDto extends ProposalDto {
  readonly input: unknown;
  readonly preview: {
    readonly version: number;
    readonly createdAt: string;
    readonly changes: readonly PreviewChangeDto[];
    /** Rows the reader may not see. */
    readonly hiddenChanges: number;
  };
  /**
   * What the reader may call the records the preview points to, by kind, then by id. Only for signed-in people,
   * and only the kinds of record this reader may read. An id without a name here is shown as it is.
   */
  readonly names?: ProposalNamesDto;
}

export type ProposalNameKind = "account" | "party" | "product" | "location" | "stage" | "opportunity" | "purchaseLine" | "order" | "invoice" | "entry";
export type ProposalNamesDto = Readonly<Partial<Record<ProposalNameKind, Readonly<Record<string, string>>>>>;

/** The list, pending first. `more` is true when the server left older ones out. */
export interface ProposalsResponse {
  readonly proposals: readonly ProposalDto[];
  readonly more: boolean;
}

export interface AgentDto {
  readonly id: string;
  readonly name: string;
  readonly permissions: readonly string[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly status: "active" | "expired" | "revoked";
}

export type AmountsDto = readonly MoneyDto[];

/** Why there is no figure. */
export interface UnknownDto {
  readonly unknown: string;
}

export interface MarginDto {
  readonly currency: string;
  /** Null without revenue. */
  readonly bps: number | null;
}

interface NamedDto {
  readonly id: string;
  readonly name: string;
}

export type FindingDto = { readonly state: "stopped" | "attention" } & (
  | { readonly check: "ledger_unbalanced"; readonly debits: MoneyDto; readonly credits: MoneyDto }
  | { readonly check: "customers_late" | "suppliers_late"; readonly amount: MoneyDto; readonly oldestDays: number }
  | { readonly check: "one_customer_owes_most"; readonly contact: NamedDto; readonly amount: MoneyDto; readonly shareBps: number }
  | { readonly check: "margin_fell"; readonly currency: string; readonly beforeBps: number; readonly nowBps: number }
  | { readonly check: "purchase_prices_drifted"; readonly variance: MoneyDto; readonly costOfGoodsSold: MoneyDto }
  | { readonly check: "payment_account_unmarked"; readonly account: NamedDto }
  | { readonly check: "stock_low"; readonly low: number; readonly late: number; readonly first: readonly { readonly code: string; readonly name: string; readonly state: "low" | "late" }[] }
);

/** The daily brief. A figure the role may not see is absent. */
export interface BriefDto {
  readonly today: string;
  readonly period: { readonly from: string; readonly to: string };
  readonly previous: { readonly from: string; readonly to: string };
  readonly findings: readonly FindingDto[];
  readonly notChecked: readonly { readonly check: FindingDto["check"]; readonly reason: string }[];
  readonly figures: {
    readonly cash?: AmountsDto | UnknownDto;
    readonly customersOwe?: { readonly total: AmountsDto; readonly late: AmountsDto };
    readonly suppliersAreOwed?: { readonly total: AmountsDto; readonly late: AmountsDto };
    readonly cashAfterSettling?: AmountsDto | UnknownDto;
    readonly revenue?: { readonly now: AmountsDto; readonly before: AmountsDto };
    readonly costOfGoodsSold?: { readonly now: AmountsDto; readonly before: AmountsDto } | UnknownDto;
    readonly grossMargin?: { readonly now: readonly MarginDto[]; readonly before: readonly MarginDto[] } | UnknownDto;
    readonly goodsNotBilled?: AmountsDto | UnknownDto;
    readonly stockValue?: AmountsDto;
    readonly openDeals?: AmountsDto;
    readonly openPurchaseOrders?: number;
  };
}

export class ApiError extends Error {
  readonly status: number;
  /** The new preview, when an approval was refused because the result would differ. */
  readonly proposal: ProposalDetailDto | undefined;
  /** What is wrong with each input field the server names. */
  readonly fields: Readonly<Record<string, string>>;

  constructor(message: string, status: number, proposal?: ProposalDetailDto, fields: Readonly<Record<string, string>> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.proposal = proposal;
    this.fields = fields;
  }
}

export interface Scope {
  readonly tenantId: string;
  readonly companyId: string;
}

let activeScope: Scope | undefined;
let signedOut: (() => void) | undefined;

/** Told when any request is refused because the session is over. The sign-in routes answer 401 for other reasons. */
export function setSignedOutHandler(handler: (() => void) | undefined): void {
  signedOut = handler;
}

/** The company every company-scoped request names. Set from the membership the user picked. */
export function setScope(scope: Scope | undefined): void {
  activeScope = scope;
}

const LOGIN = "/api/v1/auth/login";

/** What was asked as the last person is not sent as the next one. */
const overtaken = () => new ApiError("The person changed before this was sent, so nothing was saved.", 409);

/** `opens` is for the request that opens another session itself: every other one waits while that is under way. */
async function apiRequest<T>(path: string, init?: RequestInit, opens = false): Promise<T> {
  const isSave = init?.method === "POST" && !opens && path !== "/api/v1/reports" && !path.startsWith("/api/v1/auth/");
  return following(isSave, () => answered<T>(path, init, opens));
}

async function answered<T>(path: string, init: RequestInit | undefined, opens: boolean): Promise<T> {
  const session = currentSession();
  const scopeHeaders: Record<string, string> =
    activeScope === undefined ? {} : { "x-tenant-id": activeScope.tenantId, "x-company-id": activeScope.companyId };
  const send = async () => {
    if (!opens) {
      for (let change = changeUnderWay(); change !== null; change = changeUnderWay()) {
        await change;
      }
      if (session !== currentSession()) {
        throw overtaken();
      }
    }
    const request = fetch(path, {
      ...init,
      credentials: "include",
      headers: {
        "content-type": "application/json",
        ...scopeHeaders,
        ...(init?.headers ?? {}),
      },
    });
    return opens ? request : onItsWay(request);
  };
  let res = await send();
  for (let tries = 1; tries < MOST_TRIES; tries += 1) {
    // A request that was told to wait was not begun, so sending it again does nothing twice.
    // A wait after a wrong password is for the person to know, and trying again by itself would count against them.
    const seconds = path === LOGIN ? undefined : secondsToWait(res);
    if (seconds === undefined) {
      break;
    }
    await pause(seconds);
    res = await send();
  }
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
    // An answer to a session that is over already says nothing about the one that is open now.
    if (res.status === 401 && !path.startsWith("/api/v1/auth/") && path !== "/api/v1/demo" && session === currentSession()) {
      signedOut?.();
    }
    const errorMessage =
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `Request failed (HTTP ${res.status})`;
    const body = (parsed ?? {}) as { full?: boolean; proposal?: ProposalDetailDto; field?: string; details?: readonly { readonly code: string; readonly path: readonly PropertyKey[] }[] };
    const fields: Record<string, string> = body.field === undefined ? {} : { [body.field]: errorMessage };
    for (const { code, path } of body.details ?? []) {
      // The checker's own words are for developers.
      fields[path.map(String).join(".")] = code === "too_small" ? "Fill this in" : "Check this value";
    }
    if (res.status === 429 && body.full === true && session === currentSession()) {
      setFull(true);
    }
    throw new ApiError(body.details === undefined ? errorMessage : "Some values are missing or not valid. Check them and save again.", res.status, body.proposal, fields);
  }
  if (parsed === undefined) {
    throw new Error(`Invalid or empty JSON response (HTTP ${res.status})`);
  }
  return parsed as T;
}

export function fetchWorkspace(): Promise<WorkspaceDto> {
  return apiRequest("/api/v1/workspace");
}

export function fetchTrialBalance(): Promise<TrialBalanceDto> {
  return apiRequest("/api/v1/trial-balance");
}

/** The server refuses a key it does not know, and an empty value, so only what is set is sent. */
function queryString(values: Readonly<Record<string, string | number | boolean | undefined>>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") {
      params.set(key, String(value));
    }
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/** A row of the products list. */
export type ListedProductDto = ProductDto;

export interface ProductsQuery extends ContactsQuery {
  /** Only products that are in stock somewhere. */
  readonly inStock?: boolean;
}

export function fetchProducts(query: ProductsQuery, page: PageRequest): Promise<Page<ListedProductDto>> {
  return apiRequest(`/api/v1/lists/products${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim(), isActive: query.isActive, inStock: query.inStock })}`);
}

export function fetchContacts(query: ContactsQuery, page: PageRequest): Promise<Page<PartyDto>> {
  return apiRequest(`/api/v1/lists/contacts${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim(), isActive: query.isActive })}`);
}

/** A report question. The names come from the fixed lists in `Reports.tsx`; the server refuses any other. */
export interface ReportQuestion {
  readonly dataset: "ledger_lines" | "invoices" | "opportunities" | "purchase_orders" | "inventory_valuation";
  readonly dimensions: readonly string[];
  readonly measures: readonly string[];
  readonly filters: readonly (
    | { readonly field: string; readonly op: "in"; readonly values: readonly string[] }
    | { readonly field: string; readonly op: "between"; readonly from?: string; readonly to?: string }
  )[];
  readonly timeGrain?: "day" | "month" | "quarter" | "year";
  readonly orderBy?: { readonly field: string; readonly direction: "asc" | "desc" };
  readonly limit: number;
}

/** An amount, or a count. */
export type ReportValuesDto = Readonly<Record<string, MoneyDto | number>>;

export interface ReportDto {
  readonly rows: readonly {
    readonly keys: Readonly<Record<string, string>>;
    /** What the ids among the keys are called. */
    readonly names: Readonly<Record<string, string>>;
    readonly values: ReportValuesDto;
  }[];
  /** Over every row that matched, one for each currency. */
  readonly totals: readonly ReportValuesDto[];
  readonly matched: number;
  readonly truncated: boolean;
}

export function fetchReport(question: ReportQuestion): Promise<ReportDto> {
  return apiRequest<ReportDto>("/api/v1/reports", { method: "POST", body: JSON.stringify(question) });
}

/** `today` is the reader's own date, as on every form. */
export function fetchBrief(today: string): Promise<BriefDto> {
  return apiRequest<BriefDto>(`/api/v1/brief?today=${encodeURIComponent(today)}`);
}

export function login(email: string, password: string): Promise<unknown> {
  return apiRequest(LOGIN, { method: "POST", body: JSON.stringify({ email, password }) });
}

export function logout(): Promise<unknown> {
  return apiRequest("/api/v1/auth/logout", { method: "POST", body: JSON.stringify({}) });
}

/** The public demo site. */
export interface DemoDto {
  /** When every demo company is removed. */
  readonly resetsAt: string;
}

/** Nothing where there is no demo: an ordinary installation answers as for any route it does not have. */
export async function fetchDemo(): Promise<DemoDto | null> {
  try {
    return await apiRequest<DemoDto>("/api/v1/demo");
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 404)) {
      return null;
    }
    throw err;
  }
}

/** `unfinished`: a save of the last person was still waiting or unanswered when the session changed. */
export type Changed = { readonly unfinished: boolean };

const opening = (path: string, body: unknown): Promise<Changed> =>
  changingSession(() => apiRequest(path, { method: "POST", body: JSON.stringify(body) }, true), (error) => error instanceof ApiError);

/** Opens a demo company as one of its five people. `fresh` leaves the one this browser is in for a new one. */
export async function startDemo(as: PersonKey, fresh = false): Promise<Changed> {
  const changed = await opening("/api/v1/demo/start", fresh ? { as, fresh } : { as });
  setFull(false);
  return changed;
}

/** Becomes another person of the same demo company. */
export function switchPerson(as: PersonKey): Promise<Changed> {
  return opening("/api/v1/demo/switch", { as });
}

export function fetchMe(): Promise<MeResponse> {
  return apiRequest<MeResponse>("/api/v1/auth/me");
}

/** Every reset of the last 400 days, newest first. */
export async function fetchOwnResets(): Promise<readonly PasswordResetDto[]> {
  return (await apiRequest<{ readonly resets: readonly PasswordResetDto[] }>("/api/v1/auth/resets")).resets;
}

export function confirmOwnResets(upTo: string): Promise<unknown> {
  return apiRequest("/api/v1/auth/resets/confirm", { method: "POST", body: JSON.stringify({ upTo }) });
}

const ofCompany = ({ tenantId, companyId }: PushScope) => ({ "x-tenant-id": tenantId, "x-company-id": companyId });

/** Notifications. The company is named by the caller, because the person may choose another one while the browser asks its question. */
export const pushServer: PushServer = {
  status: (scope, endpoint) => apiRequest("/api/v1/push/status", { method: "POST", headers: ofCompany(scope), body: JSON.stringify(endpoint === undefined ? {} : { endpoint }) }),
  add: (scope, device) => apiRequest("/api/v1/push/devices", { method: "POST", headers: ofCompany(scope), body: JSON.stringify(device) }),
  signOut: (endpoint) => apiRequest("/api/v1/push/sign-out", { method: "POST", body: JSON.stringify({ endpoint }) }),
};

export function removePushDevice(id: string): Promise<unknown> {
  return apiRequest(`/api/v1/push/devices/${encodeURIComponent(id)}/remove`, { method: "POST", body: JSON.stringify({}) });
}

export function fetchSecurityEvents(_query: Readonly<Record<string, never>>, page: PageRequest): Promise<Page<SecurityEventDto>> {
  return apiRequest(`/api/v1/security-events${queryString({ limit: page.limit, before: page.cursor })}`);
}

export function fetchMembers(): Promise<{ readonly members: readonly MemberDto[]; readonly invitations: readonly InvitationDto[] }> {
  return apiRequest("/api/v1/members");
}

export function createInvitation(email: string, role: Role): Promise<{ readonly link: string }> {
  return apiRequest("/api/v1/invitations", { method: "POST", body: JSON.stringify({ email, role }) });
}

export function revokeInvitation(id: string): Promise<unknown> {
  return apiRequest(`/api/v1/invitations/${encodeURIComponent(id)}/revoke`, { method: "POST", body: JSON.stringify({}) });
}

export function inspectInvitation(token: string): Promise<InvitationInfoDto> {
  return apiRequest("/api/v1/auth/invitations/inspect", { method: "POST", body: JSON.stringify({ token }) });
}

export function acceptInvitation(token: string, password?: string): Promise<unknown> {
  return apiRequest("/api/v1/auth/invitations/accept", { method: "POST", body: JSON.stringify({ token, password }) });
}

export function redeemReset(token: string, password: string): Promise<unknown> {
  return apiRequest("/api/v1/auth/reset", { method: "POST", body: JSON.stringify({ token, password }) });
}

export function setMemberRole(userId: string, role: Role | null): Promise<unknown> {
  return apiRequest(`/api/v1/members/${encodeURIComponent(userId)}/role`, { method: "POST", body: JSON.stringify({ role }) });
}

export function createResetLink(userId: string): Promise<{ readonly link: string }> {
  return apiRequest(`/api/v1/members/${encodeURIComponent(userId)}/reset-link`, { method: "POST", body: JSON.stringify({}) });
}

/** One step of "Where it stands". */
export type ChainStepDto = ChainOrderDto | ChainMovedDto | ChainDocumentsDto | ChainNothingDueDto | ChainPaymentDto | ChainHiddenDto;

interface ChainShown {
  readonly restricted?: undefined;
  /** A pending proposal, which this person may see, would change this step. */
  readonly proposed?: true;
}

export interface ChainOrderDto extends ChainShown {
  readonly step: "order";
  readonly kind: "sales_order" | "purchase_order";
  readonly here: boolean;
  readonly id: string;
  readonly number?: string;
  readonly status: string;
  readonly date: string;
}

export interface ChainMovedDto extends ChainShown {
  readonly step: "delivery" | "receipt";
  readonly state: "not_needed" | "none" | "part" | "all";
  /** Lines moved in full, of the lines that move stock. */
  readonly done: number;
  readonly of: number;
}

export interface ChainDocumentsDto extends ChainShown {
  readonly step: "invoice" | "bill";
  readonly here: boolean;
  readonly documents: readonly ChainDocumentDto[];
  readonly total?: MoneyDto;
}

export interface ChainNothingDueDto extends ChainShown {
  readonly step: "payment";
  readonly state: "not_due";
}

export interface ChainPaymentDto extends ChainShown {
  readonly step: "payment";
  readonly state: "none" | "part" | "paid";
  readonly received: MoneyDto;
  readonly open: MoneyDto;
  readonly dueDate?: string;
}

/** A step the reader's role may not read: only what the order's status already tells. */
export interface ChainHiddenDto {
  readonly step: "delivery" | "receipt" | "invoice" | "bill" | "payment";
  readonly restricted: true;
  readonly proposed?: true;
  readonly here?: boolean;
  readonly told?: "invoiced" | "not_invoiced" | "nothing_received" | "part_received" | "received" | "billed";
}

export interface ChainDocumentDto {
  readonly id: string;
  readonly number?: string;
  readonly direction: "customer_invoice" | "vendor_bill";
  readonly status: string;
  readonly total: MoneyDto;
}

export type ChainKind = "sales_order" | "purchase_order" | "invoice";

export interface ChainDto {
  readonly kind: ChainKind;
  readonly id: string;
  readonly currency: string;
  readonly steps: readonly ChainStepDto[];
}

/** Where a record stands: its order, what moved, what was invoiced and what was paid. */
export function fetchChain(kind: ChainKind, id: string): Promise<ChainDto> {
  return apiRequest(`/api/v1/records/${kind}/${encodeURIComponent(id)}/chain`);
}

/** Who did it. Ozeno stores an email for a person, and no name. */
export type TrailWhoDto = { readonly type: "person"; readonly email: string } | { readonly type: "former" } | { readonly type: "system" } | { readonly type: "agent" };

/** One command run: the server says what happened, and the words are here. */
export interface TrailRunDto {
  readonly kind: "run";
  readonly seq: number;
  readonly at: string;
  readonly by: TrailWhoDto;
  readonly what:
    | "order_created"
    | "order_status"
    | "delivered"
    | "received"
    | "order_invoiced"
    | "bill_matched"
    | "document_created"
    | "document_posted"
    | "document_voided"
    | "payment"
    | "payment_reversed"
    | "changed";
  readonly record: ChainKind;
  readonly document?: "invoice" | "bill";
  readonly number?: string;
  readonly status?: string;
  readonly line?: number;
  /** A journal entry this run posted is in the ledger now. */
  readonly posted: boolean;
  readonly amount?: MoneyDto;
  readonly entryId?: string;
  /** The approved proposal this run carried out, when this person may see it. */
  readonly proposal?: { readonly id: string; readonly agent: string };
}

export interface TrailProposalDto {
  readonly kind: "proposal";
  readonly seq: number;
  readonly at: string;
  readonly id: string;
  readonly title: string;
  readonly subject: string | null;
  readonly agent: string;
  /** The agent's own words: not checked by Ozeno. */
  readonly reason: string | null;
  readonly status: "pending" | "rejected" | "withdrawn" | "expired";
}

export interface TrailNoteDto {
  readonly kind: "note";
  readonly seq: number;
  readonly at: string;
  readonly by: TrailWhoDto;
  readonly id: string;
  /** Left out once the note is removed. */
  readonly body?: string;
  readonly removed: boolean;
  readonly mayRemove: boolean;
}

export type TrailLineDto = TrailRunDto | TrailProposalDto | TrailNoteDto;
export type TrailFilter = "all" | "people" | "agents" | "ledger";

export interface TrailDto {
  readonly lines: readonly TrailLineDto[];
  readonly older: boolean;
  readonly mayWrite: boolean;
}

const recordPath = (kind: ChainKind, id: string): string => `/api/v1/records/${kind}/${encodeURIComponent(id)}`;

/** What happened to a record and its chain, newest first, 20 lines at a time. */
export function fetchTrail(kind: ChainKind, id: string, show: TrailFilter, before?: number): Promise<TrailDto> {
  return apiRequest(`${recordPath(kind, id)}/trail?show=${show}${before === undefined ? "" : `&before=${before}`}`);
}

export function addNote(kind: ChainKind, id: string, body: string): Promise<{ readonly id: string }> {
  return apiRequest(`${recordPath(kind, id)}/notes`, { method: "POST", body: JSON.stringify({ body }) });
}

export function removeNote(kind: ChainKind, id: string, noteId: string): Promise<unknown> {
  return apiRequest(`${recordPath(kind, id)}/notes/${encodeURIComponent(noteId)}/remove`, { method: "POST", body: "{}" });
}

export function fetchProposals(): Promise<ProposalsResponse> {
  return apiRequest("/api/v1/proposals");
}

export function fetchProposal(id: string): Promise<ProposalDetailDto> {
  return apiRequest(`/api/v1/proposals/${encodeURIComponent(id)}`);
}

export type ApprovalOutcome = { readonly status: "approved" } | { readonly status: "changed"; readonly proposal: ProposalDetailDto };

/** Approves the preview the person saw. If the result would differ now, nothing is saved and the new preview comes back. */
export async function approveProposal(id: string, version: number): Promise<ApprovalOutcome> {
  try {
    await apiRequest(`/api/v1/proposals/${encodeURIComponent(id)}/approve`, { method: "POST", body: JSON.stringify({ version }) });
    return { status: "approved" };
  } catch (err) {
    if (err instanceof ApiError && err.proposal !== undefined) {
      return { status: "changed", proposal: err.proposal };
    }
    throw err;
  }
}

export function rejectProposal(id: string, reason: string | undefined): Promise<unknown> {
  return apiRequest(`/api/v1/proposals/${encodeURIComponent(id)}/reject`, { method: "POST", body: JSON.stringify({ reason }) });
}

export function fetchAgents(): Promise<{ readonly agents: readonly AgentDto[] }> {
  return apiRequest("/api/v1/agents");
}

export function createAgent(name: string, permissions: readonly string[]): Promise<{ readonly id: string; readonly token: string }> {
  return apiRequest("/api/v1/agents", { method: "POST", body: JSON.stringify({ name, permissions }) });
}

export function revokeAgent(id: string): Promise<unknown> {
  return apiRequest(`/api/v1/agents/${encodeURIComponent(id)}/revoke`, { method: "POST", body: JSON.stringify({}) });
}

/** Runs one action of the product. Its name and input are the same ones an agent proposes. */
export function runAction(name: string, input: Readonly<Record<string, unknown>>): Promise<unknown> {
  return apiRequest(`/api/v1/actions/${encodeURIComponent(name)}`, { method: "POST", body: JSON.stringify(input) });
}

/**
 * An id for a record about to be created, chosen here so that sending the form twice creates it once.
 * `crypto.randomUUID` is missing on a page served over plain HTTP, as on a small office network.
 */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function fetchPurchasingLimits(): Promise<PurchasingLimitsDto> {
  return apiRequest("/api/v1/settings/purchasing");
}

export function savePurchasingLimits(limits: PurchasingLimitsDto): Promise<unknown> {
  return apiRequest("/api/v1/settings/purchasing", { method: "POST", body: JSON.stringify(limits) });
}

/* ---- Accounting, a page at a time (specs/page-loading.spec.md, PR C) ---- */

/** A row of the invoices list. The whole document comes from `fetchInvoice`. */
export interface ListedInvoiceDto extends Pick<InvoiceDto, "id" | "number" | "direction" | "partyId" | "issueDate" | "dueDate" | "status" | "total" | "unpaid"> {
  /** The customer's or supplier's name. */
  readonly contact: string;
}

export interface InvoicesQuery {
  readonly search?: string;
  readonly direction?: InvoiceDto["direction"];
  readonly status?: string;
}

/** One whole invoice or bill, with the names its page shows. */
export interface InvoiceRecordDto extends Omit<InvoiceDto, "lines" | "settlements"> {
  readonly contact: string;
  readonly lines: readonly (InvoiceDto["lines"][number] & { readonly account: string })[];
  /** `isRecorded` is false for a payment that came from a bank statement: it is undone there. */
  readonly settlements: readonly (NonNullable<InvoiceDto["settlements"]>[number] & { readonly isRecorded: boolean })[];
}

/** What a journal entry is about. The page puts it into words. */
export type EntryAboutDto =
  | { readonly kind: "reverses"; readonly number: string }
  | { readonly kind: "memo"; readonly text: string }
  | { readonly kind: "invoice" | "payment"; readonly direction: InvoiceDto["direction"]; readonly number?: string }
  | { readonly kind: "source"; readonly sourceType: string };

export interface ListedEntryDto extends Pick<JournalEntryDto, "id" | "number" | "entryDate"> {
  readonly about: EntryAboutDto;
  /** The debit side, which equals the credit side. */
  readonly amount: MoneyDto;
}

export interface EntryRecordDto extends Omit<JournalEntryDto, "lines"> {
  readonly about: EntryAboutDto;
  /** The number of the entry that takes this one back. */
  readonly reversedBy?: string;
  readonly lines: readonly (LedgerLineDto & { readonly account: string })[];
}

/** An event of the audit log, newest first, with the record's name where the reader may see it. */
export interface AuditLogRowDto extends AuditEventDto {
  readonly name?: string;
}

/** Whether the log's chain of fingerprints holds, and the number of the last entry that was checked. */
export interface AuditCheckDto {
  readonly valid: boolean;
  readonly checkedUpTo: number;
}

export function fetchInvoices(query: InvoicesQuery, page: PageRequest): Promise<Page<ListedInvoiceDto>> {
  return apiRequest(`/api/v1/lists/invoices${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim(), direction: query.direction, status: query.status })}`);
}

export function fetchJournal(query: { readonly search?: string }, page: PageRequest): Promise<Page<ListedEntryDto>> {
  return apiRequest(`/api/v1/lists/journal${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim() })}`);
}

export function fetchAuditLog(_query: Readonly<Record<string, never>>, page: PageRequest): Promise<Page<AuditLogRowDto>> {
  return apiRequest(`/api/v1/audit-log${queryString({ limit: page.limit, cursor: page.cursor })}`);
}

export function checkAuditLog(): Promise<AuditCheckDto> {
  return apiRequest("/api/v1/audit-log/check");
}

/** A 404 means the record is gone, or was never this company's. */
export function fetchInvoice(id: string): Promise<InvoiceRecordDto> {
  return apiRequest(`/api/v1/records/invoice/${encodeURIComponent(id)}`);
}

export function fetchEntry(id: string): Promise<EntryRecordDto> {
  return apiRequest(`/api/v1/records/journal_entry/${encodeURIComponent(id)}`);
}

/* ---- Sales, Purchasing and Inventory, a page at a time (specs/page-loading.spec.md, PR D) ---- */

/** One product in one place, by product code then place. */
export interface StockRowDto {
  readonly productId: string;
  readonly sku: string;
  readonly product: string;
  readonly uom: string;
  readonly locationId: string;
  readonly location: string;
  readonly onHand: string;
  readonly reserved: string;
  readonly available: string;
}

/** Where a product can be taken from now. */
export type StockPlaceDto = Pick<StockRowDto, "locationId" | "location" | "available">;

/** A line still to deliver, with the places that have its product. */
export interface DeliveryRowDto extends DeliveryDto {
  readonly places: readonly StockPlaceDto[];
}

/** The stock levels come whole, 2,000 rows at most. `tooLong` says that there are more. */
export interface StockLevelsDto {
  readonly rows: readonly StockLevelDto[];
  readonly tooLong: boolean;
}

/** What is left of one receipt, by product code then oldest first. Only with inventory and accounting read. */
export interface CostLayerDto extends ValuationLayerDto {
  readonly sku: string;
  readonly product: string;
}

/** A deal with the names its row shows. */
export interface ListedDealDto extends OpportunityDto {
  readonly contact: string;
  readonly stage: string;
}

/** Of all open deals of the company, whatever the search. */
export interface DealsTotalDto {
  readonly totalWeighted: MoneyDto;
  readonly openCount: number;
}

export interface DealsQuery {
  readonly search?: string;
  readonly partyId?: string;
  /** Leaves out deals in a lost stage. */
  readonly notLost?: boolean;
}

export interface OrdersQuery {
  readonly search?: string;
  readonly status?: string;
}

export interface ListedSalesOrderDto extends Pick<SalesOrderDto, "id" | "number" | "partyId" | "orderDate" | "status" | "total" | "invoiceId"> {
  readonly customer: string;
  /** Only for those who can read accounting, and only once the invoice has a number. */
  readonly invoiceNumber?: string;
}

export interface ListedPurchaseOrderDto extends Pick<PurchaseOrderDto, "id" | "number" | "vendorPartyId" | "orderDate" | "status" | "total"> {
  readonly supplier: string;
  /** The first line's description, and how many more lines there are. */
  readonly firstItem: string;
  readonly moreItems: number;
}

/** Only for those who can read accounting: the balance of the account for goods received and not billed, debit less credit, in minor units. */
export interface PurchaseOrdersTotalDto {
  readonly interimNet: string;
}

/** One whole sales order, with the names its page shows. */
export interface SalesOrderRecordDto extends SalesOrderDto {
  readonly customer: string;
  /** The title of the deal it came from. */
  readonly deal?: string;
  /** Only for those who can read accounting. */
  readonly invoice?: Pick<InvoiceDto, "id" | "number" | "direction">;
  /** Its lines still to deliver. Absent for those who cannot read inventory. */
  readonly deliveries?: readonly DeliveryRowDto[];
}

export interface PurchaseOrderRecordDto extends PurchaseOrderDto {
  readonly supplier: string;
}

export function fetchStock(query: { readonly search?: string; readonly productId?: string }, page: PageRequest): Promise<Page<StockRowDto>> {
  return apiRequest(`/api/v1/lists/stock${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim(), productId: query.productId })}`);
}

/** `today` is the reader's own date, which decides what is late. */
export function fetchStockLevels(query: { readonly search?: string; readonly productId?: string }, today: string): Promise<StockLevelsDto> {
  return apiRequest(`/api/v1/lists/stock-levels${queryString({ today, search: query.search?.trim(), productId: query.productId })}`);
}

export function fetchCostLayers(query: { readonly search?: string }, page: PageRequest): Promise<Page<CostLayerDto>> {
  return apiRequest(`/api/v1/lists/cost-layers${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim() })}`);
}

export function fetchDeliveries(query: { readonly search?: string; readonly productId?: string }, page: PageRequest): Promise<Page<DeliveryRowDto>> {
  return apiRequest(`/api/v1/lists/deliveries${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim(), productId: query.productId })}`);
}

export function fetchDeals(query: DealsQuery, page: PageRequest): Promise<Page<ListedDealDto, DealsTotalDto>> {
  return apiRequest(`/api/v1/lists/opportunities${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim(), partyId: query.partyId, notLost: query.notLost })}`);
}

export function fetchSalesOrders(query: OrdersQuery, page: PageRequest): Promise<Page<ListedSalesOrderDto>> {
  return apiRequest(`/api/v1/lists/sales-orders${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim(), status: query.status })}`);
}

export function fetchPurchaseOrders(query: OrdersQuery, page: PageRequest): Promise<Page<ListedPurchaseOrderDto, PurchaseOrdersTotalDto>> {
  return apiRequest(`/api/v1/lists/purchase-orders${queryString({ limit: page.limit, cursor: page.cursor, search: query.search?.trim(), status: query.status })}`);
}

/** A 404 means the record is gone, or was never this company's. */
export function fetchSalesOrder(id: string): Promise<SalesOrderRecordDto> {
  return apiRequest(`/api/v1/records/sales_order/${encodeURIComponent(id)}`);
}

export function fetchPurchaseOrder(id: string): Promise<PurchaseOrderRecordDto> {
  return apiRequest(`/api/v1/records/purchase_order/${encodeURIComponent(id)}`);
}
