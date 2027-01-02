import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineKind, ROLE_PERMISSIONS, typedByAPerson, type AuthorizedContext, type CreateInputOf, type Permission, type RecordKind, type UpdateInputOf } from "@ozeno/kernel/db";
import { COMMANDS, proposalEngine } from "../src/actions.js";
import { inputsOf } from "../src/kind-inputs.js";
import { describeKind, KINDS, LISTED } from "../src/kinds.js";
import { HAND_WRITTEN } from "./fixtures/hand-written-inputs.js";
import { COULD_NOT_SAY, SALES_ORDER_KIND } from "./fixtures/sales-order-kind.js";

/** specs/declared-records.spec.md §9, the invariants of PR A that need no database. */

const jsonSchema = (schema: z.ZodType): unknown => z.toJSONSchema(schema, { io: "input" });
const ctxWith = (permissions: readonly Permission[]): AuthorizedContext => ({ tenantId: "t", companyId: "c", actorType: "human", actorId: "u", permissions: new Set(permissions) });
const ALL: readonly Permission[] = [...ROLE_PERMISSIONS.owner];

/* The types of the derived inputs are worked out from the declaration. They must be the hand-written ones. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _types: readonly [
  Same<z.output<typeof HAND_WRITTEN.contact.create>, CreateInputOf<typeof LISTED.contact>>,
  Same<z.output<typeof HAND_WRITTEN.contact.update>, UpdateInputOf<typeof LISTED.contact>>,
  Same<z.output<typeof HAND_WRITTEN.product.create>, CreateInputOf<typeof LISTED.product>>,
  Same<z.output<typeof HAND_WRITTEN.product.update>, UpdateInputOf<typeof LISTED.product>>,
] = [true, true, true, true];

/** A description wherever Zod put it: on the property, or on the part of it that is not null. */
function words(property: unknown): unknown {
  const { description, anyOf } = property as { description?: string; anyOf?: readonly { description?: string }[] };
  return description ?? anyOf?.find((part) => part.description !== undefined)?.description;
}
function withoutWords(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutWords);
  }
  return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (key === "description" ? [] : [[key, withoutWords(item)]]))) : value;
}
/** The schema's rules, and apart from them its own words and the words of each property. */
function parts(schema: z.ZodType) {
  const json = jsonSchema(schema) as { description?: string; properties: Record<string, unknown> };
  return { rules: withoutWords(json), own: json.description, words: Object.fromEntries(Object.entries(json.properties).map(([key, property]) => [key, words(property)])) };
}

/** For each input name: values a caller would rightly send, and values that are near misses. */
const SAMPLES: Readonly<Record<string, { readonly good: readonly unknown[]; readonly bad: readonly unknown[] }>> = {
  id: { good: ["3f2b8c1e-7a44-4d0b-9c55-0e9d1a2b3c4d", "3F2B8C1E-7A44-4D0B-9C55-0E9D1A2B3C4D"], bad: ["not-a-uuid", ""] },
  contactId: { good: ["c-1", "x".repeat(200), " c 1 "], bad: ["", "x".repeat(201)] },
  productId: { good: ["p-1", "x".repeat(200), " p 1 "], bad: ["", "x".repeat(201)] },
  kind: { good: ["person", "organization"], bad: ["company", "Person", " person"] },
  name: { good: ["Apex Industrial Supply", "  padded  ", "n".repeat(200), ` ${"n".repeat(200)} `], bad: ["   ", "", "n".repeat(201)] },
  email: { good: ["buyer@apex.example", "Buyer@Apex.Example", `${"a".repeat(245)}@apex.ex`], bad: ["not an email", `${"a".repeat(250)}@apex.example`, " buyer@apex.example ", ""] },
  phone: { good: ["+62 21 555 0100", "p".repeat(40), "  021 555  "], bad: ["p".repeat(41), "", "  "] },
  isActive: { good: [true, false], bad: ["true", 0] },
  sku: { good: ["BOLT-8", "s".repeat(64), " bolt "], bad: ["s".repeat(65), " "] },
  uom: { good: ["unit", "u".repeat(32)], bad: ["u".repeat(33), ""] },
  costingMethod: { good: ["fifo", "avco"], bad: ["standard", "FIFO"] },
  barcode: { good: ["8991234567890", "b".repeat(64), " 899 "], bad: ["b".repeat(65), ""] },
};
const anything = fc.oneof(fc.string(), fc.constant(null), fc.boolean(), fc.integer(), fc.double(), fc.constant([]), fc.constant({}), fc.string({ minLength: 190, maxLength: 260 }));
const ABSENT = Symbol("absent");
/**
 * Inputs for one schema: its own fields, each mostly there and mostly right, with null, near misses and anything at
 * all mixed in, and now and then a field it does not have. So a good share is accepted and a good share refused.
 */
