import type { Context, Hono } from "hono";
import type { Pool } from "pg";
import { z } from "zod";
import type { AuthorizedContext } from "@ozeno/kernel/db";
import type { AppVariables } from "../app.js";
import type { Caller } from "../caller.js";
import { addDevice, deviceStatus, installKey, removeDevice, signOutDevice } from "./devices.js";
import { MAX_ENDPOINT, pushEndpoint } from "./endpoint.js";
import { isPublicKey } from "./message.js";

/** The four routes of specs/phone.spec.md §7. An agent's token opens none of them. */

type AppContext = Context<{ Variables: AppVariables }>;

export interface PushRoutesHost {
  readonly pool: Pool;
  /** Whether this install sends notifications. */
  readonly enabled: boolean;
  readonly callerFor: (c: AppContext) => Caller;
  readonly readBody: (c: Context) => Promise<Record<string, unknown>>;
  readonly failed: (c: AppContext, error: unknown) => Response;
  /** Runs in the company the request names, or answers the refusal. */
  readonly inCompany: (c: AppContext, run: (ctx: AuthorizedContext) => Promise<Response>) => Promise<Response>;
}

const endpoint = z.string().refine((text) => pushEndpoint(text) !== undefined, "This browser's notification service is not supported");
/** Removing asks less than adding: a row is found by its exact text or not at all. */
export const anyEndpoint = z.string().min(1).max(MAX_ENDPOINT);

const key = (isRight: (bytes: Buffer) => boolean, message: string) =>
  z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/, message)
    .transform((text) => Buffer.from(text, "base64url"))
    .refine(isRight, message);

const statusBody = z.object({ endpoint: endpoint.optional() }).strict();
const deviceBody = z
  .object({
    endpoint,
    p256dh: key(isPublicKey, "Not a public key of a browser"),
    auth: key((bytes) => bytes.length === 16, "Must be 16 bytes"),
    name: z.string().trim().min(1).max(80),
  })
  .strict();
const signOutBody = z.object({ endpoint: anyEndpoint }).strict();

export function registerPushRoutes(app: Hono<{ Variables: AppVariables }>, { pool, enabled, callerFor, readBody, failed, inCompany }: PushRoutesHost): void {
  app.post("/api/v1/push/status", (c) =>
    inCompany(c, async (ctx) => {
      const body = statusBody.parse(await readBody(c));
      if (!enabled) {
        return c.json({ enabled });
      }
      const { publicKey } = await installKey(pool);
      return c.json({ enabled, publicKey: publicKey.toString("base64url"), ...(await deviceStatus(pool, c.get("token"), ctx, body.endpoint, callerFor(c))) });
    }),
  );

  app.post("/api/v1/push/devices", (c) =>
    inCompany(c, async (ctx) => {
      const device = deviceBody.parse(await readBody(c));
      if (!enabled) {
        return c.json({ error: "Notifications are off for this install" }, 409);
      }
      const added = await addDevice(pool, c.get("token"), ctx, device, callerFor(c));
      return added ? c.json({ ok: true }, 201) : c.json({ error: "You have 10 devices for this company already. Remove one first" }, 409);
    }),
  );

  app.post("/api/v1/push/devices/:id/remove", async (c) => {
    try {
      const removed = await removeDevice(pool, c.get("token"), c.req.param("id"), callerFor(c));
      return removed ? c.json({ ok: true }) : c.json({ error: "Device not found" }, 404);
    } catch (error) {
      return failed(c, error);
    }
  });

  app.post("/api/v1/push/sign-out", async (c) => {
    try {
      await signOutDevice(pool, c.get("token"), signOutBody.parse(await readBody(c)).endpoint, callerFor(c));
      return c.json({ ok: true });
    } catch (error) {
      return failed(c, error);
    }
  });
}
