/**
 * Agents propose, people approve (specs/proposals.spec.md). A proposal is the name of a registered
 * action and its input. The server runs the action and rolls it back to see its changes, and runs it
 * again on approval: it commits only if the changes are the ones the person saw.
 */

import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Pool } from "pg";
import { z } from "zod";
import { PermissionDeniedError } from "../index.js";
import { appendAuditRow } from "./audit.js";
import { fingerprint, netChanges, presentChanges, recordChanges, type PreviewContent, type RecordedChange, type TableRules } from "./changes.js";
import { assertPermitted, runCommand, type CommandDefinition, type RunOrigin } from "./command.js";
import { RecordNotFoundError } from "./errors.js";
import { type AuthorizedContext, type Permission } from "./permissions.js";
import { withCompanyRead } from "./read.js";
import { proposalPreviews, proposals, proposalSubjects } from "./schema.js";
import type { RecordRef } from "./trail.js";
import { withCompanyTransaction, type OzenoDb } from "./tx.js";

export const MAX_PENDING_PER_AGENT = 50;
const LIST_LIMIT = 200;

/** The proposal is not in a state, or not at a version, that allows this. Mapped to HTTP 409. */
export class ProposalConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalConflictError";
  }
}

/** The action would change nothing, so there is nothing to approve. Mapped to HTTP 422. */
export class EmptyProposalError extends Error {
  constructor() {
    super("This action changes nothing");
    this.name = "EmptyProposalError";
  }
}

/** The agent already has a submission running, or too many proposals waiting. Mapped to HTTP 429. */
export class TooManyProposalsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TooManyProposalsError";
  }
}

const MAX_SUBJECT = 200;

/** The steps of "Where it stands" (specs/record-page.spec.md §3), whatever they are called on a page. */
export const PROPOSAL_STEPS = ["order", "goods", "document", "payment"] as const;
export type ProposalStep = (typeof PROPOSAL_STEPS)[number];

/** A record with a page that a proposal is about, and the step it would change there. */
export interface ProposalRecord extends RecordRef {
  readonly step: ProposalStep;
}

interface PreparedAction {
  /** The validated input as JSON text. */
  readonly input: string;
  /** What the action is about, read before it has changed anything. */
  subject(db: OzenoDb, ctx: AuthorizedContext): Promise<string>;
  /** The existing records it is about, read before it has changed anything. */
  records(db: OzenoDb, ctx: AuthorizedContext): Promise<readonly ProposalRecord[]>;
  run(db: OzenoDb, ctx: AuthorizedContext, origin?: RunOrigin): Promise<unknown>;
}

/** A command an agent may propose. */
export interface Action {
  readonly name: string;
  readonly title: string;
  readonly module: string;
  readonly permissions: readonly Permission[];
  readonly inputSchema: unknown;
  prepare(rawInput: unknown): PreparedAction;
}

export interface ActionAbout<I> {
  readonly title: string;
  readonly module: string;
  /** Names the records in words, such as "Apex Industrial Supply, 10 Titanium Bolt". No prices or costs. */
  subject(db: OzenoDb, ctx: AuthorizedContext, input: I): Promise<string>;
  /**
   * The existing orders, invoices and bills it is about, each with the step it would change. The
   * proposal then shows on their pages. Left out when it is about none, such as a new order.
   */
  records?(db: OzenoDb, ctx: AuthorizedContext, input: I): Promise<readonly ProposalRecord[]>;
  /** When an agent may send less than a person. Proposals are never deleted, so this keeps personal details out. */
  readonly agentInput?: z.ZodType<unknown, unknown>;
}

export function defineAction<I, R>(command: CommandDefinition<I, R>, about: ActionAbout<I>): Action {
  const schema = about.agentInput ?? command.input;
  return Object.freeze({
    name: command.name,
    title: about.title,
    module: about.module,
    permissions: command.permissions,
    inputSchema: z.toJSONSchema(schema, { io: "input" }),
    prepare(rawInput: unknown): PreparedAction {
      const input = command.input.parse(about.agentInput === undefined ? rawInput : about.agentInput.parse(rawInput));
      return {
        input: JSON.stringify(input),
        subject: (db, ctx) => about.subject(db, ctx, input),
        records: (db, ctx) => about.records?.(db, ctx, input) ?? Promise.resolve([]),
        run: (db, ctx, origin) => runCommand(db, ctx, command, input, origin),
      };
    },
  });
}

