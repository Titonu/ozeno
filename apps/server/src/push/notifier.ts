import type { Pool } from "pg";
import { authorizedRead, getCompany, ROLE_PERMISSIONS, type Permission } from "@ozeno/kernel/db";
import type { KnownAgent } from "../agents.js";
import { logFailure, type Log } from "../log.js";
import { installKey } from "./devices.js";
import { pushEndpoint } from "./endpoint.js";
import { authorization, encrypt, type KeyPair } from "./message.js";

/**
 * Tells people that an agent's proposal waits (specs/phone.spec.md §6). Best effort, once, from memory: what
 * goes wrong here is logged and counted, and never reaches the agent or stops the server.
 */

const ONE_MINUTE = 60_000;
const TIMEOUT_MS = 10_000;
const KEPT_BY_SERVICE_SECONDS = 24 * 60 * 60;
/** Proposals being told at once, and how many more may wait. Further ones tell nobody. */
const AT_ONCE = 4;
const WAITING = 200;
/** Requests to push services at once, for one proposal. */
const SENDS_AT_ONCE = 8;
const MAX_NAME = 120;

export interface Proposed {
  readonly agent: KnownAgent;
  readonly proposalId: string;
  /** The fixed words of the action, from the code. */
  readonly actionTitle: string;
  /** What it takes to run the action, so to approve it. */
  readonly permissions: readonly Permission[];
}

export interface Notifier {
  /** Returns at once and never throws. */
  readonly proposed: (about: Proposed) => void;
  /** Resolves when everything told so far was sent or given up. For tests. */
  readonly settled: () => Promise<void>;
}

export interface NotifierOptions {
  readonly pool: Pool;
  /** Given to the push services, so that they can write to whoever runs this install. */
  readonly contact: string;
  readonly log: Log;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

interface Target {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: Buffer;
  readonly auth_secret: Buffer;
}

type Outcome = "sent" | "failed" | "gone";

/** The roles that may approve, so that may read, a proposal for an action with these permissions. */
export const rolesFor = (permissions: readonly Permission[]): readonly string[] =>
  Object.entries(ROLE_PERMISSIONS).flatMap(([role, held]) => (permissions.every((permission) => held.has(permission)) ? [role] : []));

const short = (text: string): string => [...text].slice(0, MAX_NAME).join("");

/** Everything a notification says. Nothing an agent wrote is in it. */
export function notificationText(companyName: string, { agent, actionTitle, proposalId }: Proposed): string {
  const { tenantId, companyId } = agent.context;
  return JSON.stringify({ title: short(companyName), body: `${short(agent.name)} proposes: ${actionTitle}`, tenantId, companyId, proposalId });
}

export function createNotifier({ pool, contact, log, fetch: send = fetch, now = Date.now }: NotifierOptions): Notifier {
  /** When each device was last sent to, for each company. */
  const lastSent = new Map<string, number>();
  const waiting: Proposed[] = [];
  const running = new Set<Promise<void>>();

  /** Takes the device's one notification of this minute. */
  function takeTurn(endpoint: string, { tenantId, companyId }: { readonly tenantId: string; readonly companyId: string }): boolean {
    const at = now();
    for (const [key, sentAt] of lastSent) {
      if (at - sentAt < ONE_MINUTE) {
        break;
      }
      lastSent.delete(key);
    }
    const key = JSON.stringify([endpoint, tenantId, companyId]);
    if (lastSent.has(key)) {
      return false;
    }
    lastSent.set(key, at);
    return true;
  }

  async function sendTo(target: Target, text: string, key: KeyPair): Promise<{ readonly outcome: Outcome; readonly status?: number }> {
    const endpoint = pushEndpoint(target.endpoint);
    if (endpoint === undefined) {
      return { outcome: "failed" };
    }
    const response = await send(endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Authorization: authorization(endpoint, contact, key, now()),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(KEPT_BY_SERVICE_SECONDS),
      },
      body: new Uint8Array(encrypt(text, { p256dh: target.p256dh, auth: target.auth_secret })),
    });
    // The status says it all. The body is not read.
    await response.body?.cancel().catch(() => undefined);
    const { status } = response;
    return { outcome: status >= 200 && status < 300 ? "sent" : status === 404 || status === 410 ? "gone" : "failed", status };
  }

  async function deliver(target: Target, text: string, key: KeyPair, company: Readonly<Record<string, string>>): Promise<void> {
    let result: { readonly outcome: Outcome; readonly status?: number } = { outcome: "failed" };
    try {
      result = await sendTo(target, text, key);
      log(JSON.stringify({ time: new Date().toISOString(), event: "notification", ...company, ...result }));
    } catch (error) {
      logFailure(log, { event: "notification", ...company, outcome: "failed" }, error);
    }
    await pool.query("SELECT ozeno_auth.push_result($1, $2)", [target.id, result.outcome]);
  }

  async function tell(about: Proposed): Promise<void> {
    const { tenantId, companyId } = about.agent.context;
    const company = { tenantId, companyId };
    try {
      const { rows } = await pool.query<Target>("SELECT id, endpoint, p256dh, auth_secret FROM ozeno_auth.push_targets($1, $2)", [about.agent.tokenHash, rolesFor(about.permissions)]);
      const targets = rows.filter(({ endpoint }) => takeTurn(endpoint, company));
      if (targets.length === 0) {
        return;
      }
      const { name } = await authorizedRead(pool, about.agent.context, [], "all", (db) => getCompany(db, company));
      const text = notificationText(name, about);
      const key = await installKey(pool);
      const work = async () => {
        for (let target = targets.pop(); target !== undefined; target = targets.pop()) {
          await deliver(target, text, key, company).catch((error: unknown) => logFailure(log, { event: "notification not counted", ...company }, error));
        }
      };
      await Promise.all(Array.from({ length: SENDS_AT_ONCE }, work));
    } catch (error) {
      logFailure(log, { event: "notification", ...company, outcome: "failed" }, error);
    }
  }

  function next(): void {
    while (running.size < AT_ONCE) {
      const about = waiting.shift();
      if (about === undefined) {
        return;
      }
      const job = tell(about)
        // Only the log itself can have thrown.
        .catch(() => undefined)
        .finally(() => {
          running.delete(job);
          next();
        });
      running.add(job);
    }
  }

  return {
    proposed: (about) => {
      if (waiting.length < WAITING) {
        waiting.push(about);
        next();
      }
    },
    settled: async () => {
      while (running.size > 0) {
        await Promise.all(running);
      }
    },
  };
}
