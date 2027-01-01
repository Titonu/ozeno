import { parseArgs } from "node:util";
import process, { env, stderr, stdin, stdout } from "node:process";
import { sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";
import type { CurrencyCode, SecurityContext } from "@ozeno/kernel";
import { createCompany, getCompany, withCompanyTransaction, WorkspaceNotFoundError, type OzenoDb } from "@ozeno/kernel/db";
import { assertNewPassword, hashNewPassword } from "./password.js";
import { openPool } from "./pool.js";

/**
 * Owner-side administration. Runs with DATABASE_OWNER_URL only; the application login cannot reach
 * these operations. Passwords are read from a terminal with echo off, or from the first line of
 * piped stdin. They are never accepted as arguments.
 */

const USAGE = `Usage:
  admin create-company --tenant <id> --company <id> --name <text> --currency <ISO> --scale <0-6> --email <owner email>
  admin reset-password --email <email>

Set DATABASE_OWNER_URL. The owner password is prompted for, or piped on stdin (first line).`;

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

async function readPassword(): Promise<string> {
  const value = stdin.isTTY ? await promptHidden("Password: ") : await readPipedLine();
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
  const ctx: SecurityContext = {
    tenantId,
    companyId,
    actorType: "system",
    actorId: "admin-cli",
    grantedPermissions: new Map(),
  };
  const existing = await lookupUser(client, email);
  const password = existing === undefined ? await readPassword() : undefined;
  const record = password === undefined ? undefined : await hashNewPassword(password);

  await withCompanyTransaction(client, ctx, async (db: OzenoDb) => {
    let companyExists = true;
    try {
      await getCompany(db, ctx);
    } catch (error) {
      if (!(error instanceof WorkspaceNotFoundError)) {
        throw error;
      }
      companyExists = false;
    }
    if (companyExists) {
      throw new Error("Company already exists");
    }
    await createCompany(db, ctx, { name, functionalCurrency: currency as CurrencyCode, scale });

    const userId = await ensureUser(db, email, record);
    await db.execute(sql`INSERT INTO ozeno_auth.memberships (user_id, tenant_id, company_id, role) VALUES (${userId}, ${tenantId}, ${companyId}, 'owner')`);
    await db.execute(
      sql`INSERT INTO ozeno_auth.auth_events (action, email, actor_user_id, tenant_id, company_id) VALUES ('company_created', ${email}, ${userId}, ${tenantId}, ${companyId})`,
    );
  });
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

async function lookupUser(client: Pool, email: string): Promise<{ id: string } | undefined> {
  const result = await client.query<{ id: string }>("SELECT id FROM ozeno_auth.users WHERE email = $1", [email]);
  return result.rows[0];
}

async function ensureUser(db: OzenoDb, email: string, record: Awaited<ReturnType<typeof hashNewPassword>> | undefined): Promise<string> {
  const rows = await db.execute<{ id: string }>(sql`SELECT id FROM ozeno_auth.users WHERE email = ${email}`);
  const found = rows.rows[0]?.id;
  if (found !== undefined) {
    return found;
  }
  if (record === undefined) {
    throw new Error("A new account needs a password");
  }
  const inserted = await db.execute<{ id: string }>(
    sql`INSERT INTO ozeno_auth.users (email, password_salt, password_params, password_digest) VALUES (${email}, ${record.salt}, ${record.params}, sha256(${record.key})) RETURNING id`,
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) {
    throw new Error("Account was not created");
  }
  return id;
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
