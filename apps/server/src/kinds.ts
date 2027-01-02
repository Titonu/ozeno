import { CONTACT_KIND, type AuthorizedContext, type FieldType, type KindAction, type RecordField, type RecordKind } from "@ozeno/kernel/db";
import { PRODUCT_KIND } from "@ozeno/inventory/pg";

/**
 * The declared kinds of record (specs/declared-records.spec.md §2). A kind has no effect until it is listed
 * here: its actions take their inputs from this list, and its description is served from it.
 */
export const LISTED = { contact: CONTACT_KIND, product: PRODUCT_KIND } as const;

export const KINDS: ReadonlyMap<string, RecordKind> = new Map(Object.values(LISTED).map((kind): [string, RecordKind] => [kind.key, kind]));

/** One field as a form needs it. A company's own field will have the same shape, and says "company". */
export interface FieldDescription {
  readonly key: string;
  readonly from: "ozeno" | "company";
  readonly label: string;
  readonly hint?: string;
  readonly type: FieldType;
  readonly max?: number;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  readonly words?: { readonly yes: string; readonly no: string };
  readonly onCreate: RecordField["onCreate"];
  readonly onUpdate: { readonly rule: "optional" | "never"; readonly nullClears: boolean };
}

/** What the server sends about a kind (§5): its words and one ordered list of fields. */
export interface KindDescription {
  readonly key: string;
  readonly label: string;
  readonly plural: string;
  readonly module: string;
  /** The name of the record's id in an update's input. */
  readonly id: string;
  /** The key of the field that names one record. */
  readonly title: string;
  readonly intro?: string;
  /** The actions this caller may run, by name. Null for one the caller may not run. */
  readonly actions: { readonly create: string | null; readonly update: string | null };
  readonly fields: readonly FieldDescription[];
}

function describeField(field: RecordField): FieldDescription {
  return {
    key: field.key,
    from: "ozeno",
    label: field.label,
    ...(field.hint === undefined ? {} : { hint: field.hint }),
    type: field.type,
    ...("max" in field ? { max: field.max } : {}),
    ...(field.type === "choice" ? { options: field.options.map(({ value, word }) => ({ value, label: word })) } : {}),
    ...(field.type === "yes_no" ? { words: field.words } : {}),
    onCreate: field.onCreate,
    onUpdate: { rule: field.onUpdate.rule, nullClears: field.onUpdate.nullClears === true },
  };
}

/**
 * A kind as this caller may know it. The caller has been checked to hold one of the kind's read permissions.
 * It holds what a form shows and nothing else: no column, no permission and no word written for agents.
 */
export function describeKind(kind: RecordKind, ctx: AuthorizedContext): KindDescription {
  const runnable = (which: "create" | "update"): string | null => {
    const may = ({ permissions }: KindAction) => permissions.every((permission) => ctx.permissions.has(permission));
    return kind.actions.map((pair) => pair[which]).find(may)?.name ?? null;
  };
  return {
    key: kind.key,
    label: kind.label,
    plural: kind.plural,
    module: kind.module,
    id: kind.id.input,
    title: kind.title,
    ...(kind.intro === undefined ? {} : { intro: kind.intro }),
    actions: { create: runnable("create"), update: runnable("update") },
    fields: kind.fields.map(describeField),
  };
}