function inputsFor(schema: z.ZodType): fc.Arbitrary<Record<string, unknown>> {
  const { properties, required = [] } = jsonSchema(schema) as { properties: object; required?: readonly string[] };
  const own = Object.keys(properties);
  const valueFor = (key: string) =>
    fc.oneof(
      { weight: 16, arbitrary: fc.constantFrom(...SAMPLES[key]!.good) },
      // A field that may be left out often is, so an update with nothing to change is met too.
      { weight: required.includes(key) ? 1 : 6, arbitrary: fc.constant<unknown>(ABSENT) },
      { weight: 1, arbitrary: fc.constant(null) },
      { weight: 1, arbitrary: fc.constantFrom(...SAMPLES[key]!.bad) },
      { weight: 1, arbitrary: anything },
    );
  const stray = fc.oneof({ weight: 12, arbitrary: fc.constant({}) }, { weight: 1, arbitrary: fc.constantFrom<Record<string, unknown>>({ extra: "anything" }, { custom: { zone: "north" } }, { costingMethod: "fifo" }, { email: "buyer@apex.example" }) });
  return fc.tuple(fc.tuple(...own.map(valueFor)), stray).map(([values, more]) => ({ ...more, ...Object.fromEntries(own.flatMap((key, index) => (values[index] === ABSENT ? [] : [[key, values[index]]]))) }));
}
const outcome = (schema: z.ZodType, input: unknown) => {
  const parsed = schema.safeParse(input);
  return parsed.success ? { value: parsed.data } : { refused: parsed.error.issues.map(({ path: at, code, message }) => ({ at, code, message })) };
};
/** Holds two schemas to the same outcome for 3,000 inputs, and says how many were accepted. */
function sameOutcomes(derived: z.ZodType, hand: z.ZodType): number {
  let accepted = 0;
  fc.assert(
    fc.property(inputsFor(hand), (input) => {
      const expected = outcome(hand, input);
      expect(outcome(derived, input)).toEqual(expected);
      accepted += "value" in expected ? 1 : 0;
    }),
    { numRuns: 3_000 },
  );
  return accepted;
}

