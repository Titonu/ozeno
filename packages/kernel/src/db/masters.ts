import { and, asc, eq, inArray } from "drizzle-orm";
import type { Party, PartyKind, SecurityContext } from "../index.js";
import { accounts, companies, fiscalPeriods, parties } from "./schema.js";
import { appendAuditRow, type Actor } from "./audit.js";
import type { OzenoDb } from "./tx.js";
import { FieldConflictError, InactiveRecordError, RecordNotFoundError, WorkspaceNotFoundError } from "./errors.js";
import { defineKind, type RecordKind } from "./kinds.js";

type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

const CURRENCY_PATTERN = /^[A-Z]{3}$/;

export interface CompanyInput {
  readonly name: string;
  readonly functionalCurrency: string;
  readonly scale: number;
}

export interface AccountInput {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly type: "asset" | "liability" | "equity" | "revenue" | "expense";
  readonly isActive?: boolean;
  /** It holds money. Only an asset account can. */
  readonly isCash?: boolean | undefined;
}

export interface PartyInput {
  readonly id: string;
  readonly kind: "person" | "organization";
  readonly name: string;
  readonly email?: string;
  readonly phone?: string;
  readonly parentPartyId?: string;
  readonly isActive?: boolean;
}

export interface FiscalPeriodInput {
  readonly id: string;
  readonly startDate: string;
  readonly endDate: string;
}

export async function createCompany(db: OzenoDb, ctx: Actor, input: CompanyInput): Promise<void> {
  if (!CURRENCY_PATTERN.test(input.functionalCurrency)) {
    throw new Error(`Invalid functional currency "${input.functionalCurrency}"`);
  }
  await db.insert(companies).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    name: input.name,
    functionalCurrency: input.functionalCurrency,
    scale: input.scale,
  });
  await appendAuditRow(db, ctx, { entity: "company", recordId: ctx.companyId, action: "create", payload: input });
}

export async function getCompany(db: OzenoDb, ctx: Scope): Promise<{ readonly functionalCurrency: string; readonly scale: number; readonly name: string }> {
  const [row] = await db
    .select({ name: companies.name, functionalCurrency: companies.functionalCurrency, scale: companies.scale })
    .from(companies)
    .where(and(eq(companies.tenantId, ctx.tenantId), eq(companies.companyId, ctx.companyId)));
  if (row === undefined) {
    throw new WorkspaceNotFoundError();
  }
  return row;
}

async function requireFreeCode(db: OzenoDb, ctx: Scope, code: string, accountId: string): Promise<void> {
  const [taken] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.tenantId, ctx.tenantId), eq(accounts.companyId, ctx.companyId), eq(accounts.code, code)));
  if (taken !== undefined && taken.id !== accountId) {
    throw new FieldConflictError("code", `Another account already has the code "${code}"`);
  }
}

function requireAsset(type: string): void {
  if (type !== "asset") {
    throw new FieldConflictError("isCash", "Only an asset account can be a bank or cash account");
  }
}

export async function createAccount(db: OzenoDb, ctx: Actor, input: AccountInput): Promise<void> {
  if (input.isCash === true) {
    requireAsset(input.type);
  }
  await requireFreeCode(db, ctx, input.code, input.id);
  await db.insert(accounts).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: input.id,
    code: input.code,
    name: input.name,
    type: input.type,
    isActive: input.isActive ?? true,
    isCash: input.isCash ?? false,
  });
  await appendAuditRow(db, ctx, { entity: "account", recordId: input.id, action: "create", payload: input });
}

export interface AccountChanges {
  readonly code?: string | undefined;
  readonly name?: string | undefined;
  readonly isActive?: boolean | undefined;
  readonly isCash?: boolean | undefined;
}

/** An account's type never changes: its past entries were reported under it. */
export async function updateAccount(db: OzenoDb, ctx: Actor, id: string, changes: AccountChanges): Promise<void> {
  if (changes.code !== undefined) {
    await requireFreeCode(db, ctx, changes.code, id);
  }
  if (changes.isCash === true) {
    const [account] = await db.select({ type: accounts.type }).from(accounts).where(and(eq(accounts.tenantId, ctx.tenantId), eq(accounts.companyId, ctx.companyId), eq(accounts.id, id)));
    requireAsset(account?.type ?? "asset");
  }
  const updated = await db
    .update(accounts)
    .set(changes)
    .where(and(eq(accounts.tenantId, ctx.tenantId), eq(accounts.companyId, ctx.companyId), eq(accounts.id, id)))
    .returning({ id: accounts.id });
  if (updated.length !== 1) {
    throw new RecordNotFoundError("Account not found");
  }
  await appendAuditRow(db, ctx, { entity: "account", recordId: id, action: "update", payload: changes });
}

