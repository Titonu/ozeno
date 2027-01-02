import { z } from "zod";
import type { AuthorizedContext, OzenoDb, Permission } from "@ozeno/kernel/db";

/** What the reads of specs/page-loading.spec.md §3 share. */

/** Lists that people set up by hand, and the stock levels, hold this many rows at most. */
export const SHORT_LIST_LIMIT = 2000;

/** A query string holds only text. */
export const paged = {
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(8_000).optional(),
};
export const search = { search: z.string().trim().min(1).max(200).optional() };
const yesOrNo = z.enum(["true", "false"]).transform((value) => value === "true").optional();
export const isActive = { isActive: yesOrNo };
/** Any other switch that is on or off. */
export const flag = yesOrNo;
export const idOf = z.string().min(1).max(200).optional();

export interface ListRead {
  /** One of these is enough, unless `needsAll` says otherwise. */
  readonly permissions: readonly Permission[];
  readonly needsAll?: true;
  /** Filters it does not know are refused by name. */
  readonly run: (db: OzenoDb, ctx: AuthorizedContext, query: Readonly<Record<string, string | undefined>>) => Promise<{ readonly rows: readonly unknown[]; readonly nextCursor?: string; readonly total?: unknown; readonly tooLong?: boolean }>;
}

export interface RecordRead {
  readonly permissions: readonly Permission[];
  readonly run: (db: OzenoDb, ctx: AuthorizedContext, id: string) => Promise<unknown>;
}
