import { z } from "zod";
import { idOf, newId, text } from "../../src/inputs.js";

/**
 * The inputs of the contact and product actions as they were written by hand, before they were derived
 * from the declared kinds. I-DREC-01 holds the derived ones to these (specs/declared-records.spec.md §9).
 * Until this file is removed with that invariant, a built-in field is changed here too (§10, item 8).
 */

const name = text(200).describe("The name people see.");

const CHANGES_NOTHING = "Change at least one field";
const changesSomething = (input: object): boolean => Object.values(input).filter((value) => value !== undefined).length > 1;

const email = z.email().max(254).describe("Email address.");
const phone = text(40).describe("Phone number.");
const kind = z.enum(["person", "organization"]).describe("Whether the contact is a person or a company.");
const isActive = z.boolean().describe("False takes it out of use without deleting it. True brings it back.");
const barcode = text(64).describe("Barcode printed on the product.");
const ONE_CHANGE = "Give the id and at least one field to change. Fields left out stay as they are.";

const agentContactInput = z.object({ id: newId, kind, name }).strict();

export const HAND_WRITTEN = {
  contact: {
    create: agentContactInput.extend({ email: email.optional(), phone: phone.optional() }).strict(),
    update: z
      .object({ contactId: idOf("the contact", "contact.list"), name: name.optional(), email: email.nullable().optional(), phone: phone.nullable().optional(), isActive: isActive.optional() })
      .strict()
      .refine(changesSomething, CHANGES_NOTHING)
      .describe(ONE_CHANGE),
    agentCreate: agentContactInput,
    privateFields: ["name", "email", "phone"],
  },
  product: {
    create: z
      .object({ id: newId, sku: text(64).describe("The product code, unique in the company."), name, uom: text(32).describe("The unit it is counted in, such as unit, kg or box."), costingMethod: z.enum(["fifo", "avco"]).describe("How its cost is worked out: fifo is first in, first out; avco is average cost."), barcode: barcode.optional() })
      .strict(),
    update: z
      .object({ productId: idOf("the product", "inventory.product.list"), name: name.optional(), barcode: text(64).nullable().describe("Barcode printed on the product. Null removes it.").optional(), isActive: isActive.optional() })
      .strict()
      .refine(changesSomething, CHANGES_NOTHING)
      .describe(ONE_CHANGE),
    agentCreate: undefined,
    privateFields: undefined,
  },
} as const;
