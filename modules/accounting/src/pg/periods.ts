import { closeFiscalPeriod, createFiscalPeriod, listFiscalPeriods, RecordNotFoundError, type OzenoDb } from "@ozeno/kernel/db";
import type { Actor } from "./commands.js";
import { SubledgerError } from "./errors.js";

const MONTHS = 12;

const iso = (date: Date): string => date.toISOString().slice(0, 10);
const dayAfter = (day: string): string => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return iso(date);
};

/** Opens one period for each of the 12 months from `startDate`. Each is named after its first day. */
export async function openTwelveMonths(db: OzenoDb, ctx: Actor, startDate: string): Promise<void> {
  const first = new Date(`${startDate}T00:00:00Z`);
  for (let month = 0; month < MONTHS; month++) {
    const start = month === 0 ? startDate : iso(new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + month, 1)));
    const end = iso(new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + month + 1, 0)));
    await createFiscalPeriod(db, ctx, { id: start, startDate: start, endDate: end });
  }
}

/** The caller names the first day it expects, so a repeated request cannot open a second year. */
export async function openFiscalYear(db: OzenoDb, ctx: Actor, startDate: string): Promise<void> {
  const last = (await listFiscalPeriods(db, ctx)).at(-1);
  if (last === undefined) {
    throw new SubledgerError("This company has no periods yet. Its owner has to set it up first");
  }
  const next = dayAfter(last.endDate);
  if (startDate !== next) {
    throw new SubledgerError(`The next year starts on ${next}, not on ${startDate}. Reload the page and check the periods`);
  }
  await openTwelveMonths(db, ctx, next);
}

export async function closeOldestPeriod(db: OzenoDb, ctx: Actor, periodId: string): Promise<void> {
  const periods = await listFiscalPeriods(db, ctx);
  const period = periods.find((candidate) => candidate.id === periodId);
  if (period === undefined) {
    throw new RecordNotFoundError("Period not found");
  }
  if (period.status !== "open") {
    throw new SubledgerError("This period is already closed");
  }
  const oldest = periods.find((candidate) => candidate.status === "open");
  if (oldest !== undefined && oldest.id !== periodId) {
    throw new SubledgerError(`Close the oldest open period first. It starts on ${oldest.startDate}`);
  }
  await closeFiscalPeriod(db, ctx, periodId);
}
