import { z } from "zod";
import { withCompanyTransaction } from "@ozeno/kernel/db";
import type { Pool } from "pg";
import { baseSteps, MARKER_CONTACT } from "./base.js";
import { booksSteps } from "./books.js";
import { buyingSteps } from "./buying.js";
import type { CastIds } from "./cast.js";
import { isDemoDay } from "./dates.js";
import { contextOf, readAs, runSteps, type Scope, type Step } from "./runner.js";
import { sellingSteps } from "./selling.js";
import { stockSteps } from "./stock.js";

/**
 * Each chapter is one part of the business, told as dated steps (specs/demo-company.spec.md §4). A
 * chapter needs the ones named with it: nothing is sold before it was bought.
 */
export const CHAPTERS = {
  base: { steps: baseSteps, needs: [] },
  buying: { steps: buyingSteps, needs: ["base"] },
  stock: { steps: stockSteps, needs: ["base", "buying"] },
  selling: { steps: sellingSteps, needs: ["base", "buying"] },
  books: { steps: booksSteps, needs: ["base", "buying", "selling"] },
  // The assistant's proposals are not steps of the people's transaction: `assistant.ts` makes them afterwards.
  assistant: { steps: () => [], needs: ["base", "buying", "stock", "selling", "books"] },
} as const satisfies Readonly<Record<string, { readonly steps: (today: string) => readonly Step[]; readonly needs: readonly string[] }>>;
export type Chapter = keyof typeof CHAPTERS;
export const CHAPTER_NAMES = Object.keys(CHAPTERS) as readonly Chapter[];

/** True when the Assistant chapter is among the chosen ones. Left out, it is. */
export const wantsAssistant = (chosen: readonly Chapter[] = CHAPTER_NAMES): boolean => chosen.includes("assistant");

/** The steps of the chosen chapters and of those they need, in chapter order. Left out, every chapter. */
export function stepsFor(today: string, chosen: readonly Chapter[] = CHAPTER_NAMES): readonly Step[] {
  const wanted = new Set<Chapter>(chosen.flatMap((name) => [name, ...CHAPTERS[name].needs]));
  return CHAPTER_NAMES.filter((name) => wanted.has(name)).flatMap((name) => CHAPTERS[name].steps(today));
}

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
  /** Left out, every chapter. The chapters a chosen one needs are built with it. */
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
  return buildSteps(pool, scope, ids, stepsFor(options.today, options.chapters));
}