describe("I-DREC-01: the derived inputs are the hand-written ones", () => {
  const cases = (Object.keys(HAND_WRITTEN) as (keyof typeof HAND_WRITTEN)[]).map((key) => ({ key, hand: HAND_WRITTEN[key], derived: inputsOf(LISTED[key]) }));

  it("covers every listed kind", () => {
    expect([...KINDS.keys()].sort()).toEqual(Object.keys(HAND_WRITTEN).sort());
    expect(_types).toEqual([true, true, true, true]);
  });

  it.each(cases)("$key: the same schema and every description, for create, update and what an agent may send", ({ key, hand, derived }) => {
    expect(jsonSchema(derived.create)).toEqual(jsonSchema(hand.create));
    // An update that can clear a field says so beside the field. The hand-written contact update said it one level
    // down, inside the part that is not null. No agent is ever shown that schema, and the words are the same.
    expect(parts(derived.update)).toEqual(parts(hand.update));
    if (key !== "contact") {
      expect(jsonSchema(derived.update)).toEqual(jsonSchema(hand.update));
    }
    expect(derived.agentCreate === undefined ? undefined : jsonSchema(derived.agentCreate)).toEqual(hand.agentCreate === undefined ? undefined : jsonSchema(hand.agentCreate));
    expect(derived.privateFields).toEqual(hand.privateFields);
  });

  it.each(cases)("$key: accepts and refuses the same random inputs, with the same value or the same reasons", ({ hand, derived }) => {
    const pairs: (readonly [z.ZodType, z.ZodType])[] = [[derived.create, hand.create], [derived.update, hand.update]];
    if (hand.agentCreate !== undefined && derived.agentCreate !== undefined) {
      pairs.push([derived.agentCreate, hand.agentCreate]);
    }
    for (const [mine, theirs] of pairs) {
      const accepted = sameOutcomes(mine, theirs);
      // Both halves of the claim are tested: the parsed value for those accepted, the reasons for those refused.
      expect(accepted).toBeGreaterThan(600);
      expect(3_000 - accepted).toBeGreaterThan(600);
    }
  });

  it("the comparison notices an input that parses to another value, or that accepts more", () => {
    const { create, update } = HAND_WRITTEN.contact;
    const shape = create.shape;
    const differs = (wrong: z.ZodType, hand: z.ZodType) => {
      expect(() => sameOutcomes(wrong, hand)).toThrow();
    };
    differs(z.object({ ...shape, email: z.email().max(254).toLowerCase().optional() }).strict(), create);
    differs(z.object({ ...shape, id: z.uuid().optional() }).strict(), create);
    differs(z.object({ ...shape, name: z.string().min(1).max(200) }).strict(), create);
    differs(z.object({ ...shape, phone: shape.phone.nullable() }).strict(), create);
    // The same fields without the rule that an update changes at least one of them.
    differs(z.object({ contactId: z.string().min(1).max(200), name: shape.name.optional(), email: shape.email.nullable(), phone: shape.phone.nullable(), isActive: z.boolean().optional() }).strict(), update);
    // And the comparison passes for a schema that is the same, so a failure above is not noise.
    expect(sameOutcomes(z.object({ ...shape }).strict(), create)).toBeGreaterThan(600);
  });

  it("the actions people and agents run take exactly these inputs", () => {
    const tools = new Map(proposalEngine.actionsFor(ctxWith(ALL)).map((action) => [action.name, action.inputSchema]));
    for (const [key, hand] of Object.entries(HAND_WRITTEN)) {
      for (const { create, update } of KINDS.get(key)!.actions) {
        const [onCreate, onUpdate] = [COMMANDS.get(create.name)!, COMMANDS.get(update.name)!];
        expect([create.name, onCreate.permissions, parts(onCreate.input)]).toEqual([create.name, create.permissions, parts(hand.create)]);
        expect([update.name, onUpdate.permissions, parts(onUpdate.input)]).toEqual([update.name, update.permissions, parts(hand.update)]);
        expect([create.name, onCreate.privateFields, onUpdate.privateFields]).toEqual([create.name, hand.privateFields, hand.privateFields]);
        // What a connected agent reads is the same to the letter.
        expect([create.name, tools.get(create.name)]).toEqual([create.name, jsonSchema(hand.agentCreate ?? hand.create)]);
      }
    }
    expect(tools.get("inventory.product.update")).toEqual(jsonSchema(HAND_WRITTEN.product.update));
    // An agent still cannot propose a change to a contact (specs/setup.spec.md §5).
    expect([tools.has("crm.contact.update"), tools.has("purchase.contact.update")]).toEqual([false, false]);
  });

  it("what an agent may send leaves out exactly the fields that say so, for a new record and for a change", () => {
    const keysOf = (schema: z.ZodType | undefined) => (schema === undefined ? undefined : Object.keys((jsonSchema(schema) as { properties: object }).properties));
    const barcodeClosed = { ...LISTED.product, fields: LISTED.product.fields.map((field) => (field.key === "barcode" ? { ...field, agentMaySend: false, personal: true } : field)) };
    const kinds: readonly RecordKind[] = [...KINDS.values(), barcodeClosed];
    for (const kind of kinds) {
      const { agentCreate, agentUpdate, privateFields } = inputsOf(kind);
      for (const [rule, first, schema] of [["onCreate", "id", agentCreate], ["onUpdate", kind.id.input, agentUpdate]] as const) {
        const fields = kind.fields.filter((field) => field[rule].rule !== "never");
        const open = fields.filter((field) => field.agentMaySend).map((field) => field.key);
        expect([kind.key, rule, keysOf(schema)]).toEqual([kind.key, rule, open.length === fields.length ? undefined : [first, ...open]]);
      }
      expect([kind.key, privateFields]).toEqual([kind.key, kind.fields.some((field) => field.personal === true) ? kind.fields.filter((field) => field.personal === true).map((field) => field.key) : undefined]);
      // A personal detail is text a person typed, and the log never holds its value.
      expect(kind.fields.filter((field) => field.personal === true).every((field) => typedByAPerson(field.type))).toBe(true);
    }
    // A product field closed to agents leaves both of the product's tools, and a personal one leaves the log.
    const closed = inputsOf(barcodeClosed);
    expect([keysOf(closed.agentCreate), keysOf(closed.agentUpdate), closed.privateFields]).toEqual([["id", "sku", "name", "uom", "costingMethod"], ["productId", "name", "isActive"], ["barcode"]]);
    expect([closed.agentUpdate?.safeParse({ productId: "p-1", barcode: "899" }).success, closed.update.safeParse({ productId: "p-1", barcode: "899" }).success]).toEqual([false, true]);
  });

  it("the registered actions take every derived part: the smaller agent inputs and the private fields", async () => {
    const source = readFileSync(new URL("../src/masters.ts", import.meta.url), "utf8");
    const actions = readFileSync(new URL("../src/actions.ts", import.meta.url), "utf8");
    // Four commands are built from a declaration, and each passes the private fields on.
    expect(source.match(/\.\.\.privatePart\((?:contact|product)Inputs\)/g)).toHaveLength(4);
    expect(actions.match(/\.\.\.agentContact,/g)).toHaveLength(2);
    expect([actions.includes("...agentProduct.create,"), actions.includes("...agentProduct.update,")]).toEqual([true, true]);
    const masters = await import("../src/masters.js");
    expect(jsonSchema(masters.agentContact.agentInput!)).toEqual(jsonSchema(HAND_WRITTEN.contact.agentCreate));
    expect(masters.agentProduct).toEqual({ create: {}, update: {} });
  });

  it("a date is a real day as text, and a number is decimal text and never a JSON number", () => {
    const kind = defineKind({
      ...structuredClone<RecordKind>(LISTED.product),
      fields: [
        LISTED.product.fields[1],
        { key: "bestBefore", column: "best_before", label: "Best before", describe: "Last day it may be sold, as YYYY-MM-DD.", type: "date", onCreate: { rule: "optional" }, onUpdate: { rule: "optional", nullClears: true }, agentMaySend: true },
        { key: "weight", column: "weight", label: "Weight", describe: "Weight in kg, as decimal text.", type: "number", onCreate: { rule: "optional" }, onUpdate: { rule: "optional", nullClears: true }, agentMaySend: true },
      ],
    });
    const { create, update } = inputsOf(kind);
    const creates = (more: object) => create.safeParse({ name: "Teak oil", ...more }).success;
    expect(["2027-02-28", "2028-02-29", "0001-01-01"].map((bestBefore) => creates({ bestBefore }))).toEqual([true, true, true]);
    expect(["2027-02-29", "2027-13-01", "27-01-01", "2027-01-01T00:00:00Z", "", 20270101].map((bestBefore) => creates({ bestBefore }))).toEqual([false, false, false, false, false, false]);
    expect(["0", "180", "1.5", "-0.000001", "12345678901234.123456"].map((weight) => creates({ weight }))).toEqual([true, true, true, true, true]);
    expect([180, 1.5, "1e3", "1.", ".5", "1.1234567", "123456789012345", "+1", " 1", "1,5", "NaN", ""].map((weight) => creates({ weight }))).toEqual(Array.from({ length: 12 }, () => false));
    expect(update.safeParse({ productId: "p-1", weight: null, bestBefore: null }).success).toBe(true);
    expect((jsonSchema(create) as { properties: { weight: { type: string } } }).properties.weight.type).toBe("string");
  });
});

