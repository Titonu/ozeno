/**
 * @ozeno/kernel/db schema — mirrors migrations/*.sql (the SQL files are the migration source).
 * Constraints, triggers, RLS and grants live in SQL; this file only describes columns for queries.
 */

import {
  bigint,
  boolean,
  customType,
  date,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { RecordedChange } from "./changes.js";

export const ozeno = pgSchema("ozeno");

const xid8 = customType<{ data: string; driverData: string }>({ dataType: () => "xid8" });

const money = (name: string) => numeric(name, { precision: 20, scale: 6, mode: "string" });
const exchangeRate = (name: string) => numeric(name, { precision: 30, scale: 12, mode: "string" });
const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const companies = ozeno.table(
  "companies",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    name: text("name").notNull(),
    functionalCurrency: text("functional_currency").notNull(),
    scale: smallint("scale").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId] })],
);

export const parties = ozeno.table(
  "parties",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    id: text("id").notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    email: text("email"),
    phone: text("phone"),
    parentPartyId: text("parent_party_id"),
    isActive: boolean("is_active").notNull().default(true),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.id] })],
);

export const accounts = ozeno.table(
  "accounts",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    id: text("id").notNull(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    type: text("type").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    /** It holds money: a bank or cash account. */
    isCash: boolean("is_cash").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.id] })],
);

export const fiscalPeriods = ozeno.table(
  "fiscal_periods",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    id: text("id").notNull(),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    status: text("status").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.id] })],
);

export const numberCounters = ozeno.table(
  "number_counters",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    series: text("series").notNull(),
    lastValue: bigint("last_value", { mode: "bigint" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.series] })],
);

export const journalEntries = ozeno.table(
  "journal_entries",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    id: text("id").notNull(),
    number: bigint("number", { mode: "bigint" }).notNull(),
    entryDate: date("entry_date", { mode: "string" }).notNull(),
    postedAt: timestamptz("posted_at").notNull(),
    postedBy: text("posted_by").notNull(),
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    reversalOfId: text("reversal_of_id"),
    memo: text("memo"),
    createdXid: xid8("created_xid").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.id] })],
);

export const journalLines = ozeno.table(
  "journal_lines",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    entryId: text("entry_id").notNull(),
    lineNo: integer("line_no").notNull(),
    accountId: text("account_id").notNull(),
    partyId: text("party_id"),
    debit: money("debit").notNull(),
    credit: money("credit").notNull(),
    currency: text("currency").notNull(),
    amountCurrency: money("amount_currency").notNull(),
    fxRate: exchangeRate("fx_rate").notNull(),
    memo: text("memo"),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.entryId, t.lineNo] })],
);

export const auditEvents = ozeno.table(
  "audit_events",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    seq: bigint("seq", { mode: "bigint" }).notNull(),
    entity: text("entity").notNull(),
    recordId: text("record_id").notNull(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    payloadHash: text("payload_hash").notNull(),
    prevHash: text("prev_hash").notNull(),
    hash: text("hash").notNull(),
    createdAt: text("created_at").notNull(),
    format: smallint("format").notNull(),
    actorType: text("actor_type"),
    agentId: text("agent_id"),
    payload: text("payload"),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.seq] })],
);

export const proposals = ozeno.table(
  "proposals",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    id: text("id").notNull(),
    agentId: text("agent_id").notNull(),
    agentName: text("agent_name").notNull(),
    action: text("action").notNull(),
    input: text("input").notNull(),
    reason: text("reason"),
    subject: text("subject"),
    idempotencyKey: text("idempotency_key"),
    status: text("status").notNull().default("pending"),
    decidedBy: text("decided_by"),
    decidedAt: timestamptz("decided_at"),
    decisionReason: text("decision_reason"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull().default(sql`now() + interval '7 days'`),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.id] })],
);

export const proposalPreviews = ozeno.table(
  "proposal_previews",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    proposalId: text("proposal_id").notNull(),
    version: integer("version").notNull(),
    changes: jsonb("changes").$type<readonly RecordedChange[]>().notNull(),
    hash: text("hash").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.proposalId, t.version] })],
);

export const proposalSubjects = ozeno.table(
  "proposal_subjects",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    proposalId: text("proposal_id").notNull(),
    entity: text("entity").notNull(),
    recordId: text("record_id").notNull(),
    step: text("step").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.proposalId, t.entity, t.recordId] })],
);

export const recordNotes = ozeno.table(
  "record_notes",
  {
    tenantId: text("tenant_id").notNull(),
    companyId: text("company_id").notNull(),
    id: text("id").notNull(),
    entity: text("entity").notNull(),
    recordId: text("record_id").notNull(),
    authorId: text("author_id").notNull(),
    /** Null once the note is removed. */
    body: text("body"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    removedAt: timestamptz("removed_at"),
    removedBy: text("removed_by"),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.companyId, t.id] })],
);
