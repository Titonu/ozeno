/**
 * What happened to a set of records, read from the audit events (specs/record-page.spec.md §4).
 *
 * A command writes several events and closes them with its `command/run` event, which says where the
 * run began (`firstSeq`). The Trail shows such a run as one line. Which records belong together, who
 * may read what, and the words for it are the caller's: nothing here is sent to a browser as it is.
 */

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { PermissionDeniedError } from "../index.js";
import { appendAuditRow } from "./audit.js";
import { RecordNotFoundError } from "./errors.js";
import type { AuthorizedContext } from "./permissions.js";
import { recordNotes } from "./schema.js";
import type { OzenoDb } from "./tx.js";

export interface RecordRef {
  readonly entity: string;
  readonly recordId: string;
}

export interface TrailEvent {
  readonly seq: number;
  readonly entity: string;
  readonly recordId: string;
  readonly action: string;
  /** As stored. Never sent on: a payload may hold what the reader may not read. */
  readonly payload: Readonly<Record<string, unknown>>;
}

/** One command run, or one event that no run wrote (the seed, an administrator, or an earlier version). */
export interface TrailRun {
  /** Of the `command/run` event, or of the event itself when no run wrote it. */
  readonly seq: number;
  readonly at: string;
  /** Undefined for events from before actors had a type. */
  readonly actorType: "person" | "agent" | "system" | undefined;
  readonly actorId: string;
  readonly command?: string;
  /** The approved proposal the run carried out. */
  readonly proposalId?: string;
  /** Its events about the records that were asked for, in order. Never empty. */
  readonly events: readonly TrailEvent[];
  /** What else the run wrote, about other records, in order. */
  readonly others: readonly TrailEvent[];
}

export interface TrailNote {
  /** Of the event that added it. */
  readonly seq: number;
  readonly id: string;
  readonly authorId: string;
  /** Null once removed. */
  readonly body: string | null;
  readonly createdAt: string;
  readonly removedAt: string | null;
}

export interface TrailPage {
  /** Only lines with a lower number. */
  readonly before?: number | undefined;
  readonly limit: number;
}

const NOTE_ADDED = "note";
const NOTE_REMOVED = "note_removed";

const pairs = (records: readonly RecordRef[]) => sql.join(records.map((record) => sql`(${record.entity}, ${record.recordId})`), sql`, `);

