import { z } from "zod";
import type { CreateInputOf, RecordField, RecordKind, UpdateInputOf } from "@ozeno/kernel/db";
import { idOf, isoDate, newId, text } from "./inputs.js";

/**
 * The inputs of a kind's create and update actions, worked out from its declaration
 * (specs/declared-records.spec.md §2). What a command does with them stays hand-written.
 */

export interface KindInputs<K extends RecordKind> {
  readonly create: z.ZodType<CreateInputOf<K>, unknown>;
  readonly update: z.ZodType<UpdateInputOf<K>, unknown>;
  /** The smaller input an agent may send for a new record. Left out when an agent may send every field. */
  readonly agentCreate?: z.ZodType<unknown, unknown>;
  /** The same for a change to a record. */
  readonly agentUpdate?: z.ZodType<unknown, unknown>;
  /** The fields the audit log records as set, never by value. Left out when there are none. */
  readonly privateFields?: readonly string[];
}

const CHANGES_NOTHING = "Change at least one field";
/** Shown with the whole input, because the schema alone cannot say it. */
const ONE_CHANGE = "Give the id and at least one field to change. Fields left out stay as they are.";
/** True when a field besides the record's own id is present. */
const changesSomething = (input: object): boolean => Object.values(input).filter((value) => value !== undefined).length > 1;

/** Decimal text, never a JSON number: up to 14 digits, then up to 6 decimals. */
const DECIMAL = /^-?\d{1,14}(?:\.\d{1,6})?$/;

function valueOf(field: RecordField): z.ZodType {
  switch (field.type) {
    case "text":
    case "phone":
      return text(field.max);
    case "email":
      return z.email().max(field.max);
    case "choice":
      return z.enum(field.options.map((option) => option.value));
    case "yes_no":
      return z.boolean();
    case "date":
      return isoDate;
    case "number":
      return z.string().regex(DECIMAL);
  }
}

function onCreate(field: RecordField): z.ZodType {
  const value = valueOf(field).describe(field.describe);
  return field.onCreate.rule === "optional" ? value.optional() : value;
}

function onUpdate(field: RecordField): z.ZodType {
  const words = field.describeUpdate ?? field.describe;
  return (field.onUpdate.nullClears === true ? valueOf(field).nullable() : valueOf(field)).describe(words).optional();
}

const created = (fields: readonly RecordField[]) => z.object({ id: newId, ...Object.fromEntries(fields.map((field) => [field.key, onCreate(field)])) }).strict();

const updated = (kind: RecordKind, fields: readonly RecordField[]) =>
  z
    .object({
      [kind.id.input]: idOf(`the ${kind.label.toLowerCase()}`, kind.id.from),
      ...Object.fromEntries(fields.map((field) => [field.key, onUpdate(field)])),
    })
    .strict()
    .refine(changesSomething, CHANGES_NOTHING)
    .describe(ONE_CHANGE);

export function inputsOf<const K extends RecordKind>(kind: K): KindInputs<K> {
  const creating = kind.fields.filter((field) => field.onCreate.rule !== "never");
  const updating = kind.fields.filter((field) => field.onUpdate.rule !== "never");
  const personal = kind.fields.filter((field) => field.personal === true).map((field) => field.key);
  const open = (fields: readonly RecordField[]) => fields.filter((field) => field.agentMaySend);
  return {
    // The one place the schema built from the declaration meets the types worked out from it. I-DREC-01 holds
    // both to the hand-written inputs: the schema by what it accepts, the types in the test's own compile.
    create: created(creating) as unknown as KindInputs<K>["create"],
    update: updated(kind, updating) as unknown as KindInputs<K>["update"],
    ...(open(creating).length === creating.length ? {} : { agentCreate: created(open(creating)) }),
    ...(open(updating).length === updating.length ? {} : { agentUpdate: updated(kind, open(updating)) }),
    ...(personal.length === 0 ? {} : { privateFields: personal }),
  };
}