describe("a kind's description (specs/declared-records.spec.md §5)", () => {
  it("is one ordered list of fields in one shape, each saying that it comes from Ozeno", () => {
    const description = describeKind(LISTED.contact, ctxWith(["crm:read"]));
    expect(description).toEqual({
      key: "contact",
      label: "Contact",
      plural: "Contacts",
      module: "contacts",
      id: "contactId",
      title: "name",
      actions: { create: null, update: null },
      fields: [
        { key: "kind", from: "ozeno", label: "Type", type: "choice", options: [{ value: "person", label: "Person" }, { value: "organization", label: "Company" }], onCreate: { rule: "required", start: "organization" }, onUpdate: { rule: "never", nullClears: false } },
        { key: "name", from: "ozeno", label: "Name", type: "text", max: 200, onCreate: { rule: "required" }, onUpdate: { rule: "optional", nullClears: false } },
        { key: "email", from: "ozeno", label: "Email", type: "email", max: 254, onCreate: { rule: "optional" }, onUpdate: { rule: "optional", nullClears: true } },
        { key: "phone", from: "ozeno", label: "Phone", type: "phone", max: 40, onCreate: { rule: "optional" }, onUpdate: { rule: "optional", nullClears: true } },
        { key: "isActive", from: "ozeno", label: "Status", hint: "An inactive contact cannot be used on new documents.", type: "yes_no", words: { yes: "Active", no: "Inactive" }, onCreate: { rule: "never" }, onUpdate: { rule: "optional", nullClears: false } },
      ],
    });
    const product = describeKind(LISTED.product, ctxWith(["inventory:read"]));
    expect(product.intro).toBe("The code, unit and costing cannot be changed later.");
    expect(product.fields.map((field) => [field.key, field.label, field.hint])).toEqual([
      ["sku", "Code", "Your own code for it, also called SKU."],
      ["name", "Name", undefined],
      ["uom", "Unit", "How you count it, such as unit, box or kg."],
      ["costingMethod", "Costing", "How the cost of what you sell is worked out."],
      ["barcode", "Barcode", undefined],
      ["isActive", "Status", "An inactive product cannot be ordered, received or moved."],
    ]);
  });

  it("names the actions this caller may run, and no permission, column or word written for agents", () => {
    expect(describeKind(LISTED.contact, ctxWith(["crm:read", "crm:write", "purchase:write"])).actions).toEqual({ create: "crm.contact.create", update: "crm.contact.update" });
    expect(describeKind(LISTED.contact, ctxWith(["purchase:read", "purchase:write"])).actions).toEqual({ create: "purchase.contact.create", update: "purchase.contact.update" });
    expect(describeKind(LISTED.product, ctxWith(ALL)).actions).toEqual({ create: "inventory.product.create", update: "inventory.product.update" });
    for (const kind of KINDS.values()) {
      const sent = JSON.stringify(describeKind(kind, ctxWith(ALL)));
      const kept = [kind.table, ...kind.unset, ...kind.fields.flatMap((field) => [field.describe, ...(field.column === field.key ? [] : [field.column])]), ...ALL];
      expect(kept.filter((word) => sent.includes(JSON.stringify(word)))).toEqual([]);
      expect(sent).not.toMatch(/agentMaySend|personal|describe/);
    }
  });
});

