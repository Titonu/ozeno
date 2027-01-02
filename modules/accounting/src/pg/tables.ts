import { bigint, date, integer, numeric, smallint, text } from "drizzle-orm/pg-core";
import { ozeno } from "@ozeno/kernel/db";

/** Subledger tables (migrations/0002_subledger.sql). Ledger tables come from @ozeno/kernel/db. */

const money = (name: string) => numeric(name, { precision: 20, scale: 6, mode: "string" });
const exchangeRate = (name: string) => numeric(name, { precision: 30, scale: 12, mode: "string" });

export const postingSettings = ozeno.table(
  "posting_settings",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    arAccountId: text("ar_account_id").notNull(),
    apAccountId: text("ap_account_id").notNull(),
    taxPayableAccountId: text("tax_payable_account_id").notNull(),
    taxReceivableAccountId: text("tax_receivable_account_id").notNull(),
    fxGainAccountId: text("fx_gain_account_id"),
    fxLossAccountId: text("fx_loss_account_id"),
    salesAccountId: text("sales_account_id"),
    openingBalanceAccountId: text("opening_balance_account_id"),
  },
);

export const exchangeRates = ozeno.table("exchange_rates", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  baseCurrency: text("base_currency").notNull(),
  quoteCurrency: text("quote_currency").notNull(),
  rate: exchangeRate("rate").notNull(),
  effectiveDate: date("effective_date", { mode: "string" }).notNull(),
  source: text("source").notNull(),
});

export const invoices = ozeno.table("invoices", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  number: bigint("number", { mode: "bigint" }),
  direction: text("direction").notNull(),
  partyId: text("party_id").notNull(),
  currency: text("currency").notNull(),
  scale: smallint("scale").notNull(),
  issueDate: date("issue_date", { mode: "string" }).notNull(),
  dueDate: date("due_date", { mode: "string" }),
  status: text("status").notNull(),
  grandTotal: money("grand_total"),
  functionalTotal: money("functional_total"),
  bookingRate: exchangeRate("booking_rate"),
  bookingRateId: text("booking_rate_id"),
  postedEntryId: text("posted_entry_id"),
  postedOn: date("posted_on", { mode: "string" }),
  reversalEntryId: text("reversal_entry_id"),
  voidedOn: date("voided_on", { mode: "string" }),
});

export const invoiceLines = ozeno.table("invoice_lines", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  invoiceId: text("invoice_id").notNull(),
  lineNo: integer("line_no").notNull(),
  description: text("description").notNull(),
  quantity: money("quantity").notNull(),
  unitPrice: money("unit_price").notNull(),
  discountBps: integer("discount_bps").notNull(),
  taxRateBps: integer("tax_rate_bps").notNull(),
  accountId: text("account_id").notNull(),
});

export const settlements = ozeno.table("settlements", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  invoiceId: text("invoice_id").notNull(),
  entryId: text("entry_id").notNull(),
  settledOn: date("settled_on", { mode: "string" }).notNull(),
  amount: money("amount").notNull(),
  rate: exchangeRate("rate"),
  carryingValue: money("carrying_value"),
  cashFunctional: money("cash_functional"),
  realizedFx: money("realized_fx"),
  reversalEntryId: text("reversal_entry_id"),
  reversedOn: date("reversed_on", { mode: "string" }),
});

export const bankStatementLines = ozeno.table("bank_statement_lines", {
  tenantId: text("tenant_id").notNull(),
  companyId: text("company_id").notNull(),
  id: text("id").notNull(),
  bankAccountId: text("bank_account_id").notNull(),
  txDate: date("tx_date", { mode: "string" }).notNull(),
  amount: money("amount").notNull(),
  currency: text("currency").notNull(),
  scale: smallint("scale").notNull(),
  reference: text("reference").notNull(),
  counterparty: text("counterparty").notNull(),
  externalTxId: text("external_tx_id"),
  fingerprint: text("fingerprint").notNull(),
  reconciledEntryId: text("reconciled_entry_id"),
});
