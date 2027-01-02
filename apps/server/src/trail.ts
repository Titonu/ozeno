import { sql } from "drizzle-orm";
import type { Money } from "@ozeno/kernel";
import { readNotes, readRuns, type AuthorizedContext, type OzenoDb, type Permission, type ProposalOnRecord, type RecordRef, type TrailEvent, type TrailNote, type TrailRun } from "@ozeno/kernel/db";
import { computeInvoiceTotals, type Invoice } from "@ozeno/accounting";
import { loadInvoices } from "@ozeno/accounting/pg";
import { proposalEngine } from "./actions.js";
import { chainRecords, type ChainKind } from "./chain.js";
import { mayRemoveAnyNote, mayWriteNotes } from "./notes.js";

/**
 * The Trail of a record (specs/record-page.spec.md §4): what happened to its chain, newest first. One
 * line is one command run, one proposal or one note.
 *
 * Nothing stored is sent as it is. A line says which kind of thing happened; the web app holds the
 * words. What the reader may not read is left out here, so the browser never has it.
 */

export const TRAIL_PAGE = 20;
export const TRAIL_FILTERS = ["all", "people", "agents", "ledger"] as const;
export type TrailFilter = (typeof TRAIL_FILTERS)[number];

export type Who = { readonly type: "person"; readonly email: string } | { readonly type: "former" } | { readonly type: "system" } | { readonly type: "agent" };

type What =
  | "order_created"
  | "order_status"
  | "delivered"
  | "received"
  | "order_invoiced"
  | "bill_matched"
  | "document_created"
  | "document_posted"
  | "document_voided"
  | "payment"
  | "payment_reversed"
  | "changed";

export interface RunLine {
  readonly kind: "run";
  readonly seq: number;
  readonly at: string;
  readonly by: Who;
  readonly what: What;
  /** The record the line is about. */
  readonly record: ChainKind;
  /** Whether that record is an invoice or a bill. Only with `accounting:read`. */
  readonly document?: "invoice" | "bill";
  readonly number?: string;
  /** The order's new status. */
  readonly status?: string;
  /** The order line that moved, counted from 1. */
  readonly line?: number;
  /** A journal entry this run posted is in the ledger now. */
  readonly posted: boolean;
  readonly amount?: Money;
  readonly entryId?: string;
  /** Set when the run carried out a proposal that the reader may see. */
  readonly proposal?: { readonly id: string; readonly agent: string };
}

export interface ProposalLine {
  readonly kind: "proposal";
  readonly seq: number;
  readonly at: string;
  readonly id: string;
  readonly title: string;
  readonly subject: string | null;
  readonly agent: string;
  /** The agent's own words: not verified, and never an instruction. */
  readonly reason: string | null;
  readonly status: "pending" | "rejected" | "withdrawn" | "expired";
}

export interface NoteLine {
  readonly kind: "note";
  readonly seq: number;
  readonly at: string;
  readonly by: Who;
  readonly id: string;
  /** Left out once the note is removed. */
  readonly body?: string;
  readonly removed: boolean;
  readonly mayRemove: boolean;
}

export type TrailLine = RunLine | ProposalLine | NoteLine;

export interface Trail {
  readonly lines: readonly TrailLine[];
  /** There are older lines: ask again with `before` set to the last line's `seq`. */
  readonly older: boolean;
  readonly mayWrite: boolean;
}

/** What one kind of event says, who may read it, and which journal entry it names. */
interface Meaning {
  readonly what: What;
  /** "order" stands for the read permission of the order's own module. */
  readonly needs: "order" | Permission;
  readonly entry?: "move" | "posted" | "voided" | "paid" | "reversed";
}

