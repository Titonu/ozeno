/**
 * @ozeno/pulse/source — Read-only inputs, tenant guard & currency-safe aggregation (AGPLv3)
 *
 * Contract source of truth: specs/pulse.spec.md
 */

import { computeInvoiceTotals, type Account, type BankStatementLine, type Invoice } from "@ozeno/accounting";
import type { Opportunity, PipelineStageDefinition } from "@ozeno/crm";
import type { InventoryState, ReorderRule, ValuationLayer } from "@ozeno/inventory";
import {
  assertTenantScope,
  createMoney,
  type DecimalString,
  type JournalEntry,
  type Money,
  type SecurityContext,
} from "@ozeno/kernel";
import type { PurchaseOrder } from "@ozeno/purchase";
import { Decimal as BaseDecimal } from "decimal.js";

/** The default 20 significant digits would silently round large minor-unit amounts. */
export const Decimal = BaseDecimal.clone({ precision: 60 });

export class PulseError extends Error {
  constructor(message = "Invalid Pulse input") {
    super(message);
    this.name = "PulseError";
  }
}

export interface PulseProposalRef {
  readonly tenantId: string;
  readonly companyId: string;
  readonly status: "pending" | "committed" | "rejected";
}

export interface PulseSource {
  readonly accounts: readonly Account[];
  readonly journalEntries: readonly JournalEntry[];
  readonly invoices: readonly Invoice[];
  readonly opportunities: readonly Opportunity[];
  readonly pipelineStages: readonly PipelineStageDefinition[];
  readonly inventory: InventoryState;
  readonly purchaseOrders: readonly PurchaseOrder[];
  readonly proposals: readonly PulseProposalRef[];
  /** Absent means "not available": dependent KPIs are `null` and detectors are skipped. */
  readonly reorderRules?: readonly ReorderRule[];
  readonly incomingQtyByKey?: Readonly<Record<string, DecimalString>>;
  readonly bankStatementLines?: readonly BankStatementLine[];
}

/** Fail closed: every input row must belong to the caller's `(tenantId, companyId)`. */
export function assertSourceScope(ctx: SecurityContext, source: PulseSource): void {
  const collections: readonly (readonly { readonly tenantId: string; readonly companyId: string }[])[] = [
    source.accounts,
    source.journalEntries,
    source.invoices,
    source.opportunities,
    source.pipelineStages,
    source.inventory.products,
    source.inventory.locations,
    source.inventory.moves,
    source.inventory.reservations,
    source.inventory.valuationLayers,
    source.purchaseOrders,
    source.proposals,
    source.reorderRules ?? [],
    source.bankStatementLines ?? [],
  ];
  for (const rows of collections) {
    for (const row of rows) {
      assertTenantScope(ctx, row);
    }
  }
}

/** Sums money strictly per `(currency, scale)`; output is sorted for determinism. */
export function sumByCurrency(amounts: readonly Money[]): readonly Money[] {
  const totals = new Map<string, Money>();
  for (const amount of amounts) {
    const key = currencyKey(amount);
    const prev = totals.get(key)?.minorUnits ?? 0n;
    totals.set(key, createMoney(prev + amount.minorUnits, amount.currency, amount.scale));
  }
  return [...totals.entries()].sort(([a], [b]) => compareText(a, b)).map(([, money]) => money);
}

export function currencyKey(money: Money): string {
  return `${money.currency}:${money.scale}`;
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function roundHalfUp(value: BaseDecimal): bigint {
  return BigInt(value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0));
}

export function openAmount(invoice: Invoice): Money {
  const isOpen = invoice.status === "posted" || invoice.status === "partially_paid";
  const minor = isOpen
    ? computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale).grandTotal.minorUnits -
      invoice.amountPaid.minorUnits
    : 0n;
  return createMoney(minor, invoice.currency, invoice.scale);
}

export function layerValue(layer: ValuationLayer): Money {
  return (
    layer.remainingValue ??
    createMoney(
      roundHalfUp(new Decimal(layer.remainingQty).mul(layer.unitCost.minorUnits.toString())),
      layer.unitCost.currency,
      layer.unitCost.scale,
    )
  );
}

/** Signed ledger amounts (debit − credit) for lines matching the account set and date window. */
export function ledgerNet(
  entries: readonly JournalEntry[],
  accountIds: ReadonlySet<string>,
  from: string | undefined,
  to: string,
): readonly Money[] {
  const amounts: Money[] = [];
  for (const entry of entries) {
    if (entry.entryDate > to || (from !== undefined && entry.entryDate < from)) {
      continue;
    }
    for (const line of entry.lines) {
      if (accountIds.has(line.accountId)) {
        amounts.push(createMoney(line.debit.minorUnits - line.credit.minorUnits, entry.currency, line.debit.scale));
      }
    }
  }
  return sumByCurrency(amounts);
}
