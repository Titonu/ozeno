/**
 * A kind of record, declared once (specs/declared-records.spec.md §2). The input of its create and update
 * actions, what an agent may send, what the audit log leaves out and its form all come from the declaration.
 * This file holds the shape only. A module declares its own kinds, and the server lists them.
 */

import type { Permission } from "./permissions.js";

export type FieldType = "text" | "choice" | "yes_no" | "number" | "date" | "email" | "phone";

/** One value of a choice, with the word a person sees for it. */
export interface FieldOption {
  readonly value: string;
  readonly word: string;
}

/** What a type needs besides its name: a length for text, the values of a choice, the two words of yes or no. */
type FieldShape =
  | { readonly type: "text" | "email" | "phone"; readonly max: number }
  | { readonly type: "choice"; readonly options: readonly [FieldOption, ...FieldOption[]] }
  | { readonly type: "yes_no"; readonly words: { readonly yes: string; readonly no: string } }
  | { readonly type: "number" | "date" };

interface FieldParts {
  /** The name in an input. */
  readonly key: string;
  /** The column it is stored in. */
  readonly column: string;
  /** What a person reads on the form. */
  readonly label: string;
  readonly hint?: string;
  /** What an agent reads in the tool's schema. */
  readonly describe: string;
  /** The same for an update, where it differs. */
  readonly describeUpdate?: string;
  /** `start` is the value a new form starts with. */
  readonly onCreate: { readonly rule: "required" | "optional" | "never"; readonly start?: string | boolean };
  /** `nullClears`: null removes the value. */
  readonly onUpdate: { readonly rule: "optional" | "never"; readonly nullClears?: boolean };
  /** The audit log records that it was set, never its value. */
  readonly personal?: boolean;
  /** Whether an agent's proposal may hold it. */
  readonly agentMaySend: boolean;
}

export type RecordField = FieldParts & FieldShape;

/** An action of a kind. Every listed permission must be held, as for any command. */
export interface KindAction {
  readonly name: string;
  readonly permissions: readonly Permission[];
}

export interface KindActions {
  readonly create: KindAction;
  readonly update: KindAction;
}

export interface RecordKind {
  readonly key: string;
  readonly label: string;
  readonly plural: string;
  /** Its name in the audit log and in the names a preview carries. It never changes. */
  readonly entity: string;
  /** Where it belongs in the menu and in previews. */
  readonly module: string;
  /** The table its records are in. */
  readonly table: string;
  /** The table its custom values are in, once it has one. */
  readonly values?: string;
  /** Its create and update actions. A kind has one pair for each permission that may write it. */
  readonly actions: readonly KindActions[];
  /** Any one of these permissions lets a caller read it. */
  readonly readable: readonly Permission[];
  /** `input` is the name of its id in an update's input, `from` the read an agent gets ids from. */
  readonly id: { readonly input: string; readonly from: string };
  /** The key of the field that names one record. */
  readonly title: string;
  /** The line a new form starts with. */
  readonly intro?: string;
  /** The built-in fields, in the order a form shows them. */
  readonly fields: readonly RecordField[];
  /** The columns of its table that no input sets. */
  readonly unset: readonly string[];
}

/** Text typed by a person follows from the type. */
export const typedByAPerson = (type: FieldType): boolean => type === "text" || type === "email" || type === "phone";

const KEY = /^[a-z][A-Za-z0-9]*$/;
const NAME = /^[a-z][a-z0-9_]*$/;

/**
 * The kind as it was declared, frozen, after the checks the type cannot make. Declare with
 * `as const satisfies RecordKind`, so that the inputs derived from it know each field by name.
 */
export function defineKind<const K extends RecordKind>(kind: K): K {
  const fail = (problem: string): never => {
    throw new Error(`Kind "${kind.key}": ${problem}`);
  };
  const twice = (values: readonly string[]): string | undefined => values.find((value, index) => values.indexOf(value) !== index);
  const keys = kind.fields.map((field) => field.key);
  const columns = [...kind.fields.map((field) => field.column), ...kind.unset];
  if (!NAME.test(kind.key) || !NAME.test(kind.entity) || !NAME.test(kind.table) || (kind.values !== undefined && !NAME.test(kind.values))) {
    fail("the key, entity and tables are lower-case names");
  }
  for (const name of [kind.id.input, ...keys]) {
    if (!KEY.test(name) || name === "id" || name === "custom" || name === "constructor" || name === "prototype") {
      fail(`"${name}" cannot be the name of an input`);
    }
  }
  const repeated = twice([kind.id.input, ...keys]) ?? twice(columns);
  if (repeated !== undefined) {
    fail(`"${repeated}" is declared twice`);
  }
  if (columns.some((column) => !NAME.test(column))) {
    fail("a column is a lower-case name");
  }
  if (!keys.includes(kind.title)) {
    fail(`the title "${kind.title}" is not one of its fields`);
  }
  if (kind.readable.length === 0) {
    fail("nobody could read it");
  }
  const actionNames = kind.actions.flatMap(({ create, update }) => [create, update]);
  if (twice(actionNames.map((action) => action.name)) !== undefined || actionNames.some((action) => action.permissions.length === 0)) {
    fail("each action has its own name and at least one permission");
  }
  for (const field of kind.fields) {
    const { start } = field.onCreate;
    if (field.type === "choice") {
      const values = field.options.map((option) => option.value);
      if (twice(values) !== undefined || (start !== undefined && !values.includes(String(start)))) {
        fail(`the choices of "${field.key}" are each listed once, and it starts with one of them`);
      }
    } else if (start !== undefined && typeof start !== (field.type === "yes_no" ? "boolean" : "string")) {
      fail(`"${field.key}" starts with a value of another type`);
    }
    if ("max" in field && !(Number.isInteger(field.max) && field.max > 0)) {
      fail(`"${field.key}" needs a length`);
    }
    if (field.onUpdate.nullClears === true && (field.onUpdate.rule === "never" || field.onCreate.rule === "required")) {
      fail(`"${field.key}" cannot be cleared: it is required, or never updated`);
    }
    if (field.onCreate.rule === "never" && field.onUpdate.rule === "never") {
      fail(`no action sets "${field.key}". Name its column in "unset"`);
    }
  }
  return deepFreeze(kind);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/* ---- The types of the inputs a declaration gives ---- */

type ValueOf<F> = F extends { readonly type: "yes_no" } ? boolean : F extends { readonly type: "choice"; readonly options: readonly { readonly value: infer V }[] } ? V : string;
type FieldsOf<K extends RecordKind, Rule> = Extract<K["fields"][number], Rule>;
type Plain<T> = { [P in keyof T]: T[P] };

/** What the kind's create action takes. `id` is the caller's own choice of the new record's id. */
export type CreateInputOf<K extends RecordKind> = Plain<
  { id?: string | undefined } & { [F in FieldsOf<K, { readonly onCreate: { readonly rule: "required" } }> as F["key"]]: ValueOf<F> } & {
    [F in FieldsOf<K, { readonly onCreate: { readonly rule: "optional" } }> as F["key"]]?: ValueOf<F> | undefined;
  }
>;

/** What the kind's update action takes: the record's id and the fields to change. */
export type UpdateInputOf<K extends RecordKind> = Plain<
  { [P in K["id"]["input"]]: string } & {
    [F in FieldsOf<K, { readonly onUpdate: { readonly rule: "optional" } }> as F["key"]]?:
      | ValueOf<F>
      | (F extends { readonly onUpdate: { readonly nullClears: true } } ? null : never)
      | undefined;
  }
>;
