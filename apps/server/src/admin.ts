import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import process, { env, stderr, stdin, stdout } from "node:process";
import type { Pool, PoolClient } from "pg";
import { auditHead, companiesToAudit, refreshStatistics, verifyAudit } from "@ozeno/kernel/db";
import { AuditFileError, auditLine, readAuditFile } from "./audit-file.js";
import { assistantComplete, DemoAssistantGoneError, DemoNotReadyError, DemoSignInError, runAssistant } from "./demo/assistant.js";
import { buildDemo, CHAPTER_NAMES, DemoRefusedError, wantsAssistant, type Chapter } from "./demo/build.js";
import { CAST, CAST_KEYS, DEMO_COMPANY, type CastIds, type CastKey } from "./demo/cast.js";
import { isDemoDay, serverDay } from "./demo/dates.js";
import { assertNewPassword, hashNewPassword } from "./password.js";
import { bypassesRowSecurity, openPool } from "./pool.js";
import { companyMembers, createCompanyWithMembers, lookupUser } from "./provision.js";
import { PoolFailedError, runPool } from "./site/pool.js";
import { DemoSecretError, parseDemoSecret } from "./site/sandbox.js";

/**
 * Owner-side administration. Runs with DATABASE_OWNER_URL; the application login cannot reach these
 * operations. Only `create-demo` and `demo-pool` also take DATABASE_URL, to fill a demo company as the application does. Passwords are read from a terminal with echo off, or from the first line of
 * piped stdin. They are never accepted as arguments.
 */

const USAGE = `Usage:
  admin create-company --tenant <id> --company <id> --name <text> --currency <ISO> --scale <0-6> --email <owner email>
  admin reset-password --email <email>
  admin reset-push
  admin prune-events
  admin security-events [--email <email>] [--limit <rows, default 100>]
  admin refusal-counts
  admin audit-head
  admin verify-audit [--tenant <id>] [--company <id>] [--expect <file kept from audit-head, or - for stdin>]
  admin create-demo [--tenant <id>] [--company <id>] [--today <YYYY-MM-DD>] [--chapters <names, comma separated>]
  admin demo-pool [--keep <spares, default 20>] [--per-hour <builds, default 60>]

Set DATABASE_OWNER_URL. create-demo and demo-pool also need DATABASE_URL, the application login.
demo-pool is for the public demo site only, and needs OZENO_DEMO_SECRET.
A password is prompted for, or piped on stdin (first line).`;

function fail(message: string): never {
  stderr.write(`${message}\n`);
  process.exit(1);
}

/** Reads one line from the terminal with echo off, handling backspace and Ctrl-C. */
function promptHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener("data", onData);
          stderr.write("\n");
          resolve(value);
          return;
        }
        if (char === "\u0003") {
          stdin.setRawMode(false);
          stdin.removeListener("data", onData);
          reject(new Error("Cancelled"));
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
        } else {
          value += char;
        }
      }
    };
    stdin.on("data", onData);
  });
}

/** Reads all of piped stdin and returns its first line. */
async function readPipedLine(): Promise<string> {
  const chunks: string[] = [];
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) {
    chunks.push(String(chunk));
    if (chunks.join("").includes("\n")) {
      break;
    }
  }
  const first = chunks.join("").split("\n")[0] ?? "";
  return first.endsWith("\r") ? first.slice(0, -1) : first;
}

async function readPassword(prompt = "Password: "): Promise<string> {
  const value = stdin.isTTY ? await promptHidden(prompt) : await readPipedLine();
  assertNewPassword(value);
  return value;
}