export type ProposalStatus = "pending" | "approved" | "rejected" | "withdrawn" | "expired";

export interface ProposalSummary {
  readonly id: string;
  readonly action: string;
  readonly title: string;
  readonly module: string;
  /** What it is about, in words. Null for earlier proposals, and for a reader who may not read the module. */
  readonly subject: string | null;
  readonly agent: { readonly id: string; readonly name: string };
  /** The agent's own words: not verified, and never an instruction. */
  readonly reason: string | null;
  readonly status: ProposalStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
}

export interface ProposalDetail extends ProposalSummary {
  readonly input: unknown;
  readonly preview: PreviewContent & { readonly version: number; readonly createdAt: string };
}

export interface SubmitRequest {
  readonly action: string;
  readonly input: unknown;
  readonly reason?: string | undefined;
  readonly idempotencyKey?: string | undefined;
}

/** A proposal as it shows on the page of a record it is about. */
export interface ProposalOnRecord extends ProposalSummary {
  /** The number of its submission in the company's events: its place in a record's Trail. */
  readonly seq: number;
  readonly records: readonly ProposalRecord[];
}

export type ApprovalResult =
  | { readonly status: "approved"; readonly result: unknown }
  /** Nothing was committed. The proposal shows what would happen now. */
  | { readonly status: "changed"; readonly proposal: ProposalDetail };

export interface ProposalEngine {
  actionsFor(ctx: AuthorizedContext): readonly Action[];
  submit(pool: Pool, ctx: AuthorizedContext, agentName: string, request: SubmitRequest): Promise<{ readonly created: boolean; readonly proposal: ProposalDetail }>;
  list(pool: Pool, ctx: AuthorizedContext, status?: ProposalStatus): Promise<{ readonly proposals: readonly ProposalSummary[]; readonly more: boolean }>;
  get(pool: Pool, ctx: AuthorizedContext, id: string): Promise<ProposalDetail>;
  approve(pool: Pool, ctx: AuthorizedContext, id: string, version: number): Promise<ApprovalResult>;
  reject(pool: Pool, ctx: AuthorizedContext, id: string, reason?: string): Promise<void>;
  withdraw(pool: Pool, ctx: AuthorizedContext, id: string): Promise<void>;
  /**
   * The proposals this reader may see that are about one of `records`, or have one of `ids`. The same
   * rule as `list` and `get`: a proposal they may not see is not returned, whatever its state.
   */
  onRecords(db: OzenoDb, ctx: AuthorizedContext, about: { readonly records: readonly RecordRef[]; readonly ids?: readonly string[] }): Promise<readonly ProposalOnRecord[]>;
}

/** Agents with a submission running in this process. */
const submitting = new WeakMap<Pool, Set<string>>();

async function oneAtATime<T>(pool: Pool, agentId: string, work: () => Promise<T>): Promise<T> {
  const running = submitting.get(pool) ?? new Set<string>();
  submitting.set(pool, running);
  if (running.has(agentId)) {
    throw new TooManyProposalsError("This agent already has a submission running. Wait for it to finish, then send this one again");
  }
  running.add(agentId);
  try {
    return await work();
  } finally {
    running.delete(agentId);
  }
}

function requireAgent(ctx: AuthorizedContext): string {
  if (ctx.actorType !== "agent" || ctx.agentId === undefined) {
    throw new PermissionDeniedError("Only an agent can do this");
  }
  return ctx.agentId;
}

function requirePerson(ctx: AuthorizedContext): void {
  if (ctx.actorType !== "human" || ctx.agentId !== undefined) {
    throw new PermissionDeniedError("Only a signed-in person can do this");
  }
}

const currentStatus = sql<ProposalStatus>`CASE WHEN ${proposals.status} = 'pending' AND ${proposals.expiresAt} <= now() THEN 'expired' ELSE ${proposals.status} END`;
const columns = { row: proposals, status: currentStatus };
type LoadedRow = { readonly row: typeof proposals.$inferSelect; readonly status: ProposalStatus };

const iso = (value: string): string => new Date(value).toISOString();

