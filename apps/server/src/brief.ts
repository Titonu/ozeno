import { buildBrief, type DailyBrief } from "@ozeno/pulse";
import { readBriefTotals } from "@ozeno/pulse/pg";
import { isValidIsoCalendarDate } from "@ozeno/kernel";
import type { AuthorizedContext, OzenoDb, Permission } from "@ozeno/kernel/db";
import { z } from "zod";

/** The daily brief (specs/pulse-slice2.spec.md §6). Each figure checks its own permission when it is read. */

/** Any one of these gives a brief, holding only what the reader may see. */
export const BRIEF_PERMISSIONS: readonly Permission[] = ["crm:read", "accounting:read", "inventory:read", "purchase:read"];

const DAY_MS = 86_400_000;

/** Today on the server, in UTC. Agents get this one, as in `company.get`. */
export const serverToday = (): string => new Date().toISOString().slice(0, 10);

/**
 * The reader's own date. It is at most a day away from the server's in any time zone. Any other day is
 * refused, because stock value, deals and orders are only known as they are now.
 */
export const briefQuery = z
  .object({
    today: z
      .string()
      .refine(isValidIsoCalendarDate, "Give a date as YYYY-MM-DD")
      .refine((day) => !isValidIsoCalendarDate(day) || Math.abs(Date.parse(day) - Date.parse(serverToday())) <= DAY_MS, "This is not today's date. Check the clock of this device"),
  })
  .strict();

export async function readBrief(db: OzenoDb, ctx: AuthorizedContext, today: string): Promise<DailyBrief> {
  return buildBrief(await readBriefTotals(db, ctx, today));
}
