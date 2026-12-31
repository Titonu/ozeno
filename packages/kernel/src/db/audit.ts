import { createHash } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { appendAuditEvent, type AuditEvent, type SecurityContext } from "../index.js";
import { auditEvents } from "./schema.js";
import type { OzenoDb } from "./tx.js";

type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

export interface AuditRowInput {
  readonly entity: string;
  readonly recordId: string;
  readonly action: string;
  readonly payload: unknown;
}

/** Appends one hash-chained event for the company. Callers run it in the command's transaction. */
export async function appendAuditRow(db: OzenoDb, ctx: Scope & Pick<SecurityContext, "actorId">, input: AuditRowInput): Promise<AuditEvent> {
  const [last] = await db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.tenantId, ctx.tenantId), eq(auditEvents.companyId, ctx.companyId)))
    .orderBy(desc(auditEvents.seq))
    .limit(1);
  const previous: AuditEvent[] =
    last === undefined
      ? []
      : [
          {
            seq: Number(last.seq),
            entity: last.entity,
            recordId: last.recordId,
            actorId: last.actorId,
            action: last.action,
            payloadHash: last.payloadHash,
            prevHash: last.prevHash,
            hash: last.hash,
            createdAt: last.createdAt,
          },
        ];
  const payloadHash = `sha256:${createHash("sha256").update(JSON.stringify(input.payload ?? null)).digest("hex")}`;
  const chain = appendAuditEvent(previous, {
    entity: input.entity,
    recordId: input.recordId,
    actorId: ctx.actorId,
    action: input.action,
    payloadHash,
    createdAt: new Date().toISOString(),
  });
  const event = chain[chain.length - 1];
  if (event === undefined) {
    throw new Error("Audit chain extension returned no event");
  }
  await db.insert(auditEvents).values({
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    seq: BigInt(event.seq),
    entity: event.entity,
    recordId: event.recordId,
    actorId: event.actorId,
    action: event.action,
    payloadHash: event.payloadHash,
    prevHash: event.prevHash,
    hash: event.hash,
    createdAt: event.createdAt,
  });
  return event;
}

export async function loadAuditChain(db: OzenoDb, ctx: Scope): Promise<readonly AuditEvent[]> {
  const rows = await db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.tenantId, ctx.tenantId), eq(auditEvents.companyId, ctx.companyId)))
    .orderBy(asc(auditEvents.seq));
  return rows.map((row) => ({
    seq: Number(row.seq),
    entity: row.entity,
    recordId: row.recordId,
    actorId: row.actorId,
    action: row.action,
    payloadHash: row.payloadHash,
    prevHash: row.prevHash,
    hash: row.hash,
    createdAt: row.createdAt,
  }));
}