export function createProposalEngine(config: { readonly actions: readonly Action[]; readonly tables: TableRules }): ProposalEngine {
  const registry = new Map(config.actions.map((action) => [action.name, action]));
  if (registry.size !== config.actions.length) {
    throw new Error("Two actions share a name");
  }
  const { tables } = config;

  const actionsFor = (ctx: AuthorizedContext) =>
    config.actions.filter((action) => action.permissions.every((permission) => ctx.permissions.has(permission)));

  const scope = (ctx: AuthorizedContext) => and(eq(proposals.tenantId, ctx.tenantId), eq(proposals.companyId, ctx.companyId));

  /** Agents see their own. People see what they could run themselves. */
  const visible = (ctx: AuthorizedContext) =>
    ctx.actorType === "agent"
      ? and(scope(ctx), eq(proposals.agentId, requireAgent(ctx)))
      : and(scope(ctx), inArray(proposals.action, actionsFor(ctx).map((action) => action.name)));

  async function load(db: OzenoDb, ctx: AuthorizedContext, id: string): Promise<LoadedRow> {
    const [found] = await db.select(columns).from(proposals).where(and(visible(ctx), eq(proposals.id, id)));
    if (found === undefined) {
      throw new RecordNotFoundError("Proposal not found");
    }
    return found;
  }

  function requirePending(loaded: LoadedRow): void {
    if (loaded.status !== "pending") {
      throw new ProposalConflictError(`This proposal is already ${loaded.status}`);
    }
  }

  async function latestPreview(db: OzenoDb, ctx: AuthorizedContext, id: string) {
    const [preview] = await db
      .select()
      .from(proposalPreviews)
      .where(and(eq(proposalPreviews.tenantId, ctx.tenantId), eq(proposalPreviews.companyId, ctx.companyId), eq(proposalPreviews.proposalId, id)))
      .orderBy(desc(proposalPreviews.version))
      .limit(1);
    if (preview === undefined) {
      throw new Error("Proposal has no preview");
    }
    return preview;
  }

  function summary(ctx: AuthorizedContext, { row, status }: LoadedRow): ProposalSummary {
    const action = registry.get(row.action);
    return {
      id: row.id,
      action: row.action,
      title: action?.title ?? row.action,
      module: action?.module ?? "",
      subject: action !== undefined && ctx.permissions.has(`${action.module}:read` as Permission) ? row.subject : null,
      agent: { id: row.agentId, name: row.agentName },
      reason: row.reason,
      status,
      createdAt: iso(row.createdAt),
      expiresAt: iso(row.expiresAt),
      decidedBy: row.decidedBy,
      decidedAt: row.decidedAt === null ? null : iso(row.decidedAt),
      decisionReason: row.decisionReason,
    };
  }

  async function detail(db: OzenoDb, ctx: AuthorizedContext, id: string): Promise<ProposalDetail> {
    const loaded = await load(db, ctx, id);
    const preview = await latestPreview(db, ctx, id);
    const input: unknown = JSON.parse(loaded.row.input);
    return {
      ...summary(ctx, loaded),
      input,
      preview: {
        version: preview.version,
        createdAt: iso(preview.createdAt),
        ...presentChanges(preview.changes, loaded.row.input, tables, ctx.permissions),
      },
    };
  }

  async function addPreview(db: OzenoDb, ctx: AuthorizedContext, id: string, version: number, changes: readonly RecordedChange[], hash: string) {
    await db.execute(
      sql`INSERT INTO ozeno.proposal_previews (tenant_id, company_id, proposal_id, version, changes, hash)
          VALUES (${ctx.tenantId}, ${ctx.companyId}, ${id}, ${version}, ${JSON.stringify(changes)}::jsonb, ${hash})`,
    );
  }

  /** Runs the action after a savepoint. The caller keeps the writes or rolls back to it. */
  async function trial(db: OzenoDb, ctx: AuthorizedContext, prepared: PreparedAction, origin?: RunOrigin) {
    await db.execute(sql`SAVEPOINT trial`);
    const { result, changes: recorded } = await recordChanges(db, () => prepared.run(db, ctx, origin));
    const changes = netChanges(recorded, tables);
    if (changes.length === 0) {
      throw new EmptyProposalError();
    }
    return { result, changes, hash: fingerprint(changes, prepared.input, tables) };
  }

  async function decide(
    db: OzenoDb,
    ctx: AuthorizedContext,
    row: LoadedRow["row"],
    status: "approved" | "rejected" | "withdrawn",
    event: { readonly action: string; readonly payload: unknown },
    reason?: string,
  ): Promise<void> {
    await db
      .update(proposals)
      .set({ status, decidedBy: ctx.actorId, decidedAt: sql`now()`, decisionReason: reason ?? null })
      .where(and(scope(ctx), eq(proposals.id, row.id)));
    await appendAuditRow(db, { ...ctx, agentId: row.agentId }, { entity: "proposal", recordId: row.id, ...event });
  }

  return {
    actionsFor,

    async submit(pool, ctx, agentName, request) {
      const agentId = requireAgent(ctx);
      const action = registry.get(request.action);
      if (action === undefined) {
        throw new RecordNotFoundError("No such action");
      }
      assertPermitted(ctx, action.permissions);
      const prepared = action.prepare(request.input);
      const key = request.idempotencyKey ?? null;
      return oneAtATime(pool, agentId, () =>
        withCompanyTransaction(pool, ctx, async (db) => {
          const own = and(scope(ctx), eq(proposals.agentId, agentId));
          if (key !== null) {
            const [earlier] = await db.select().from(proposals).where(and(own, eq(proposals.idempotencyKey, key)));
            if (earlier !== undefined) {
              if (earlier.action !== action.name || earlier.input !== prepared.input) {
                throw new ProposalConflictError("This idempotency key was used for a different proposal");
              }
              return { created: false, proposal: await detail(db, ctx, earlier.id) };
            }
          }
          const pending = await db.$count(proposals, and(own, eq(proposals.status, "pending"), sql`${proposals.expiresAt} > now()`));
          if (pending >= MAX_PENDING_PER_AGENT) {
            throw new TooManyProposalsError(`This agent already has ${MAX_PENDING_PER_AGENT} pending proposals`);
          }
          const { changes, hash } = await trial(db, ctx, prepared);
          await db.execute(sql`ROLLBACK TO SAVEPOINT trial`);
          const subject = (await prepared.subject(db, ctx)).slice(0, MAX_SUBJECT);
          const about = await prepared.records(db, ctx);
          const id = randomUUID();
          await db.execute(
            sql`INSERT INTO ozeno.proposals (tenant_id, company_id, id, agent_id, agent_name, action, input, subject, reason, idempotency_key)
                VALUES (${ctx.tenantId}, ${ctx.companyId}, ${id}, ${agentId}, ${agentName}, ${action.name}, ${prepared.input}, ${subject}, ${request.reason ?? null}, ${key})`,
          );
          await addPreview(db, ctx, id, 1, changes, hash);
          // One row for each record, whichever step was named first.
          const records = [...new Map(about.map((record) => [JSON.stringify([record.entity, record.recordId]), record])).values()];
          if (records.length > 0) {
            await db.insert(proposalSubjects).values(
              records.map((record) => ({ tenantId: ctx.tenantId, companyId: ctx.companyId, proposalId: id, entity: record.entity, recordId: record.recordId, step: record.step })),
            );
          }
          await appendAuditRow(db, ctx, { entity: "proposal", recordId: id, action: "submit", payload: { command: action.name, version: 1, hash } });
          return { created: true, proposal: await detail(db, ctx, id) };
        }),
      );
    },

    list(pool, ctx, status) {
      return withCompanyRead(pool, ctx, async (db) => {
        const rows = await db
          .select(columns)
          .from(proposals)
          .where(and(visible(ctx), status === undefined ? undefined : sql`${currentStatus} = ${status}`))
          .orderBy(sql`${currentStatus} <> 'pending'`, desc(proposals.createdAt), desc(proposals.id))
          .limit(LIST_LIMIT + 1);
        return { proposals: rows.slice(0, LIST_LIMIT).map((row) => summary(ctx, row)), more: rows.length > LIST_LIMIT };
      });
    },

    get: (pool, ctx, id) => withCompanyRead(pool, ctx, (db) => detail(db, ctx, id)),

    async approve(pool, ctx, id, version) {
      requirePerson(ctx);
      return withCompanyTransaction<ApprovalResult>(pool, ctx, async (db) => {
        const loaded = await load(db, ctx, id);
        const { row } = loaded;
        requirePending(loaded);
        const action = registry.get(row.action);
        if (action === undefined) {
          throw new RecordNotFoundError("Proposal not found");
        }
        assertPermitted(ctx, action.permissions);
        const active = await db.execute<{ ok: boolean }>(
          sql`SELECT ozeno_auth.agent_is_active(${row.agentId}, ${ctx.tenantId}, ${ctx.companyId}) AS ok`,
        );
        if (active.rows[0]?.ok !== true) {
          throw new ProposalConflictError("The agent was revoked or has expired, so its proposal can only be rejected");
        }
        const preview = await latestPreview(db, ctx, id);
        if (preview.version !== version) {
          return { status: "changed", proposal: await detail(db, ctx, id) };
        }
        const { result, changes, hash } = await trial(db, { ...ctx, agentId: row.agentId }, action.prepare(JSON.parse(row.input)), { proposalId: row.id });
        if (hash !== preview.hash) {
          await db.execute(sql`ROLLBACK TO SAVEPOINT trial`);
          await addPreview(db, ctx, id, version + 1, changes, hash);
          return { status: "changed", proposal: await detail(db, ctx, id) };
        }
        await decide(db, ctx, row, "approved", { action: "approve", payload: { version, hash } });
        return { status: "approved", result };
      });
    },

    async reject(pool, ctx, id, reason) {
      requirePerson(ctx);
      await withCompanyTransaction(pool, ctx, async (db) => {
        const loaded = await load(db, ctx, id);
        requirePending(loaded);
        await decide(db, ctx, loaded.row, "rejected", { action: "reject", payload: {} }, reason);
      });
    },

    async withdraw(pool, ctx, id) {
      requireAgent(ctx);
      await withCompanyTransaction(pool, ctx, async (db) => {
        const loaded = await load(db, ctx, id);
        requirePending(loaded);
        await decide(db, ctx, loaded.row, "withdrawn", { action: "withdraw", payload: {} });
      });
    },

    async onRecords(db, ctx, about) {
      const pairs = about.records.map((record) => sql`(${record.entity}, ${record.recordId})`);
      const named = (about.ids ?? []).map((id) => sql`${id}`);
      if (pairs.length === 0 && named.length === 0) {
        return [];
      }
      const aboutRecord =
        pairs.length === 0
          ? sql`false`
          : sql`${proposals.id} IN (SELECT s.proposal_id FROM ozeno.proposal_subjects s
                                     WHERE s.tenant_id = ${ctx.tenantId} AND s.company_id = ${ctx.companyId}
                                       AND (s.entity, s.record_id) IN (${sql.join(pairs, sql`, `)}))`;
      const rows = await db
        .select({
          ...columns,
          // Read by the index on (entity, record_id, seq), not from the company's whole history.
          seq: sql<string | null>`(SELECT min(e.seq) FROM ozeno.audit_events e
                                    WHERE e.tenant_id = ${ctx.tenantId} AND e.company_id = ${ctx.companyId}
                                      AND e.entity = 'proposal' AND e.record_id = ${proposals.id} AND e.action = 'submit')`,
        })
        .from(proposals)
        .where(and(visible(ctx), named.length === 0 ? aboutRecord : sql`(${aboutRecord} OR ${proposals.id} IN (${sql.join(named, sql`, `)}))`));
      if (rows.length === 0) {
        return [];
      }
      const subjects = await db
        .select()
        .from(proposalSubjects)
        .where(and(eq(proposalSubjects.tenantId, ctx.tenantId), eq(proposalSubjects.companyId, ctx.companyId), inArray(proposalSubjects.proposalId, rows.map(({ row }) => row.id))));
      return rows.flatMap((found) =>
        found.seq === null
          ? []
          : [
              {
                ...summary(ctx, found),
                seq: Number(found.seq),
                records: subjects
                  .filter((subject) => subject.proposalId === found.row.id)
                  .map((subject) => ({ entity: subject.entity, recordId: subject.recordId, step: subject.step as ProposalStep })),
              },
            ],
      );
    },
  };
}
