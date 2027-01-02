import type { Pool, PoolClient } from "pg";
import { sqlstateOf, withCompanyTransaction } from "@ozeno/kernel/db";
import { runAssistant } from "../demo/assistant.js";
import { stepsFor } from "../demo/build.js";
import { CAST, CAST_KEYS, DEMO_COMPANY, type CastIds } from "../demo/cast.js";
import { serverDay } from "../demo/dates.js";
import { runStepsIn, type Scope } from "../demo/runner.js";
import { hashNewPassword } from "../password.js";
import { createCompanyWithMembers } from "../provision.js";
import { newSandboxCompany, SANDBOX_TENANT, sandboxEmails, sandboxPassword } from "./sandbox.js";

/**
 * The pool of the public demo site (specs/demo-site.spec.md §5): demo companies built ahead, so that no
 * visitor waits for a build and the server never holds the owner login. A short run of the admin tool
 * builds until enough are ready, then ends.
 */

export interface PoolLogins {
  /** The owner login: creates the company and its accounts, and keeps the list of sandboxes. */
  readonly owner: Pool;
  /** The application login: every record of the company is written on it, under row-level security. */
  readonly app: Pool;
}

export interface PoolOptions {
  /** How many spares to have ready. */
  readonly keep: number;
  /** The most companies that may be begun in an hour, failed ones included. */
  readonly perHour: number;
  readonly secret: Buffer;
  readonly say?: (line: string) => void;
  /** The UTC day, for tests. */
  readonly day?: () => string;
}

export type PoolResult =
  /** Enough spares are ready. */
  | { readonly outcome: "full"; readonly built: number; readonly spares: number }
  /** The hour's ceiling stopped the run. */
  | { readonly outcome: "ceiling"; readonly built: number; readonly spares: number }
  /** The UTC day ended. The reset is waiting, and what is built now would be removed by it. */
  | { readonly outcome: "day-over"; readonly built: number }
  /** Another run is building. */
  | { readonly outcome: "busy"; readonly built: 0 };

/** Three builds of one run failed, so it stopped. The cause is the last failure. */
export class PoolFailedError extends Error {
  constructor(cause: unknown) {
    super("Three demo companies could not be built, so the run stopped. Each left a company nobody can reach", { cause });
    this.name = "PoolFailedError";
  }
}

const FAILURES_TO_STOP = 3;
const CEILING = "53400";
/** One run at a time in this database. The timer on the host keeps the reset away as well. */
const RUN_LOCK = "ozeno_auth:demo_pool";

const codeOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;

const PICKS = 200;

/**
 * A new random id that does not come right after a visitor's company. Indexes keep companies in the
 * order of their ids, so the end of one company and the start of the next share a page. PostgreSQL finds
 * conflicts by page: a build right after a company that is written to without pause is cancelled over and
 * over. Only finished companies are looked at: one that stopped halfway is too small to fill a page, so
 * the company before it still reaches past it. When every place tried is taken, any id will do, and the
 * steps' own retries carry the build.
 */
async function pickCompany(owner: Pool): Promise<string> {
  for (let picks = 1; picks < PICKS; picks += 1) {
    const candidate = newSandboxCompany();
    const below = await owner.query<{ claimed: boolean }>(
      `SELECT claimed_at IS NOT NULL AS claimed FROM ozeno_auth.demo_sandboxes
        WHERE ready_at IS NOT NULL AND company_id < $1 ORDER BY company_id DESC LIMIT 1`,
      [candidate],
    );
    if (below.rows[0]?.claimed !== true) {
      return candidate;
    }
  }
  return newSandboxCompany();
}

const STEP_TRIES = 20;
const GAVE_WAY = new Set(["40001", "40P01"]);

/**
 * Fills a new company one step at a time, each in a transaction of its own, as people fill theirs.
 * `create-demo` uses one transaction for all of them. Beside visitors that does not work: PostgreSQL
 * cancels a long serializable transaction in favour of a neighbour's short ones each time, and keeps a
 * record of every write made meanwhile, until visitors' own writes fail for want of room. A build that
 * stops halfway leaves a company that is never marked ready, so nobody is given it.
 */