async function createCompanyCommand(client: Pool, values: Record<string, string | undefined>): Promise<void> {
  const tenantId = values["tenant"];
  const companyId = values["company"];
  const name = values["name"];
  const currency = values["currency"];
  const scale = Number(values["scale"]);
  const email = values["email"]?.trim().toLowerCase();
  if (!tenantId || !companyId || !name || !currency || !email || !Number.isInteger(scale)) {
    fail(USAGE);
  }
  const existing = await lookupUser(client, email);
  const password = existing === undefined ? await readPassword() : undefined;
  const record = password === undefined ? undefined : await hashNewPassword(password);
  await createCompanyWithMembers(client, { tenantId, companyId, name, currency, scale }, [{ email, role: "owner", record }]);
  stdout.write(`Created company ${tenantId}/${companyId} with owner ${email}${existing ? " (existing account, password unchanged)" : ""}\n`);
}

async function resetPasswordCommand(client: Pool, values: Record<string, string | undefined>): Promise<void> {
  const email = values["email"]?.trim().toLowerCase();
  if (!email) {
    fail(USAGE);
  }
  const user = await lookupUser(client, email);
  if (user === undefined) {
    fail("No account with that email");
  }
  const record = await hashNewPassword(await readPassword());
  const pgClient: PoolClient = await client.connect();
  try {
    await pgClient.query("BEGIN");
    await pgClient.query(
      "UPDATE ozeno_auth.users SET password_salt = $2, password_params = $3, password_digest = sha256($4) WHERE id = $1",
      [user.id, record.salt, record.params, record.key],
    );
    await pgClient.query("DELETE FROM ozeno_auth.sessions WHERE user_id = $1", [user.id]);
    await pgClient.query("DELETE FROM ozeno_auth.password_resets WHERE user_id = $1", [user.id]);
    await pgClient.query("DELETE FROM ozeno_auth.push_subscriptions WHERE user_id = $1", [user.id]);
    await pgClient.query("DELETE FROM ozeno_auth.login_failures WHERE email_hash = ozeno_auth.wait_key($1)", [email]);
    // The member finds this on their account page.
    await pgClient.query("SELECT ozeno_auth.log_account_event('password_reset_admin', $1, true)", [user.id]);
    await pgClient.query("COMMIT");
  } catch (error) {
    await pgClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    pgClient.release();
  }
  stdout.write(`Password reset for ${email}; its sessions were revoked\n`);
}

/** For a key that may have leaked. The server makes a new one when it next needs it, and every device has to be turned on again. */
async function resetPushCommand(client: Pool): Promise<void> {
  // One statement, so that neither goes without the other.
  const removed = await client.query<{ devices: number }>(
    `WITH devices AS (DELETE FROM ozeno_auth.push_subscriptions RETURNING 1), keys AS (DELETE FROM ozeno_auth.push_keys)
     SELECT count(*)::int AS devices FROM devices`,
  );
  stdout.write(`Removed the key for notifications and ${removed.rows[0]?.devices ?? 0} subscriptions. People turn notifications on again in Ozeno\n`);
}

/** Security events are kept for 400 days. The database refuses to delete a younger one. */
async function pruneEventsCommand(client: Pool): Promise<void> {
  const removed = await client.query("DELETE FROM ozeno_auth.auth_events WHERE at <= now() - interval '400 days'");
  stdout.write(`Removed ${removed.rowCount ?? 0} security events older than 400 days\n`);
}

/** One JSON line per event, newest first, those of no company included: an owner does not see these in the app. */
async function securityEventsCommand(client: Pool, values: Record<string, string | undefined>): Promise<void> {
  const limit = wholeNumber(values["limit"], 100, 9_999);
  if (limit === undefined) {
    fail("Give --limit as a number from 1 to 9999");
  }
  const events = await client.query<{ line: string }>(
    "SELECT to_jsonb(e)::text AS line FROM ozeno_auth.auth_events e WHERE $1::text IS NULL OR e.email = $1 ORDER BY e.seq DESC LIMIT $2",
    [values["email"]?.trim().toLowerCase() ?? null, limit],
  );
  events.rows.forEach(({ line }) => stdout.write(`${line}\n`));
}

