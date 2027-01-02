import { z } from "zod";
import { sql } from "drizzle-orm";
import { PermissionDeniedError } from "@ozeno/kernel";
import { addNote, defineCommand, MAX_NOTE_LENGTH, RecordNotFoundError, removeNote, type AuthorizedContext, type CommandDefinition, type OzenoDb } from "@ozeno/kernel/db";
import { CHAIN_KINDS, CHAIN_PERMISSION, type ChainKind } from "./chain.js";
import { newId, recordId } from "./inputs.js";

/**
 * Notes on a record (specs/record-page.spec.md §4). People write them for each other. These commands
 * are not in the action registry, so an agent can neither propose a note nor read one.
 */

const TABLES: Readonly<Record<ChainKind, string>> = { sales_order: "sales_orders", purchase_order: "purchase_orders", invoice: "invoices" };
const WORDS: Readonly<Record<ChainKind, string>> = { sales_order: "sales order", purchase_order: "purchase order", invoice: "invoice" };

/** Everyone but a role that can only read. */
export function mayWriteNotes(ctx: AuthorizedContext): boolean {
  return ctx.actorType === "human" && [...ctx.permissions].some((permission) => !permission.endsWith(":read"));
}

export function mayRemoveAnyNote(ctx: AuthorizedContext): boolean {
  return ctx.permissions.has("members:manage");
}

async function requireRecord(db: OzenoDb, ctx: AuthorizedContext, kind: ChainKind, id: string): Promise<void> {
  const { rows } = await db.execute(
    sql`SELECT 1 FROM ${sql.raw(`ozeno.${TABLES[kind]}`)} r WHERE r.tenant_id = ${ctx.tenantId} AND r.company_id = ${ctx.companyId} AND r.id = ${id}`,
  );
  if (rows.length === 0) {
    throw new RecordNotFoundError(`This ${WORDS[kind]} was not found`);
  }
}

const addInput = z
  .object({
    id: newId,
    recordId,
    body: z.string().min(1).max(MAX_NOTE_LENGTH).refine((value) => value.trim().length > 0, "Write a note"),
  })
  .strict();

const removeInput = z.object({ recordId, noteId: recordId }).strict();

type AddNote = CommandDefinition<z.infer<typeof addInput>, { readonly id: string }>;
type RemoveNote = CommandDefinition<z.infer<typeof removeInput>, { readonly ok: true }>;

const commandsFor = (kind: ChainKind): { readonly add: AddNote; readonly remove: RemoveNote } => ({
  add: defineCommand({
    name: `note.add.${kind}`,
    permissions: [CHAIN_PERMISSION[kind]],
    input: addInput,
    // The audit log keeps that a note was written, never what it says.
    privateFields: ["body"],
    async run(db, ctx, input) {
      if (!mayWriteNotes(ctx)) {
        throw new PermissionDeniedError("Your role can read notes, and cannot write them", ["notes:write"]);
      }
      await requireRecord(db, ctx, kind, input.recordId);
      return addNote(db, ctx, { entity: kind, recordId: input.recordId, id: input.id, body: input.body });
    },
  }),
  remove: defineCommand({
    name: `note.remove.${kind}`,
    permissions: [CHAIN_PERMISSION[kind]],
    input: removeInput,
    async run(db, ctx, input) {
      await removeNote(db, ctx, { entity: kind, recordId: input.recordId, id: input.noteId, mayRemoveAny: mayRemoveAnyNote(ctx) });
      return { ok: true as const };
    },
  }),
});

export const NOTE_COMMANDS: Readonly<Record<ChainKind, { readonly add: AddNote; readonly remove: RemoveNote }>> = Object.fromEntries(
  CHAIN_KINDS.map((kind) => [kind, commandsFor(kind)]),
) as Record<ChainKind, { readonly add: AddNote; readonly remove: RemoveNote }>;
