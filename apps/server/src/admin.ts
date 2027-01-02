import { parseArgs } from "node:util";
import process, { env, stderr, stdin, stdout } from "node:process";
import type { Pool, PoolClient } from "pg";
import { refreshStatistics } from "@ozeno/kernel/db";
import { assistantComplete, DemoAssistantGoneError, DemoNotReadyError, DemoSignInError, runAssistant } from "./demo/assistant.js";
import { buildDemo, CHAPTER_NAMES, DemoRefusedError, wantsAssistant, type Chapter } from "./demo/build.js";
import { CAST, CAST_KEYS, DEMO_COMPANY, type CastIds, type CastKey } from "./demo/cast.js";
import { isDemoDay, serverDay } from "./demo/dates.js";
import { assertNewPassword, hashNewPassword } from "./password.js";
import { bypassesRowSecurity, openPool } from "./pool.js";
import { companyMembers, createCompanyWithMembers, lookupUser } from "./provision.js";

/**
 * Owner-side administration. Runs with DATABASE_OWNER_URL; the application login cannot reach these
 * operations. Only `create-demo` also takes DATABASE_URL, to fill the demo company as the application does. Passwords are read from a terminal with echo off, or from the first line of
 * piped stdin. They are never accepted as arguments.
 */

const USAGE = `Usage:
  admin create-company --tenant <id> --company <id> --name <text> --currency <ISO> --scale <0-6> --email <owner email>
  admin reset-password --email <email>
  admin create-demo [--tenant <id>] [--company <id>] [--today <YYYY-MM-DD>] [--chapters <names, comma separated>]

Set DATABASE_OWNER_URL. create-demo also needs DATABASE_URL, the application login.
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
    await pgClient.query("DELETE FROM ozeno_auth.login_failures WHERE email = $1", [email]);
    await pgClient.query("INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id) VALUES ('password_reset_admin', $1, $2)", [email, user.id]);
    await pgClient.query("COMMIT");
  } catch (error) {
    await pgClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    pgClient.release();
  }
  stdout.write(`Password reset for ${email}; its sessions were revoked\n`);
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
    } else if (command === "create-demo") {
      await createDemoCommand(pool, values);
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