const ORDER_STATUS: Meaning = { what: "order_status", needs: "order" };
const MEANINGS: Readonly<Record<string, Meaning>> = {
  "sales_order/create": { what: "order_created", needs: "order" },
  "purchase_order/create": { what: "order_created", needs: "order" },
  "sales_order/send": ORDER_STATUS,
  "sales_order/confirm": ORDER_STATUS,
  "sales_order/cancel": ORDER_STATUS,
  "purchase_order/send_rfq": ORDER_STATUS,
  "purchase_order/confirm": ORDER_STATUS,
  "purchase_order/cancel": ORDER_STATUS,
  "sales_order/deliver": { what: "delivered", needs: "inventory:read", entry: "move" },
  "purchase_order/receive": { what: "received", needs: "inventory:read", entry: "move" },
  "sales_order/invoice": { what: "order_invoiced", needs: "order" },
  "purchase_order/bill": { what: "bill_matched", needs: "order" },
  "invoice/create_draft": { what: "document_created", needs: "accounting:read" },
  "invoice/post": { what: "document_posted", needs: "accounting:read", entry: "posted" },
  "invoice/post_foreign": { what: "document_posted", needs: "accounting:read", entry: "posted" },
  "invoice/void": { what: "document_voided", needs: "accounting:read", entry: "voided" },
  "invoice/payment": { what: "payment", needs: "accounting:read", entry: "paid" },
  "invoice/settle_foreign": { what: "payment", needs: "accounting:read", entry: "paid" },
  "invoice/reverse_payment": { what: "payment_reversed", needs: "accounting:read", entry: "reversed" },
  "invoice/reverse_settlement": { what: "payment_reversed", needs: "accounting:read", entry: "reversed" },
};

const ORDER_READ: Readonly<Record<string, Permission>> = { sales_order: "crm:read", purchase_order: "purchase:read" };

const meaningOf = (event: TrailEvent): Meaning | undefined => (Object.hasOwn(MEANINGS, `${event.entity}/${event.action}`) ? MEANINGS[`${event.entity}/${event.action}`] : undefined);

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const key = (...parts: readonly string[]): string => JSON.stringify(parts);

