import { and, asc, desc, eq, gt } from "drizzle-orm";
import { appendAuditEvent, AUDIT_CHAIN_START, verifyAuditEvents, type AuditActorType, type AuditEvent, type SecurityContext } from "../index.js";
import { paging, type Page, type PageRequest } from "./page.js";
import { auditEvents } from "./schema.js";
import type { OzenoDb } from "./tx.js";

type Scope = Pick<SecurityContext, "tenantId" | "companyId">;

/** Everything a write needs to know about who is acting, and where. */
export type Actor = Scope & Pick<SecurityContext, "actorId" | "actorType" | "agentId">;

const ACTOR_TYPES: Readonly<Record<SecurityContext["actorType"], AuditActorType>> = {
  human: "person",
  agent: "agent",
  system: "system",
};

export interface AuditRowInput {
  readonly entity: string;
  readonly recordId: string;
  readonly action: string;
  /** Stored forever as canonical JSON. Never put contact details in it. */
  readonly payload: unknown;
}

function eventOf(row: typeof auditEvents.$inferSelect): AuditEvent {
  return {
    seq: Number(row.seq),
    entity: row.entity,
    recordId: row.recordId,
    actorId: row.actorId,
    action: row.action,
    payloadHash: row.payloadHash,
    prevHash: row.prevHash,
    hash: row.hash,
    createdAt: row.createdAt,
    format: row.format as 1 | 2,
    // The old rule does not cover the company, so an old event does not claim one.
    ...(row.format === 1 ? {} : { tenantId: row.tenantId, companyId: row.companyId }),
    ...(row.actorType === null ? {} : { actorType: row.actorType as AuditActorType }),
    ...(row.agentId === null ? {} : { agentId: row.agentId }),
    ...(row.payload === null ? {} : { payload: row.payload }),
  };
}

/** Appends one hash-chained event for the company. Callers run it in the command's transaction. */
export async function appendAuditRow(db: OzenoDb, ctx: Actor, input: AuditRowInput): Promise<AuditEvent> {
  const [last] = await db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.tenantId, ctx.tenantId), eq(auditEvents.companyId, ctx.companyId)))
    .orderBy(desc(auditEvents.seq))
    .limit(1);
  const chain = appendAuditEvent(last === undefined ? [] : [eventOf(last)], {
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    entity: input.entity,
    recordId: input.recordId,
    actorType: ACTOR_TYPES[ctx.actorType],
    actorId: ctx.actorId,
    ...(ctx.agentId === undefined ? {} : { agentId: ctx.agentId }),
    action: input.action,
    payload: input.payload,
    createdAt: new Date().toISOString(),
  });
  const event = chain[chain.length - 1];
  if (event === undefined || event.format !== 2) {
    throw new Error("Audit chain extension returned no event");
  }
  await db.insert(auditEvents).values({
    ...event,
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    seq: BigInt(event.seq),
    format: event.format,
  });
  return event;
}

/** The number of the company's latest event, or 0 when it has none. */
export async function lastAuditSeq(db: OzenoDb, ctx: Scope): Promise<number> {
  const [last] = await db
    .select({ seq: auditEvents.seq })
    .from(auditEvents)
    .where(and(eq(auditEvents.tenantId, ctx.tenantId), eq(auditEvents.companyId, ctx.companyId)))
    .orderBy(desc(auditEvents.seq))
    .limit(1);
  return last === undefined ? 0 : Number(last.seq);
}

export async function loadAuditChain(db: OzenoDb, ctx: Scope): Promise<readonly AuditEvent[]> {
  const rows = await db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.tenantId, ctx.tenantId), eq(auditEvents.companyId, ctx.companyId)))
    .orderBy(asc(auditEvents.seq));
  return rows.map(eventOf);
}

/** One page of the company's events, newest first. */
export async function pageAuditEvents(db: OzenoDb, ctx: Scope, request: PageRequest): Promise<Page<AuditEvent>> {
  const pages = paging("audit", [[auditEvents.seq, "bigint"]], "desc", request);
  const found = await db
    .select({ row: auditEvents, position: pages.position })
    .from(auditEvents)
    .where(and(eq(auditEvents.tenantId, ctx.tenantId), eq(auditEvents.companyId, ctx.companyId), pages.after))
    .orderBy(...pages.orderBy)
    .limit(pages.limit);
  const { rows, ...rest } = pages.page(found);
  return { ...rest, rows: rows.map(({ row }) => eventOf(row)) };
}

/** How many events one query of a check reads. */
export const AUDIT_CHECK_BATCH = 1000;

export interface AuditCheck {
  /** False when an event was changed, removed or put in another place. */
  readonly valid: boolean;
  /** The number of the last event that held. 0 when the log is empty, or when its first event does not hold. */
  readonly checkedUpTo: number;
}

/**
 * Checks the company's whole chain, a batch at a time and in order. It never holds more than one batch, and
 * every query in between lets other requests run. Call it in one snapshot, so that the chain cannot grow under it.
 */
export async function checkAuditChain(db: OzenoDb, ctx: Scope, batch = AUDIT_CHECK_BATCH): Promise<AuditCheck> {
  let position = AUDIT_CHAIN_START;
  let last: bigint | undefined;
  for (;;) {
    // By the stored order, not by the number each event claims: a number out of place must be found, not skipped.
    // So the first batch starts at the lowest number stored, whatever it is, also zero or below.
    const rows = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.tenantId, ctx.tenantId), eq(auditEvents.companyId, ctx.companyId), last === undefined ? undefined : gt(auditEvents.seq, last)))
      .orderBy(asc(auditEvents.seq))
      .limit(batch);
    const checked = verifyAuditEvents(rows.map(eventOf), position);
    position = checked.position;
    const end = rows.at(-1);
    if (!checked.valid || end === undefined || rows.length < batch) {
      return { valid: checked.valid, checkedUpTo: position.seq };
    }
    last = end.seq;
  }
}
