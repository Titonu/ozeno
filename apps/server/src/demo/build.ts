import { z } from "zod";
import { withCompanyTransaction } from "@ozeno/kernel/db";
import type { Pool } from "pg";
import { baseSteps, MARKER_CONTACT } from "./base.js";
import type { CastIds } from "./cast.js";
import { isDemoDay } from "./dates.js";
import { contextOf, readAs, runSteps, type Scope, type Step } from "./runner.js";

/** Each chapter is one part of the business, told as dated steps (specs/demo-company.spec.md §4). */
export const CHAPTERS = { base: baseSteps } as const satisfies Readonly<Record<string, (today: string) => readonly Step[]>>;
export type Chapter = keyof typeof CHAPTERS;
export const CHAPTER_NAMES = Object.keys(CHAPTERS) as readonly Chapter[];

export type BuildResult = "built" | "already-present";

/** The company holds something that is not the demo, so the build leaves it alone. */
export class DemoRefusedError extends Error {
  constructor() {
    super("This company already holds records that are not the demo, so nothing was changed. Use a company that does not exist yet");
    this.name = "DemoRefusedError";
  }
}

const rowsOf = z.object({ rows: z.array(z.object({ id: z.string() })), nextCursor: z.string().optional() });

export interface BuildOptions {
  /** The day every date is counted from, as YYYY-MM-DD. */
  readonly today: string;
  /** Left out, every chapter. The base chapter is always built. */
  readonly chapters?: readonly Chapter[];
}

/**
 * Runs the steps taken by people in a company that exists and is empty, on the application login and
 * under row-level security. They are one transaction: a failure leaves the company empty (§3.7). A
 * company that already holds the demo is left as it is, and one that holds anything else is refused.
 */
export async function buildSteps(pool: Pool, scope: Scope, ids: CastIds, steps: readonly Step[]): Promise<BuildResult> {
  return withCompanyTransaction(pool, scope, async (db) => {
    // The owner may read everything, so she is the one who looks.
    const read = readAs(db, contextOf(scope, ids, "sari"), "sari");
    // By its id, whatever it is called now: people may rename a contact.
    let cursor: string | undefined;
    let contacts = 0;
    do {
      const page = rowsOf.parse(await read("contact.list", { limit: 100, ...(cursor === undefined ? {} : { cursor }) }));
      if (page.rows.some((row) => row.id === MARKER_CONTACT.id)) {
        return "already-present";
      }
      contacts += page.rows.length;
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    if (contacts > 0) {
      throw new DemoRefusedError();
    }
    for (const list of ["accounting.account.list", "accounting.period.list", "inventory.product.list"]) {
      if (rowsOf.parse(await read(list, { limit: 1 })).rows.length > 0) {
        throw new DemoRefusedError();
      }
    }
    await runSteps(db, scope, ids, steps);
    return "built";
  });
}

/** Builds PT Kayu Raya for a day. Running it again changes nothing. */
export async function buildDemo(pool: Pool, scope: Scope, ids: CastIds, options: BuildOptions): Promise<BuildResult> {
  if (!isDemoDay(options.today)) {
    throw new Error("Give today as YYYY-MM-DD, from 2000-05-01 to 2099-12-31");
  }
  const chapters = new Set<Chapter>(["base", ...(options.chapters ?? CHAPTER_NAMES)]);
  return buildSteps(pool, scope, ids, CHAPTER_NAMES.filter((name) => chapters.has(name)).flatMap((name) => CHAPTERS[name](options.today)));
}