/** One JSON line per kind, address and hour, newest first. '*' stands for every address past the first 1,000. */
async function refusalCountsCommand(client: Pool): Promise<void> {
  const counts = await client.query<{ line: string }>("SELECT to_jsonb(r)::text AS line FROM ozeno_auth.refusal_counts r ORDER BY r.hour DESC, r.count DESC, r.kind, r.address LIMIT 9999");
  counts.rows.forEach(({ line }) => stdout.write(`${line}\n`));
}

/** The latest event of every company, to be kept somewhere else. */
async function auditHeadCommand(owner: Pool): Promise<void> {
  // Written at once at the end: a run that fails half-way must not leave a file that looks whole.
  const lines: string[] = [];
  for (const company of await companiesToAudit(owner)) {
    lines.push(`${auditLine(await auditHead(owner, company))}\n`);
  }
  stdout.write(lines.join(""));
}

async function readKept(path: string): Promise<string> {
  if (path !== "-") {
    return readFile(path, "utf8");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Stops at the first company whose events do not hold. With `--expect`, also when a kept event is gone or is another one. */
async function verifyAuditCommand(owner: Pool, values: Record<string, string | undefined>): Promise<void> {
  const { tenant, company, expect } = values;
  const asked = (one: { readonly tenantId: string; readonly companyId: string }) =>
    (tenant === undefined || one.tenantId === tenant) && (company === undefined || one.companyId === company);
  // For people to read. Ids may hold a slash, so it does not tell two companies apart.
  const nameOf = (one: { readonly tenantId: string; readonly companyId: string }) => `${one.tenantId}/${one.companyId}`;
  const same = (one: { readonly tenantId: string; readonly companyId: string }, other: typeof one) => one.tenantId === other.tenantId && one.companyId === other.companyId;

  let kept: ReturnType<typeof readAuditFile> | undefined;
  try {
    kept = expect === undefined ? undefined : readAuditFile(await readKept(expect)).filter(asked);
  } catch (error) {
    fail(error instanceof AuditFileError ? error.message : "The kept file could not be read");
  }
  const companies = (await companiesToAudit(owner)).filter(asked);
  const gone = kept?.find((head) => !companies.some((one) => same(one, head)));
  if (gone !== undefined) {
    fail(`${nameOf(gone)}: the kept file names this company, and the database does not have it`);
  }
  if (companies.length === 0) {
    fail("There is no such company, so nothing was checked");
  }
  if (kept?.length === 0) {
    fail("The kept file does not name this company, so there is nothing to compare with");
  }
  for (const one of companies) {
    const head = kept?.find((candidate) => same(candidate, one));
    const verdict = await verifyAudit(owner, one, head);
    if (!verdict.holds) {
      fail(
        verdict.reason === "broken"
          ? `${nameOf(one)}: the audit log is broken at event ${verdict.event}. It was changed, removed or put in another place`
          : `${nameOf(one)}: event ${verdict.event} is not the one in the kept file. The audit log was rewritten or cut short after the file was made`,
      );
    }
    const compared = kept === undefined ? "" : head === undefined ? ". The kept file does not name this company" : `, and event ${head.seq} is the one in the kept file`;
    stdout.write(`${nameOf(one)}: ${verdict.events} ${verdict.events === 1 ? "event holds" : "events hold"}${compared}\n`);
  }
}

/** PT Kayu Raya (specs/demo-company.spec.md). The owner login creates the company and the cast; the rest runs on the application login. */
async function createDemoCommand(owner: Pool, values: Record<string, string | undefined>): Promise<void> {
  const appUrl = env["DATABASE_URL"]?.trim();
  if (appUrl === undefined || appUrl.length === 0) {
    fail("DATABASE_URL is required: the demo's records are written on the application login");
  }
  const scope = { tenantId: values["tenant"] ?? DEMO_COMPANY.tenantId, companyId: values["company"] ?? DEMO_COMPANY.companyId };
  const today = values["today"] ?? serverDay();
  if (!isDemoDay(today)) {
    fail("Give --today as YYYY-MM-DD, from 2000-05-01 to 2099-12-31");
  }
  const chapters = values["chapters"]?.split(",").map((name) => name.trim());
  const unknown = chapters?.find((name) => !(CHAPTER_NAMES as readonly string[]).includes(name));
  if (unknown !== undefined) {
    fail(`No chapter is called "${unknown}". The chapters are: ${CHAPTER_NAMES.join(", ")}`);
  }

  // Checked before anything is created: a company cannot be removed afterwards.
  const app = openPool(appUrl, 2);
  try {
    if (await bypassesRowSecurity(app)) {
      fail("DATABASE_URL logs in as a superuser or a role with BYPASSRLS; the demo is written under row-level security, as the application writes");
    }
    let password: string | undefined;
    let members = await companyMembers(owner, scope);
    if (members === undefined) {
      const missing = new Set<string>();
      for (const key of CAST_KEYS) {
        if ((await lookupUser(owner, CAST[key].email)) === undefined) {
          missing.add(key);
        }
      }
      password = missing.size === 0 ? undefined : await readPassword();
      const cast = [];
      for (const key of CAST_KEYS) {
        cast.push({ email: CAST[key].email, role: CAST[key].role, record: password !== undefined && missing.has(key) ? await hashNewPassword(password) : undefined });
      }
      await createCompanyWithMembers(owner, { ...scope, name: DEMO_COMPANY.name, currency: DEMO_COMPANY.currency, scale: DEMO_COMPANY.scale }, cast);
      const kept = CAST_KEYS.filter((key) => !missing.has(key)).map((key) => CAST[key].email);
      if (kept.length > 0) {
        stdout.write(`These accounts existed already and keep their own password: ${kept.join(", ")}\n`);
      }
      members = await companyMembers(owner, scope);
    }
    // The cast has to be there, each in their own role. People invited since are no reason to refuse.
    const found = members ?? [];
    const castOf = (key: CastKey) => found.find((member) => member.email === CAST[key].email && member.role === CAST[key].role);
    if (CAST_KEYS.some((key) => castOf(key) === undefined)) {
      fail(`Company ${scope.tenantId}/${scope.companyId} exists without the demo's five people in their roles, so nothing was changed`);
    }
    const ids = Object.fromEntries(CAST_KEYS.map((key) => [key, castOf(key)!.id])) as CastIds;

    const chosen = chapters as Chapter[] | undefined;
    let result: string = await buildDemo(app, scope, ids, { today, ...(chosen === undefined ? {} : { chapters: chosen }) });
    // The assistant needs the owner signed in. A finished demo is recognised without a password.
    if (wantsAssistant(chosen) && !(await assistantComplete(app, scope, ids))) {
      const added = await runAssistant(app, scope, ids, password ?? (await readPassword(`Password of ${CAST.sari.email}: `)), today);
      result = result === "built" || !added ? result : "already-present, and the assistant's chapter was added";
    }
    // A few thousand records arrived at once. PostgreSQL plans the first pages well only once it has counted them.
    const statisticsError = await refreshStatistics(owner);
    stdout.write(`Demo company ${scope.tenantId}/${scope.companyId}: ${result}\n`);
    stdout.write(`Sign in as ${CAST_KEYS.map((key) => `${CAST[key].email} (${CAST[key].role})`).join(", ")}\n`);
    if (statisticsError !== undefined) {
      stdout.write(`The database's statistics could not be refreshed (${statisticsError}). The demo is complete; large lists may open slowly for a minute.\n`);
    }
  } catch (error) {
    if (error instanceof DemoRefusedError || error instanceof DemoSignInError || error instanceof DemoAssistantGoneError || error instanceof DemoNotReadyError) {
      fail(error.message);
    }
    throw error;
  } finally {
    await app.end();
  }
}

const wholeNumber = (text: string | undefined, fallback: number, most: number): number | undefined => {
  if (text === undefined) {
    return fallback;
  }
  const value = /^[0-9]{1,4}$/.test(text) ? Number.parseInt(text, 10) : Number.NaN;
  return Number.isInteger(value) && value >= 1 && value <= most ? value : undefined;
};

/**
 * One short run of the public demo site's pool (specs/demo-site.spec.md §5): builds demo companies ahead
 * until enough are ready, then ends. A timer on the host starts it every minute.
 */
async function demoPoolCommand(owner: Pool, values: Record<string, string | undefined>): Promise<void> {
  const keep = wholeNumber(values["keep"], 20, 200);
  const perHour = wholeNumber(values["per-hour"], 60, 1000);
  if (keep === undefined || perHour === undefined) {
    fail("Give --keep as a number from 1 to 200 and --per-hour from 1 to 1000");
  }
  let secret: Buffer | undefined;
  try {
    secret = parseDemoSecret(env["OZENO_DEMO_SECRET"]);
  } catch (error) {
    fail(error instanceof DemoSecretError ? error.message : "OZENO_DEMO_SECRET could not be read");
  }
  if (secret === undefined) {
    fail("OZENO_DEMO_SECRET is required: demo-pool is for the public demo site only");
  }
  const appUrl = env["DATABASE_URL"]?.trim();
  if (appUrl === undefined || appUrl.length === 0) {
    fail("DATABASE_URL is required: a demo company's records are written on the application login");
  }
  const app = openPool(appUrl, 2);
  try {
    if (await bypassesRowSecurity(app)) {
      fail("DATABASE_URL logs in as a superuser or a role with BYPASSRLS; a demo company is written under row-level security, as the application writes");
    }
    const result = await runPool({ owner, app }, { keep, perHour, secret, say: (line) => stdout.write(`${line}\n`) });
    stdout.write(
      result.outcome === "busy"
        ? "Another run is building. Nothing was done.\n"
        : result.outcome === "day-over"
          ? `Demo pool: stopped at midnight UTC, ${result.built} built in this run\n`
        : `Demo pool: ${result.spares} ready, ${result.built} built in this run${result.outcome === "ceiling" ? `, stopped by the limit of ${perHour} an hour` : ""}\n`,
    );
  } catch (error) {
    if (error instanceof PoolFailedError) {
      fail(`${error.message}. The last one failed with: ${error.cause instanceof Error ? error.cause.message : "unknown error"}`);
    }
    throw error;
  } finally {
    await app.end();
  }
}

async function main(): Promise<void> {
  const ownerUrl = env["DATABASE_OWNER_URL"]?.trim();
  if (ownerUrl === undefined || ownerUrl.length === 0) {
    fail("DATABASE_OWNER_URL is required");
  }
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      tenant: { type: "string" },
      company: { type: "string" },
      name: { type: "string" },
      currency: { type: "string" },
      scale: { type: "string" },
      email: { type: "string" },
      password: { type: "string" },
      today: { type: "string" },
      chapters: { type: "string" },
      limit: { type: "string" },
      expect: { type: "string" },
      keep: { type: "string" },
      "per-hour": { type: "string" },
    },
    strict: true,
  });
  if (values["password"] !== undefined) {
    fail("Passwords are never accepted as arguments; the tool prompts for them");
  }
  const pool = openPool(ownerUrl, 2);
  try {
    if (command === "create-company") {
      await createCompanyCommand(pool, values);
    } else if (command === "reset-password") {
      await resetPasswordCommand(pool, values);
    } else if (command === "reset-push") {
      await resetPushCommand(pool);
    } else if (command === "prune-events") {
      await pruneEventsCommand(pool);
    } else if (command === "security-events") {
      await securityEventsCommand(pool, values);
    } else if (command === "refusal-counts") {
      await refusalCountsCommand(pool);
    } else if (command === "audit-head") {
      await auditHeadCommand(pool);
    } else if (command === "verify-audit") {
      await verifyAuditCommand(pool, values);
    } else if (command === "create-demo") {
      await createDemoCommand(pool, values);
    } else if (command === "demo-pool") {
      await demoPoolCommand(pool, values);
    } else {
      fail(USAGE);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  stderr.write(`${err instanceof Error ? err.message : "Admin command failed"}\n`);
  process.exit(1);
});
