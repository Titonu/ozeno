import type { TableRule, TableRules } from "@ozeno/kernel/db";

/**
 * How each business table appears in a proposal's preview (specs/proposals.spec.md §5). This is the one
 * list of what the comparison on approval leaves out: `ignored` tables, and the `numbers` and `ignored`
 * columns. Everything else counts, so a new column is compared without anyone adding it here.
 * Who may read a table matches the dashboard. A test fails if a table has no rule.
 */

const accounting = (key: readonly string[], rest: Partial<TableRule> = {}): TableRule => ({ module: "accounting", key, readable: ["accounting:read"], ...rest });
const crm = (key: readonly string[], rest: Partial<TableRule> = {}): TableRule => ({ module: "crm", key, readable: ["crm:read"], ...rest });
const inventory = (key: readonly string[], rest: Partial<TableRule> = {}): TableRule => ({ module: "inventory", key, readable: ["inventory:read"], ...rest });
const purchase = (key: readonly string[], rest: Partial<TableRule> = {}): TableRule => ({ module: "purchase", key, readable: ["purchase:read"], ...rest });

export const TABLE_RULES: TableRules = {
  audit_events: "ignored",
  /** Holds the last journal, invoice and order numbers given out. */
  number_counters: "ignored",

  companies: { module: "company", key: [], readable: ["accounting:read"], ignored: ["created_at"] },
  parties: { module: "contacts", key: ["id"], readable: ["crm:read", "accounting:read", "purchase:read"] },

  accounts: accounting(["id"]),
  fiscal_periods: accounting(["id"]),
  journal_entries: accounting(["id"], { numbers: ["number"], ignored: ["posted_at", "posted_by", "created_xid"] }),
  journal_lines: accounting(["entry_id", "line_no"]),
  posting_settings: accounting([]),
  exchange_rates: accounting(["id"]),
  invoices: accounting(["id"], { numbers: ["number"] }),
  invoice_lines: accounting(["invoice_id", "line_no"]),
  settlements: accounting(["invoice_id", "entry_id"]),
  bank_statement_lines: accounting(["id"]),
  inventory_settings: accounting([]),
  /** Every column is a cost, so the whole row is accounting's. */
  valuation_layers: accounting(["id"], { ignored: ["seq"] }),

  pipeline_stages: crm(["id"]),
  /** The owner is whoever saves it, so for a proposal the person who approves. */
  opportunities: crm(["id"], { ignored: ["owner_id"] }),
  stage_events: crm(["seq"], { ignored: ["seq", "occurred_at"] }),
  sales_orders: crm(["id"], { numbers: ["number"] }),
  sales_order_lines: crm(["order_id", "line_no"]),

  products: inventory(["id"], { costs: ["standard_cost"] }),
  locations: inventory(["id"]),
  warehouses: inventory(["id"]),
  stock_moves: inventory(["id"], { ignored: ["seq"] }),
  stock_reservations: inventory(["id"]),
  reorder_rules: inventory(["id"]),

  purchase_orders: purchase(["id"], { numbers: ["number"] }),
  purchase_order_lines: purchase(["order_id", "line_id"], { costs: ["unit_price"] }),
  purchase_bill_lines: purchase(["invoice_id", "line_id"]),
  purchase_settings: purchase([]),

  /** A note is on one order, invoice or bill, and its readers are those of that record. */
  record_notes: { module: "notes", key: ["id"], readable: ["crm:read", "purchase:read", "accounting:read"], ignored: ["created_at", "removed_at"] },
};