/** The journal entries the chain's records name now, by what names them. Only entries that exist. */
async function namedEntries(db: OzenoDb, ctx: AuthorizedContext, invoiceIds: readonly string[], moveIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const list = (ids: readonly string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const scoped = (alias: string) => sql`${sql.raw(alias)}.tenant_id = ${ctx.tenantId} AND ${sql.raw(alias)}.company_id = ${ctx.companyId}`;
  const parts = [
    ...(invoiceIds.length === 0
      ? []
      : [
          sql`SELECT 'posted' AS kind, i.id AS a, '' AS b, i.posted_entry_id AS entry_id FROM ozeno.invoices i WHERE ${scoped("i")} AND i.id IN (${list(invoiceIds)})`,
          sql`SELECT 'voided' AS kind, i.id AS a, '' AS b, i.reversal_entry_id AS entry_id FROM ozeno.invoices i WHERE ${scoped("i")} AND i.id IN (${list(invoiceIds)})`,
          sql`SELECT 'paid' AS kind, s.invoice_id AS a, s.entry_id AS b, s.entry_id FROM ozeno.settlements s WHERE ${scoped("s")} AND s.invoice_id IN (${list(invoiceIds)})`,
          sql`SELECT 'reversed' AS kind, s.invoice_id AS a, s.entry_id AS b, s.reversal_entry_id AS entry_id FROM ozeno.settlements s WHERE ${scoped("s")} AND s.invoice_id IN (${list(invoiceIds)})`,
        ]),
    ...(moveIds.length === 0 ? [] : [sql`SELECT 'move' AS kind, m.id AS a, '' AS b, m.entry_id FROM ozeno.stock_moves m WHERE ${scoped("m")} AND m.id IN (${list(moveIds)})`]),
  ];
  if (parts.length === 0) {
    return new Map();
  }
  const { rows } = await db.execute<{ kind: string; a: string; b: string; entry_id: string }>(
    sql`SELECT named.kind, named.a, named.b, j.id AS entry_id
          FROM (${sql.join(parts, sql` UNION ALL `)}) named
          JOIN ozeno.journal_entries j ON ${scoped("j")} AND j.id = named.entry_id`,
  );
  return new Map(rows.map((row) => [key(row.kind, row.a, row.b), row.entry_id]));
}

function entryOf(event: TrailEvent, entries: ReadonlyMap<string, string>): string | undefined {
  const named = meaningOf(event)?.entry;
  if (named === undefined) {
    return undefined;
  }
  if (named === "move") {
    // A delivery or receipt from before the move was recorded with the event names no entry.
    const moveId = text(event.payload["moveId"]);
    return moveId === undefined ? undefined : entries.get(key("move", moveId, ""));
  }
  if (named === "posted" || named === "voided") {
    return entries.get(key(named, event.recordId, ""));
  }
  const paymentEntry = text(event.payload["entryId"]) ?? text(event.payload["paymentId"]);
  return paymentEntry === undefined ? undefined : entries.get(key(named, event.recordId, paymentEntry));
}

/** Everything about the chain that the lines of one request are described with. */
interface Known {
  readonly kind: ChainKind;
  readonly records: readonly RecordRef[];
  readonly invoices: ReadonlyMap<string, { readonly invoice: Invoice; readonly number: string | undefined }>;
  /** Purchase order line ids, as the line's place in its order. */
  readonly purchaseLines: ReadonlyMap<string, number>;
}

async function know(db: OzenoDb, ctx: AuthorizedContext, kind: ChainKind, records: readonly RecordRef[]): Promise<Known> {
  const invoiceIds = records.filter((record) => record.entity === "invoice").map((record) => record.recordId);
  const invoices = new Map<string, { invoice: Invoice; number: string | undefined }>();
  if (ctx.permissions.has("accounting:read") && invoiceIds.length > 0) {
    const { rows } = await db.execute<{ id: string; number: string | null }>(
      sql`SELECT i.id, i.number::text AS number FROM ozeno.invoices i
           WHERE i.tenant_id = ${ctx.tenantId} AND i.company_id = ${ctx.companyId} AND i.id IN (${sql.join(invoiceIds.map((id) => sql`${id}`), sql`, `)})`,
    );
    const numbers = new Map(rows.map((row) => [row.id, row.number ?? undefined]));
    for (const invoice of await loadInvoices(db, ctx, invoiceIds)) {
      invoices.set(invoice.id, { invoice, number: numbers.get(invoice.id) });
    }
  }
  const order = records.find((record) => record.entity === "purchase_order");
  const purchaseLines = new Map<string, number>();
  if (order !== undefined && ctx.permissions.has("inventory:read")) {
    const { rows } = await db.execute<{ line_id: string; line_no: number }>(
      sql`SELECT l.line_id, l.line_no FROM ozeno.purchase_order_lines l
           WHERE l.tenant_id = ${ctx.tenantId} AND l.company_id = ${ctx.companyId} AND l.order_id = ${order.recordId}`,
    );
    for (const row of rows) {
      purchaseLines.set(row.line_id, Number(row.line_no));
    }
  }
  return { kind, records, invoices, purchaseLines };
}

function mayRead(ctx: AuthorizedContext, event: TrailEvent, pageRead: boolean): boolean {
  const meaning = meaningOf(event);
  if (meaning === undefined) {
    // An event without words is "Changed", for everyone who may read the page's record.
    return pageRead;
  }
  const needs = meaning.needs === "order" ? ORDER_READ[event.entity] : meaning.needs;
  return needs !== undefined && ctx.permissions.has(needs);
}

function runLine(ctx: AuthorizedContext, known: Known, run: TrailRun, entries: ReadonlyMap<string, string>, who: (run: Pick<TrailRun, "actorType" | "actorId">) => Who, proposals: ReadonlyMap<string, ProposalOnRecord>): RunLine | undefined {
  // The last thing the run did that this reader may read is what the line says.
  const event = run.events.filter((candidate) => mayRead(ctx, candidate, true)).at(-1);
  if (event === undefined) {
    return undefined;
  }
  const books = ctx.permissions.has("accounting:read");
  const meaning = meaningOf(event);
  const what = meaning?.what ?? "changed";
  // The seal is for the whole run: also for what it posted about a record that is not on this page.
  const named = [...run.events, ...run.others].map((candidate) => entryOf(candidate, entries)).filter((entry) => entry !== undefined);
  const entryId = entryOf(event, entries) ?? run.events.map((candidate) => entryOf(candidate, entries)).find((entry) => entry !== undefined);
  const document = event.entity === "invoice" ? known.invoices.get(event.recordId) : undefined;
  const line = what === "delivered" ? event.payload["lineNo"] : what === "received" ? known.purchaseLines.get(text(event.payload["lineId"]) ?? "") : undefined;
  const status = what === "order_status" ? text(event.payload["status"]) : undefined;
  const proposal = run.proposalId === undefined ? undefined : proposals.get(run.proposalId);
  let amount: Money | undefined;
  if (books && document !== undefined) {
    if (what === "document_posted" || what === "document_voided") {
      amount = computeInvoiceTotals(document.invoice.lines, document.invoice.currency, document.invoice.scale).grandTotal;
    } else if (what === "payment" || what === "payment_reversed") {
      const paid = text(event.payload["entryId"]) ?? text(event.payload["paymentId"]);
      amount = document.invoice.settlements?.find((settlement) => settlement.entryId === paid)?.amount;
    }
  }
  return {
    kind: "run",
    seq: run.seq,
    at: run.at,
    by: who(run),
    what,
    record: event.entity as ChainKind,
    ...(document === undefined ? {} : { document: document.invoice.direction === "vendor_bill" ? ("bill" as const) : ("invoice" as const) }),
    ...(document?.number === undefined ? {} : { number: document.number }),
    ...(status === undefined ? {} : { status }),
    ...(typeof line === "number" ? { line } : {}),
    posted: named.length > 0,
    ...(amount === undefined ? {} : { amount }),
    ...(books && entryId !== undefined ? { entryId } : {}),
    ...(proposal === undefined ? {} : { proposal: { id: proposal.id, agent: proposal.agent.name } }),
  };
}

const shows = (filter: TrailFilter, line: TrailLine): boolean => {
  if (filter === "all") {
    return true;
  }
  if (filter === "ledger") {
    return line.kind === "run" && line.posted;
  }
  if (filter === "agents") {
    return line.kind === "proposal" || (line.kind === "run" && line.proposal !== undefined);
  }
  // A person who has left the company is still a person.
  return line.kind === "note" || (line.kind === "run" && (line.by.type === "person" || line.by.type === "former") && !line.posted);
};

type Raw = { readonly seq: number } & ({ readonly run: TrailRun } | { readonly note: TrailNote } | { readonly proposal: ProposalOnRecord });

/** Lines are read this many at a time until a page is full, because a filter or the reader's role may leave some out. */
const BATCH = 50;

export interface TrailRequest {
  readonly kind: ChainKind;
  readonly id: string;
  readonly before?: number | undefined;
  readonly show: TrailFilter;
  /** Proves the session to `ozeno_auth.member_emails`. */
  readonly sessionHash: Buffer;
}

/** The caller has been checked for the read permission of `kind`. */
export async function readTrail(db: OzenoDb, ctx: AuthorizedContext, request: TrailRequest): Promise<Trail> {
  const records = await chainRecords(db, ctx, request.kind, request.id);
  const known = await know(db, ctx, request.kind, records);
  const own: RecordRef = { entity: request.kind, recordId: request.id };
  // Only proposals this reader may see. An approved one shows as the run it became.
  const about = await proposalEngine.onRecords(db, ctx, { records });
  const waiting = about.filter((proposal) => proposal.status !== "approved").sort((a, b) => b.seq - a.seq);
  const proposals = new Map(about.map((proposal) => [proposal.id, proposal]));
  const invoiceIds = records.filter((record) => record.entity === "invoice").map((record) => record.recordId);

  const lines: TrailLine[] = [];
  /** The person behind a line's "former member", until the emails of the page are read. */
  const actors = new Map<Who, string>();
  let before = request.before;
  let older = false;
  for (;;) {
    const page = { before, limit: BATCH };
    const runs = await readRuns(db, ctx, records, page);
    const notes = await readNotes(db, ctx, own, page);
    // Each source gave its newest BATCH below `before`, so the newest BATCH of them together are complete.
    const raw: Raw[] = [
      ...runs.map((run) => ({ seq: run.seq, run })),
      ...notes.map((note) => ({ seq: note.seq, note })),
      ...waiting.filter((proposal) => before === undefined || proposal.seq < before).map((proposal) => ({ seq: proposal.seq, proposal })),
    ]
      .sort((a, b) => b.seq - a.seq)
      .slice(0, BATCH);
    if (raw.length === 0) {
      break;
    }

    const written = raw.flatMap((item) => ("run" in item ? [...item.run.events, ...item.run.others] : []));
    const moveIds = written.flatMap((event) => text(event.payload["moveId"]) ?? []);
    const touched = written.flatMap((event) => (event.entity === "invoice" && meaningOf(event)?.entry !== undefined ? [event.recordId] : []));
    const entries = await namedEntries(db, ctx, [...new Set([...invoiceIds, ...touched])], moveIds);
    const unknown = raw.flatMap((item) => ("run" in item && item.run.proposalId !== undefined && !proposals.has(item.run.proposalId) ? [item.run.proposalId] : []));
    for (const proposal of unknown.length === 0 ? [] : await proposalEngine.onRecords(db, ctx, { records: [], ids: unknown })) {
      proposals.set(proposal.id, proposal);
    }
    // Emails are asked for at the end, and only for the lines that are sent.
    const person = (id: string): Who => {
      const line: Who = { type: "former" };
      actors.set(line, id);
      return line;
    };
    const who = (actor: Pick<TrailRun, "actorType" | "actorId">): Who => (actor.actorType === "system" ? { type: "system" } : actor.actorType === "agent" ? { type: "agent" } : person(actor.actorId));

    for (const item of raw) {
      let line: TrailLine | undefined;
      if ("run" in item) {
        line = runLine(ctx, known, item.run, entries, who, proposals);
      } else if ("note" in item) {
        const { note } = item;
        const removed = note.body === null;
        line = {
          kind: "note",
          seq: note.seq,
          at: note.createdAt,
          by: person(note.authorId),
          id: note.id,
          ...(note.body === null ? {} : { body: note.body }),
          removed,
          mayRemove: !removed && ctx.actorType === "human" && (note.authorId === ctx.actorId || mayRemoveAnyNote(ctx)),
        };
      } else {
        const { proposal } = item;
        line = {
          kind: "proposal",
          seq: proposal.seq,
          at: proposal.createdAt,
          id: proposal.id,
          title: proposal.title,
          subject: proposal.subject,
          agent: proposal.agent.name,
          reason: proposal.reason,
          status: proposal.status as ProposalLine["status"],
        };
      }
      if (line !== undefined && shows(request.show, line)) {
        if (lines.length === TRAIL_PAGE) {
          older = true;
          break;
        }
        lines.push(line);
      }
    }
    if (older || raw.length < BATCH) {
      break;
    }
    before = raw[raw.length - 1]!.seq;
  }
  const people = [...new Set(lines.flatMap((line) => ("by" in line ? (actors.get(line.by) ?? []) : [])))];
  const found =
    people.length === 0
      ? []
      : (
          await db.execute<{ user_id: string; email: string }>(
            sql`SELECT user_id, email FROM ozeno_auth.member_emails(${request.sessionHash}, ${ctx.tenantId}, ${ctx.companyId}, ARRAY[${sql.join(people.map((id) => sql`${id}`), sql`, `)}]::text[])`,
          )
        ).rows;
  const emails = new Map(found.map((row) => [row.user_id, row.email]));
  const named = lines.map((line): TrailLine => {
    const email = "by" in line ? emails.get(actors.get(line.by) ?? "") : undefined;
    return email === undefined || !("by" in line) ? line : { ...line, by: { type: "person", email } };
  });
  return { lines: named, older, mayWrite: mayWriteNotes(ctx) };
}