async function fill(app: Pool, scope: Scope, ids: CastIds, today: string): Promise<void> {
  await runStepsIn(
    async (work) => {
      for (let tries = 1; ; tries += 1) {
        try {
          return await withCompanyTransaction(app, scope, work);
        } catch (error) {
          // The step was cancelled in someone else's favour and changed nothing: run it again a little later.
          if (tries >= STEP_TRIES || !GAVE_WAY.has(sqlstateOf(error) ?? "")) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 10 * tries));
        }
      }
    },
    scope,
    ids,
    stepsFor(today),
  );
}

async function spares(owner: Pool): Promise<number> {
  return (await owner.query<{ n: number }>("SELECT ozeno_auth.demo_spares() AS n")).rows[0]!.n;
}

/**
 * Builds one sandbox and marks it ready. Answers nothing when the hour's ceiling refuses it. The row is
 * written before anything else, so a build that fails still counts toward the hour.
 */
export async function buildSandbox({ owner, app }: PoolLogins, secret: Buffer, perHour: number): Promise<string | undefined> {
  const companyId = await pickCompany(owner);
  let today: string;
  try {
    today = (await owner.query<{ day: string }>("SELECT ozeno_auth.demo_begin($1, $2)::text AS day", [companyId, perHour])).rows[0]!.day;
  } catch (error) {
    if (codeOf(error) === CEILING) {
      return undefined;
    }
    throw error;
  }
  const scope = { tenantId: SANDBOX_TENANT, companyId };
  const emails = sandboxEmails(companyId);
  const password = sandboxPassword(secret, companyId);
  // One record for the five: they share the password, as the cast of `create-demo` does.
  const record = await hashNewPassword(password);
  const created = await createCompanyWithMembers(
    owner,
    { ...scope, name: DEMO_COMPANY.name, currency: DEMO_COMPANY.currency, scale: DEMO_COMPANY.scale },
    CAST_KEYS.map((key) => ({ email: emails[key], role: CAST[key].role, record })),
  );
  const ids = Object.fromEntries(CAST_KEYS.map((key, index) => [key, created[index]!])) as CastIds;
  await fill(app, scope, ids, today);
  await runAssistant(app, scope, ids, password, today, emails.sari);
  await owner.query("SELECT ozeno_auth.demo_ready($1)", [companyId]);
  return companyId;
}

/** Builds spares until `keep` are ready, the hour's ceiling is reached, or three builds of this run failed. */
export async function runPool(logins: PoolLogins, { keep, perHour, secret, say = () => undefined, day = serverDay }: PoolOptions): Promise<PoolResult> {
  const lock: PoolClient = await logins.owner.connect();
  try {
    const held = (await lock.query<{ held: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held", [RUN_LOCK])).rows[0]!.held;
    if (!held) {
      return { outcome: "busy", built: 0 };
    }
    try {
      let built = 0;
      let failures = 0;
      const today = day();
      for (;;) {
        // Spares count for one day only, so a run that went on would start again from none.
        if (day() !== today) {
          return { outcome: "day-over", built };
        }
        const ready = await spares(logins.owner);
        if (ready >= keep) {
          return { outcome: "full", built, spares: ready };
        }
        try {
          const companyId = await buildSandbox(logins, secret, perHour);
          if (companyId === undefined) {
            return { outcome: "ceiling", built, spares: ready };
          }
          built += 1;
          say(`Built ${companyId}`);
        } catch (error) {
          failures += 1;
          say(`A build failed: ${error instanceof Error ? error.message : "unknown error"}`);
          if (failures >= FAILURES_TO_STOP) {
            throw new PoolFailedError(error);
          }
        }
      }
    } finally {
      await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [RUN_LOCK]);
    }
  } finally {
    lock.release();
  }
}
