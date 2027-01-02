/** Calendar days as YYYY-MM-DD, counted in UTC. Every date of the demo is counted from "today" (§5). */

const DAY_MS = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** How far back the demo company's history goes. */
export const HISTORY_DAYS = 120;

export function isDay(value: string): boolean {
  if (!ISO_DAY.test(value)) {
    return false;
  }
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function daysBefore(today: string, days: number): string {
  return new Date(Date.parse(`${today}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
}

export const yearOf = (day: string): number => Number(day.slice(0, 4));

/** A day the demo can be built for: setup opens fiscal years from 2000 to 2099 only, and the history starts earlier. */
export function isDemoDay(today: string): boolean {
  return isDay(today) && yearOf(daysBefore(today, HISTORY_DAYS)) >= 2000 && yearOf(today) <= 2099;
}

/** The server's date, as the brief uses it. */
export const serverDay = (): string => new Date().toISOString().slice(0, 10);