function payloadOf(text: string | null): Readonly<Record<string, unknown>> {
  if (text === null) {
    return {};
  }
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

const actorTypeOf = (value: string | null): TrailRun["actorType"] => (value === "person" || value === "agent" || value === "system" ? value : undefined);

interface EventRow extends Record<string, unknown> {
  readonly seq: string;
  readonly entity: string;
  readonly record_id: string;
  readonly action: string;
  readonly payload: string | null;
  readonly actor_type: string | null;
  readonly actor_id: string;
  readonly created_at: string;
  readonly line_seq: string;
  readonly command: string | null;
  readonly proposal_id: string | null;
  readonly asked: boolean;
}

/**
 * The newest runs that wrote an event about one of `records`, newest first, each with every event it
 * wrote. Notes are not runs: see `readNotes`. It reads the events of these records, for each the one
 * command event after it, and then the events of those runs, all by index: never the company's whole
 * history.
 */
export async function readRuns(db: OzenoDb, ctx: AuthorizedContext, records: readonly RecordRef[], page: TrailPage): Promise<readonly TrailRun[]> {
  if (records.length === 0) {
    return [];
  }
  const { rows } = await db.execute<EventRow>(sql`
    WITH events AS (
      SELECT e.seq,
             -- The run that wrote it: the first command event after it, if that run began at or before it.
             CASE WHEN r.first_seq <= e.seq THEN r.seq END AS run_seq,
             CASE WHEN r.first_seq <= e.seq THEN r.first_seq END AS first_seq
        FROM ozeno.audit_events e
        LEFT JOIN LATERAL (
          SELECT c.seq,
                 -- Read only when it is JSON: an event can never be corrected, so one bad payload must not stop every read.
                 CASE WHEN pg_input_is_valid(c.payload, 'jsonb') AND jsonb_typeof(c.payload::jsonb -> 'firstSeq') = 'number'
                      THEN (c.payload::jsonb ->> 'firstSeq')::numeric END AS first_seq
            FROM ozeno.audit_events c
           WHERE c.tenant_id = e.tenant_id AND c.company_id = e.company_id AND c.entity = 'command' AND c.seq > e.seq
           ORDER BY c.seq
           LIMIT 1
        ) r ON true
       WHERE e.tenant_id = ${ctx.tenantId} AND e.company_id = ${ctx.companyId}
         AND (e.entity, e.record_id) IN (${pairs(records)})
         AND e.action NOT IN (${NOTE_ADDED}, ${NOTE_REMOVED})
    ), ranked AS (
      SELECT DISTINCT coalesce(run_seq, seq) AS line_seq, run_seq, first_seq, dense_rank() OVER (ORDER BY coalesce(run_seq, seq) DESC) AS position
        FROM events
       WHERE coalesce(run_seq, seq) < ${page.before ?? Number.MAX_SAFE_INTEGER}
    ), lines AS (
      SELECT * FROM ranked WHERE position <= ${page.limit}
    )
    SELECT a.seq::text AS seq, a.entity, a.record_id, a.action, a.payload, a.actor_type, a.actor_id, a.created_at,
           lines.line_seq::text AS line_seq,
           run.record_id AS command,
           CASE WHEN run.seq IS NOT NULL AND pg_input_is_valid(run.payload, 'jsonb') THEN run.payload::jsonb ->> 'proposalId' END AS proposal_id,
           (a.entity, a.record_id) IN (${pairs(records)}) AS asked
      FROM lines
      -- Each line reads its own short range of events by the primary key. OFFSET 0 keeps it that way:
      -- joined freely, the planner may read the whole table once instead.
      CROSS JOIN LATERAL (
        SELECT e.* FROM ozeno.audit_events e
         WHERE e.tenant_id = ${ctx.tenantId} AND e.company_id = ${ctx.companyId}
           -- Every event of the run but the one that closes it. An event no run wrote is a line of its own.
           AND e.seq BETWEEN coalesce(lines.first_seq, lines.line_seq)::bigint AND lines.line_seq
           AND (lines.run_seq IS NULL OR e.seq < lines.run_seq)
        OFFSET 0
      ) a
      LEFT JOIN LATERAL (
        SELECT c.seq, c.record_id, c.payload FROM ozeno.audit_events c
         WHERE c.tenant_id = ${ctx.tenantId} AND c.company_id = ${ctx.companyId} AND c.seq = lines.run_seq
        OFFSET 0
      ) run ON true
     -- By number, not by the text that is sent.
     ORDER BY lines.line_seq DESC, a.seq`);
  const runs = new Map<string, { -readonly [K in keyof TrailRun]: TrailRun[K] } & { events: TrailEvent[]; others: TrailEvent[] }>();
  for (const row of rows) {
    const run = runs.get(row.line_seq) ?? {
      seq: Number(row.line_seq),
      // Every event of a run has its actor, and the same second.
      at: row.created_at,
      actorType: actorTypeOf(row.actor_type),
      actorId: row.actor_id,
      ...(row.command === null ? {} : { command: row.command }),
      ...(row.proposal_id === null ? {} : { proposalId: row.proposal_id }),
      events: [],
      others: [],
    };
    const event = { seq: Number(row.seq), entity: row.entity, recordId: row.record_id, action: row.action, payload: payloadOf(row.payload) };
    if (row.asked && row.action !== NOTE_ADDED && row.action !== NOTE_REMOVED) {
      run.events.push(event);
    } else {
      run.others.push(event);
    }
    run.at = row.created_at;
    runs.set(row.line_seq, run);
  }
  return [...runs.values()].sort((one, other) => other.seq - one.seq);
}

/** The notes of one record, newest first. A removed note is still a row, without its text. */
export async function readNotes(db: OzenoDb, ctx: AuthorizedContext, record: RecordRef, page: TrailPage): Promise<readonly TrailNote[]> {
  const { rows } = await db.execute<{ seq: string; id: string; author_id: string; body: string | null; created_at: string; removed_at: string | null }>(sql`
    SELECT e.seq::text AS seq, n.id, n.author_id, n.body, n.created_at, n.removed_at
      FROM ozeno.audit_events e
      -- The event's payload is the note's id and nothing else, so it is read as text.
      JOIN ozeno.record_notes n
        ON n.tenant_id = e.tenant_id AND n.company_id = e.company_id AND n.entity = e.entity AND n.record_id = e.record_id
       AND n.id = substring(e.payload from '^\\{"noteId":"([^"\\\\]+)"\\}$')
     WHERE e.tenant_id = ${ctx.tenantId} AND e.company_id = ${ctx.companyId}
       AND e.entity = ${record.entity} AND e.record_id = ${record.recordId} AND e.action = ${NOTE_ADDED}
       AND e.seq < ${page.before ?? Number.MAX_SAFE_INTEGER}
     ORDER BY e.seq DESC
     LIMIT ${page.limit}`);
  return rows.map((row) => ({
    seq: Number(row.seq),
    id: row.id,
    authorId: row.author_id,
    body: row.body,
    createdAt: new Date(row.created_at).toISOString(),
    removedAt: row.removed_at === null ? null : new Date(row.removed_at).toISOString(),
  }));
}

export const MAX_NOTE_LENGTH = 2000;

/**
 * Adds a note to a record the caller has found to exist. The event holds the note's id and never its
 * text, because an event cannot be taken back.
 */
export async function addNote(db: OzenoDb, ctx: AuthorizedContext, input: RecordRef & { readonly id?: string | undefined; readonly body: string }): Promise<{ readonly id: string }> {
  const id = input.id ?? randomUUID();
  // Named columns only: the dates and the removal are not the app's to insert.
  await db.execute(
    sql`INSERT INTO ozeno.record_notes (tenant_id, company_id, id, entity, record_id, author_id, body)
        VALUES (${ctx.tenantId}, ${ctx.companyId}, ${id}, ${input.entity}, ${input.recordId}, ${ctx.actorId}, ${input.body})`,
  );
  await appendAuditRow(db, ctx, { entity: input.entity, recordId: input.recordId, action: NOTE_ADDED, payload: { noteId: id } });
  return { id };
}

/**
 * Removes a note's text for good. Its author may, and so may anyone `mayRemoveAny` is true for. The
 * row stays, so the Trail can say that a note was removed.
 */
export async function removeNote(db: OzenoDb, ctx: AuthorizedContext, input: RecordRef & { readonly id: string; readonly mayRemoveAny: boolean }): Promise<void> {
  const own = and(eq(recordNotes.tenantId, ctx.tenantId), eq(recordNotes.companyId, ctx.companyId), eq(recordNotes.id, input.id));
  const [note] = await db.select().from(recordNotes).where(and(own, eq(recordNotes.entity, input.entity), eq(recordNotes.recordId, input.recordId)));
  if (note === undefined) {
    throw new RecordNotFoundError("This note was not found");
  }
  if (note.authorId !== ctx.actorId && !input.mayRemoveAny) {
    throw new PermissionDeniedError("Only the person who wrote a note can remove it", ["notes:remove_any"]);
  }
  if (note.removedAt !== null) {
    return;
  }
  await db.update(recordNotes).set({ body: null, removedAt: sql`now()`, removedBy: ctx.actorId }).where(own);
  await appendAuditRow(db, ctx, { entity: input.entity, recordId: input.recordId, action: NOTE_REMOVED, payload: { noteId: input.id } });
}