describe("a declaration is checked when it is defined", () => {
  const contact: RecordKind = LISTED.contact;
  const broken: readonly (readonly [string, Partial<RecordKind>])[] = [
    ["a field twice", { fields: [...contact.fields, contact.fields[1]!] }],
    ["a column that is also unset", { unset: ["email"] }],
    ["a title that is no field", { title: "code" }],
    ["a field named custom", { fields: [{ ...contact.fields[1]!, key: "custom" }] , title: "custom" }],
    ["an id named as a field", { id: { input: "name", from: "contact.list" } }],
    ["a required field that null clears", { fields: [{ ...contact.fields[1]!, onUpdate: { rule: "optional", nullClears: true } }] }],
    ["a field no action sets", { fields: [contact.fields[1]!, { ...contact.fields[2]!, onCreate: { rule: "never" }, onUpdate: { rule: "never" } }] }],
    ["a choice that starts outside its values", { fields: [contact.fields[1]!, { ...contact.fields[0]!, onCreate: { rule: "required", start: "company" } }] }],
    ["an action without a permission", { actions: [{ create: { name: "a", permissions: [] }, update: { name: "b", permissions: ["crm:write"] } }] }],
    ["nobody to read it", { readable: [] }],
  ];
  it.each(broken)("refuses %s", (_what, change) => {
    expect(() => defineKind({ ...contact, ...change })).toThrow(/^Kind "contact": /);
  });
  it("accepts the listed kinds as they are, and freezes them", () => {
    for (const kind of KINDS.values()) {
      expect(() => defineKind(structuredClone(kind))).not.toThrow();
      expect([Object.isFrozen(kind), Object.isFrozen(kind.fields), kind.fields.every((field) => Object.isFrozen(field))]).toEqual([true, true, true]);
    }
  });
});

describe("I-DREC-17: the sales order fixture", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return ["node_modules", "dist", ".git", ".claude"].includes(entry.name) ? [] : sources(full);
      }
      return /\.(?:ts|tsx|mts|mjs|js)$/.test(entry.name) ? [full] : [];
    });

  it("compiles against RecordKind and passes the checks of a declaration", () => {
    const kind: RecordKind = SALES_ORDER_KIND;
    expect(() => defineKind(structuredClone(kind))).not.toThrow();
    expect(KINDS.has(kind.key)).toBe(false);
  });

  it("exports the list of what RecordKind could not say", () => {
    expect(COULD_NOT_SAY.map((gap) => gap.part)).toEqual(["reference", "lines", "money", "quantity", "percentage", "state", "actions", "system", "title", "rules"]);
    for (const gap of COULD_NOT_SAY) {
      expect([gap.part, gap.needs.trim().length > 20, gap.today.trim().length > 20]).toEqual([gap.part, true, true]);
    }
  });

  it("is imported by nothing but this test", () => {
    const importing = ["apps", "packages", "modules", "enterprise", "scripts"]
      .flatMap((dir) => sources(path.join(root, dir)))
      .filter((file) => /sales-order-kind/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(root, file));
    expect(importing).toEqual(["apps/server/tests/kinds.test.ts"]);
  });
});
