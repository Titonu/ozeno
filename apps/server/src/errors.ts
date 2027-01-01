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
import { RecordNotFoundError, ScopeError, WorkspaceNotFoundError } from "@ozeno/kernel/db";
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
import { InvalidSalesOrderStateError, OpportunityError, SalesOrderError } from "@ozeno/crm";
import { InsufficientStockError, LocationError, ProductError, StockMoveError } from "@ozeno/inventory";
import { InvalidPurchaseOrderStateError, OverReceiptError, PurchaseOrderError, ThreeWayMatchError } from "@ozeno/purchase";

const CONFLICT_MESSAGE = "The request conflicts with existing data";
const CONCURRENT_MESSAGE = "A concurrent change was in progress; retry the request";

/** PostgreSQL SQLSTATE of a driver error, if the error carries one (duck-typed: no SQL text is read). */
function sqlstateOf(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) {
    return undefined;
  }
  const code = (err as { code: unknown }).code;
  return typeof code === "string" && code.length === 5 ? code : undefined;
}

export function mapDomainError(c: Context, err: unknown): Response {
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
  if (err instanceof PasswordPolicyError || err instanceof UnsupportedPasswordParamsError) {
    return c.json({ error: err.message }, 400);
  }

  const sqlstate = sqlstateOf(err);
  if (sqlstate === "42501") {
    return c.json({ error: "Not allowed for this role" }, 403);
  }
  if (sqlstate === "40001" || sqlstate === "40P01") {
    return c.json({ error: CONCURRENT_MESSAGE }, 409);
  }
  if (sqlstate !== undefined && sqlstate.startsWith("23")) {
    return c.json({ error: CONFLICT_MESSAGE }, 409);
  }

  if (
    err instanceof InvalidInvoiceStateError ||
    err instanceof InvalidSalesOrderStateError ||
    err instanceof InvalidPurchaseOrderStateError ||
    err instanceof SubledgerError
  ) {
    return c.json({ error: err.message }, 409);
  }
  if (
    err instanceof ThreeWayMatchError ||
    err instanceof OverReceiptError ||
    err instanceof OverpaymentError ||
    err instanceof InsufficientStockError ||
    err instanceof PeriodClosedError ||
    err instanceof UnbalancedEntryError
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
  return c.json({ error: "Internal server error" }, 500);
}
