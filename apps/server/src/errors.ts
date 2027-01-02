import type { Context } from "hono";
import { z } from "zod";
import {
  CurrencyMismatchError,
  InvalidLedgerLineError,
  InvalidMoneyError,
  PartyError,
  PermissionDeniedError,
  TenantIsolationError,
  UnbalancedEntryError,
} from "@ozeno/kernel";
import {
  EmptyProposalError,
  FieldConflictError,
  InactiveRecordError,
  isDuplicateId,
  ProposalConflictError,
  RecordNotFoundError,
  ScopeError,
  ServerBusyError,
  TooManyProposalsError,
  WorkspaceNotFoundError,
  sqlstateOf,
} from "@ozeno/kernel/db";
import { NotSignedInError } from "./auth.js";
import { PasswordPolicyError, UnsupportedPasswordParamsError } from "./password.js";
import {
  AccountError,
  InvalidInvoiceError,
  InvalidInvoiceStateError,
  OverpaymentError,
  PeriodClosedError,
} from "@ozeno/accounting";
import { FunctionalCurrencyOnlyError, SubledgerError } from "@ozeno/accounting/pg";
import { InvalidSalesOrderStateError, OpportunityError, OverDeliveryError, SalesOrderError } from "@ozeno/crm";
import { InsufficientStockError, LocationError, ProductError, StockMoveError } from "@ozeno/inventory";
import { ReportTooSlowError } from "@ozeno/pulse/pg";
import { InvalidPurchaseOrderStateError, OverReceiptError, PurchaseOrderError, ThreeWayMatchError } from "@ozeno/purchase";

const CONFLICT_MESSAGE = "The request conflicts with existing data";
const DUPLICATE_MESSAGE = "This record already exists";
const CONCURRENT_MESSAGE = "A concurrent change was in progress; retry the request";

const BUSY_MESSAGE = "The server is busy; nothing was changed. Try again shortly";
const RETRY_AFTER_SECONDS = "5";

/** PostgreSQL gave up waiting for a lock, or the statement ran too long. It rolled the change back. */
const TIMEOUT_SQLSTATES: ReadonlySet<string> = new Set(["55P03", "57014"]);

/** A NUL character, which PostgreSQL cannot store in text. */
export class InvalidTextError extends Error {
  constructor() {
    super("Text must not contain NUL characters");
    this.name = "InvalidTextError";
  }
}

/** No connection was made, so nothing can have been written. pg-pool gives its timeout no code. */
function neverConnected(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.message === "timeout exceeded when trying to connect" || ("code" in err && err.code === "ECONNREFUSED"))
  );
}

function busy(c: Context): Response {
  return c.json({ error: BUSY_MESSAGE }, 503, { "Retry-After": RETRY_AFTER_SECONDS });
}

/** `report` is called for every failure an operator should see; the caller never sends it to the client. */
export function mapDomainError(c: Context, err: unknown, report: (err: unknown) => string = () => ""): Response {
  if (err instanceof ServerBusyError) {
    if (err.cause !== undefined) {
      report(err);
    }
    return busy(c);
  }
  if (err instanceof InvalidTextError) {
    return c.json({ error: err.message }, 400);
  }
  if (err instanceof SyntaxError) {
    return c.json({ error: "Invalid JSON request body" }, 400);
  }
  if (err instanceof z.ZodError) {
    return c.json({ error: "Validation failed", details: err.issues }, 400);
  }
  if (err instanceof NotSignedInError) {
    return c.json({ error: "Sign in required" }, 401);
  }
  if (err instanceof WorkspaceNotFoundError) {
    return c.json({ error: "Workspace not accessible for this tenant and company" }, 403);
  }
  if (err instanceof TenantIsolationError || err instanceof PermissionDeniedError) {
    return c.json({ error: "Not allowed for this role" }, 403);
  }
  if (err instanceof RecordNotFoundError) {
    return c.json({ error: err.message }, 404);
  }
  if (err instanceof TooManyProposalsError) {
    return c.json({ error: err.message }, 429);
  }
  // The question is understood, and too large to answer. Asking again would only take as long again.
  if (err instanceof ReportTooSlowError) {
    return c.json({ error: err.message }, 422);
  }
  if (err instanceof PasswordPolicyError || err instanceof UnsupportedPasswordParamsError) {
    return c.json({ error: err.message }, 400);
  }

  if (err instanceof FieldConflictError) {
    return c.json({ error: err.message, field: err.field }, 409);
  }

  const sqlstate = sqlstateOf(err);
  if (neverConnected(err) || (sqlstate !== undefined && TIMEOUT_SQLSTATES.has(sqlstate))) {
    report(err);
    return busy(c);
  }
  if (sqlstate === "42501") {
    return c.json({ error: "Not allowed for this role" }, 403);
  }
  if (sqlstate === "40001" || sqlstate === "40P01") {
    return c.json({ error: CONCURRENT_MESSAGE }, 409);
  }
  if (sqlstate !== undefined && sqlstate.startsWith("23")) {
    return c.json({ error: isDuplicateId(err) ? DUPLICATE_MESSAGE : CONFLICT_MESSAGE }, 409);
  }

  // Class 22: a figure or date that PostgreSQL cannot store, such as a total above 14 digits.
  if (sqlstate !== undefined && sqlstate.startsWith("22")) {
    return c.json({ error: "An amount, quantity or date is out of range" }, 400);
  }

  if (
    err instanceof InvalidInvoiceStateError ||
    err instanceof InvalidSalesOrderStateError ||
    err instanceof InvalidPurchaseOrderStateError ||
    err instanceof SubledgerError ||
    err instanceof InactiveRecordError ||
    err instanceof ProposalConflictError
  ) {
    return c.json({ error: err.message }, 409);
  }
  if (
    err instanceof ThreeWayMatchError ||
    err instanceof OverReceiptError ||
    err instanceof OverDeliveryError ||
    err instanceof OverpaymentError ||
    err instanceof InsufficientStockError ||
    err instanceof PeriodClosedError ||
    err instanceof UnbalancedEntryError ||
    err instanceof EmptyProposalError
  ) {
    return c.json({ error: err.message }, 422);
  }
  if (
    err instanceof ScopeError ||
    err instanceof InvalidMoneyError ||
    err instanceof InvalidLedgerLineError ||
    err instanceof PartyError ||
    err instanceof AccountError ||
    err instanceof CurrencyMismatchError ||
    err instanceof InvalidInvoiceError ||
    err instanceof FunctionalCurrencyOnlyError ||
    err instanceof OpportunityError ||
    err instanceof SalesOrderError ||
    err instanceof PurchaseOrderError ||
    err instanceof ProductError ||
    err instanceof LocationError ||
    err instanceof StockMoveError
  ) {
    return c.json({ error: err.message }, 400);
  }
  return c.json({ error: "Internal server error", requestId: report(err) }, 500);
}