/** For new documents only: payments and reversals of earlier ones still work. */
export async function requireActiveAccounts(db: OzenoDb, ctx: Scope, ids: readonly string[]): Promise<void> {
  const [inactive] = await db
    .select({ code: accounts.code, name: accounts.name })
    .from(accounts)
    .where(and(eq(accounts.tenantId, ctx.tenantId), eq(accounts.companyId, ctx.companyId), inArray(accounts.id, [...ids]), eq(accounts.isActive, false)))
    .limit(1);
  if (inactive !== undefined) {
    throw new InactiveRecordError("account", `${inactive.code} ${inactive.name}`);
  }
}

export async function listAccounts(db: OzenoDb, ctx: Scope): Promise<readonly { readonly id: string; readonly code: string; readonly type: string }[]> {
  return db
    .select({ id: accounts.id, code: accounts.code, type: accounts.type })
    .from(accounts)
    .where(and(eq(accounts.tenantId, ctx.tenantId), eq(accounts.companyId, ctx.companyId)))
    .orderBy(asc(accounts.code));
}

/**
 * A contact, declared once (specs/declared-records.spec.md §2). Sales and purchasing each have their own
 * actions because their permissions differ.
 */
export const CONTACT_KIND = defineKind({
  key: "contact",
  label: "Contact",
  plural: "Contacts",
  entity: "party",
  module: "contacts",
  table: "parties",
  actions: [
    { create: { name: "crm.contact.create", permissions: ["crm:write"] }, update: { name: "crm.contact.update", permissions: ["crm:write"] } },
    { create: { name: "purchase.contact.create", permissions: ["purchase:write"] }, update: { name: "purchase.contact.update", permissions: ["purchase:write"] } },
  ],
  readable: ["crm:read", "accounting:read", "purchase:read"],
  id: { input: "contactId", from: "contact.list" },
  title: "name",
  fields: [
    {
      key: "kind",
      column: "kind",
      label: "Type",
      describe: "Whether the contact is a person or a company.",
      type: "choice",
      options: [
        { value: "person", word: "Person" },
        { value: "organization", word: "Company" },
      ],
      onCreate: { rule: "required", start: "organization" },
      onUpdate: { rule: "never" },
      agentMaySend: true,
    },
    {
      key: "name",
      column: "name",
      label: "Name",
      describe: "The name people see.",
      type: "text",
      max: 200,
      onCreate: { rule: "required" },
      onUpdate: { rule: "optional" },
      personal: true,
      // The approver must see whom a proposal adds, so a name is the one personal detail an agent may send.
      agentMaySend: true,
    },
    {
      key: "email",
      column: "email",
      label: "Email",
      describe: "Email address.",
      type: "email",
      max: 254,
      onCreate: { rule: "optional" },
      onUpdate: { rule: "optional", nullClears: true },
      personal: true,
      agentMaySend: false,
    },
    {
      key: "phone",
      column: "phone",
      label: "Phone",
      describe: "Phone number.",
      type: "phone",
      max: 40,
      onCreate: { rule: "optional" },
      onUpdate: { rule: "optional", nullClears: true },
      personal: true,
      agentMaySend: false,
    },
    {
      key: "isActive",
      column: "is_active",
      label: "Status",
      hint: "An inactive contact cannot be used on new documents.",
      describe: "False takes it out of use without deleting it. True brings it back.",
      type: "yes_no",
      words: { yes: "Active", no: "Inactive" },
      onCreate: { rule: "never" },
      onUpdate: { rule: "optional" },
      agentMaySend: true,
    },
  ],
  unset: ["parent_party_id"],
} as const satisfies RecordKind);

export async function createParty(db: OzenoDb, ctx: Actor, input: PartyInput): Promise<void> {
  await db.insert(parties).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: input.id,
    kind: input.kind,
    name: input.name,
    email: input.email ?? null,
    phone: input.phone ?? null,
    parentPartyId: input.parentPartyId ?? null,
    isActive: input.isActive ?? true,
  });
  // The log can never be edited, so it names the fields that were set and not the contact's details.
  await appendAuditRow(db, ctx, { entity: "party", recordId: input.id, action: "create", payload: { kind: input.kind, fields: setFields(input) } });
}

