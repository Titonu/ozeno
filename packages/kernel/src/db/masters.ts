import { and, asc, eq } from "drizzle-orm";
import type { Party, PartyKind, SecurityContext } from "../index.js";
import { accounts, companies, fiscalPeriods, parties } from "./schema.js";
import { appendAuditRow, type Actor } from "./audit.js";
import type { OzenoDb } from "./tx.js";
import { RecordNotFoundError, WorkspaceNotFoundError } from "./errors.js";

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

export async function createAccount(db: OzenoDb, ctx: Actor, input: AccountInput): Promise<void> {
  await db.insert(accounts).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    id: input.id,
    code: input.code,
    name: input.name,
    type: input.type,
    isActive: input.isActive ?? true,
  });
  await appendAuditRow(db, ctx, { entity: "account", recordId: input.id, action: "create", payload: input });
}

export async function listAccounts(db: OzenoDb, ctx: Scope): Promise<readonly { readonly id: string; readonly code: string; readonly type: string }[]> {
  return db
    .select({ id: accounts.id, code: accounts.code, type: accounts.type })
    .from(accounts)
    .where(and(eq(accounts.tenantId, ctx.tenantId), eq(accounts.companyId, ctx.companyId)))
    .orderBy(asc(accounts.code));
}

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
  const fields = Object.entries(input).flatMap(([field, value]) => (value === undefined ? [] : [field]));
  await appendAuditRow(db, ctx, { entity: "party", recordId: input.id, action: "create", payload: { kind: input.kind, fields: fields.sort() } });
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
): Promise<readonly { readonly id: string; readonly code: string; readonly name: string; readonly type: string; readonly isActive: boolean }[]> {
  return db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type, isActive: accounts.isActive })
    .from(accounts)
    .where(and(eq(accounts.tenantId, ctx.tenantId), eq(accounts.companyId, ctx.companyId)))
    .orderBy(asc(accounts.code));
}
