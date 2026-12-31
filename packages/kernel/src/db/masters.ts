import { and, asc, eq } from "drizzle-orm";
import type { SecurityContext } from "../index.js";
import { accounts, companies, fiscalPeriods, parties } from "./schema.js";
import type { OzenoDb } from "./tx.js";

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

export function createCompany(db: OzenoDb, ctx: Scope, input: CompanyInput): Promise<void> {
  if (!CURRENCY_PATTERN.test(input.functionalCurrency)) {
    throw new Error(`Invalid functional currency "${input.functionalCurrency}"`);
  }
  return db
    .insert(companies)
    .values({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      name: input.name,
      functionalCurrency: input.functionalCurrency,
      scale: input.scale,
    })
    .then(() => undefined);
}

export async function getCompany(db: OzenoDb, ctx: Scope): Promise<{ readonly functionalCurrency: string; readonly scale: number; readonly name: string }> {
  const [row] = await db
    .select({ name: companies.name, functionalCurrency: companies.functionalCurrency, scale: companies.scale })
    .from(companies)
    .where(and(eq(companies.tenantId, ctx.tenantId), eq(companies.companyId, ctx.companyId)));
  if (row === undefined) {
    throw new Error("Company is not provisioned for this scope");
  }
  return row;
}

export function createAccount(db: OzenoDb, ctx: Scope, input: AccountInput): Promise<void> {
  return db
    .insert(accounts)
    .values({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      id: input.id,
      code: input.code,
      name: input.name,
      type: input.type,
      isActive: input.isActive ?? true,
    })
    .then(() => undefined);
}

export async function listAccounts(db: OzenoDb, ctx: Scope): Promise<readonly { readonly id: string; readonly code: string; readonly type: string }[]> {
  return db
    .select({ id: accounts.id, code: accounts.code, type: accounts.type })
    .from(accounts)
    .where(and(eq(accounts.tenantId, ctx.tenantId), eq(accounts.companyId, ctx.companyId)))
    .orderBy(asc(accounts.code));
}

export function createParty(db: OzenoDb, ctx: Scope, input: PartyInput): Promise<void> {
  return db
    .insert(parties)
    .values({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      id: input.id,
      kind: input.kind,
      name: input.name,
      email: input.email ?? null,
      phone: input.phone ?? null,
      parentPartyId: input.parentPartyId ?? null,
      isActive: input.isActive ?? true,
    })
    .then(() => undefined);
}

export function createFiscalPeriod(db: OzenoDb, ctx: Scope, input: FiscalPeriodInput): Promise<void> {
  return db
    .insert(fiscalPeriods)
    .values({
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      id: input.id,
      startDate: input.startDate,
      endDate: input.endDate,
      status: "open",
    })
    .then(() => undefined);
}

export async function closeFiscalPeriod(db: OzenoDb, ctx: Scope, periodId: string): Promise<void> {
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
    throw new Error(`Fiscal period "${periodId}" not found`);
  }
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