function setFields(values: object): readonly string[] {
  return Object.entries(values)
    .flatMap(([field, value]) => (value === undefined ? [] : [field]))
    .sort();
}

export interface PartyChanges {
  readonly name?: string | undefined;
  /** `null` removes the value. */
  readonly email?: string | null | undefined;
  readonly phone?: string | null | undefined;
  readonly isActive?: boolean | undefined;
}

export async function updateParty(db: OzenoDb, ctx: Actor, id: string, changes: PartyChanges): Promise<void> {
  const updated = await db
    .update(parties)
    .set(changes)
    .where(and(eq(parties.tenantId, ctx.tenantId), eq(parties.companyId, ctx.companyId), eq(parties.id, id)))
    .returning({ id: parties.id });
  if (updated.length !== 1) {
    throw new RecordNotFoundError("Contact not found");
  }
  await appendAuditRow(db, ctx, { entity: "party", recordId: id, action: "update", payload: { fields: setFields(changes) } });
}

/** For new documents only: payments and reversals of earlier ones still work. */
export async function requireActiveParty(db: OzenoDb, ctx: Scope, id: string): Promise<void> {
  const [row] = await db
    .select({ name: parties.name, isActive: parties.isActive })
    .from(parties)
    .where(and(eq(parties.tenantId, ctx.tenantId), eq(parties.companyId, ctx.companyId), eq(parties.id, id)));
  // An unknown id is refused by the document's foreign key.
  if (row?.isActive === false) {
    throw new InactiveRecordError("contact", row.name);
  }
}

export async function createFiscalPeriod(db: OzenoDb, ctx: Actor, input: FiscalPeriodInput): Promise<void> {
  await db.insert(fiscalPeriods).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: input.id,
    startDate: input.startDate,
    endDate: input.endDate,
    status: "open",
  });
  await appendAuditRow(db, ctx, { entity: "fiscal_period", recordId: input.id, action: "open", payload: input });
}

export async function closeFiscalPeriod(db: OzenoDb, ctx: Actor, periodId: string): Promise<void> {
  const closed = await db
    .update(fiscalPeriods)
    .set({ status: "closed" })
    .where(
      and(
        eq(fiscalPeriods.tenantId, ctx.tenantId),
        eq(fiscalPeriods.companyId, ctx.companyId),
        eq(fiscalPeriods.id, periodId),
      ),
    )
    .returning({ id: fiscalPeriods.id });
  if (closed.length !== 1) {
    throw new RecordNotFoundError(`Fiscal period "${periodId}" not found`);
  }
  await appendAuditRow(db, ctx, { entity: "fiscal_period", recordId: periodId, action: "close", payload: {} });
}

export async function listFiscalPeriods(db: OzenoDb, ctx: Scope): Promise<readonly { readonly id: string; readonly startDate: string; readonly endDate: string; readonly status: string }[]> {
  return db
    .select({
      id: fiscalPeriods.id,
      startDate: fiscalPeriods.startDate,
      endDate: fiscalPeriods.endDate,
      status: fiscalPeriods.status,
    })
    .from(fiscalPeriods)
    .where(and(eq(fiscalPeriods.tenantId, ctx.tenantId), eq(fiscalPeriods.companyId, ctx.companyId)))
    .orderBy(asc(fiscalPeriods.startDate));
}

export async function loadParties(db: OzenoDb, ctx: Scope): Promise<readonly Party[]> {
  const rows = await db
    .select()
    .from(parties)
    .where(and(eq(parties.tenantId, ctx.tenantId), eq(parties.companyId, ctx.companyId)))
    .orderBy(asc(parties.id));
  return rows.map((row) => ({
    id: row.id,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    kind: row.kind as PartyKind,
    name: row.name,
    ...(row.email === null ? {} : { email: row.email }),
    ...(row.phone === null ? {} : { phone: row.phone }),
    ...(row.parentPartyId === null ? {} : { parentPartyId: row.parentPartyId }),
    isActive: row.isActive,
  }));
}

export async function loadAccounts(
  db: OzenoDb,
  ctx: Scope,
): Promise<readonly { readonly id: string; readonly code: string; readonly name: string; readonly type: string; readonly isActive: boolean; readonly isCash: boolean }[]> {
  return db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type, isActive: accounts.isActive, isCash: accounts.isCash })
    .from(accounts)
    .where(and(eq(accounts.tenantId, ctx.tenantId), eq(accounts.companyId, ctx.companyId)))
    .orderBy(asc(accounts.code));
}
