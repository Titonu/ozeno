import { randomUUID } from "node:crypto";
import { z } from "zod";
import { closeOldestPeriod, findPostingSettings, openFiscalYear, SubledgerError } from "@ozeno/accounting/pg";
import { createProduct, loadValuationAccounts, updateProduct } from "@ozeno/inventory/pg";
import type { Product } from "@ozeno/inventory";
import {
  createAccount,
  createParty,
  defineCommand,
  FieldConflictError,
  updateAccount,
  updateParty,
  type AuthorizedContext,
  type OzenoDb,
  type Permission,
} from "@ozeno/kernel/db";
import { dateOf, idOf, newId, text } from "./inputs.js";
import { needsSetup } from "./setup.js";

/** Contacts, products, accounts and periods (specs/setup.spec.md §4). Records are made inactive, never deleted. */

const name = text(200).describe("The name people see.");

const CHANGES_NOTHING = "Change at least one field";
/** True when a field besides the record's own id is present. */
const changesSomething = (input: object): boolean => Object.values(input).filter((value) => value !== undefined).length > 1;

/* ---- Contacts: sales and purchasing each have their own action because their permissions differ ---- */

const email = z.email().max(254).describe("Email address.");
const phone = text(40).describe("Phone number.");
const kind = z.enum(["person", "organization"]).describe("Whether the contact is a person or a company.");
const isActive = z.boolean().describe("False takes it out of use without deleting it. True brings it back.");
const barcode = text(64).describe("Barcode printed on the product.");
/** Shown with the whole input, because the schema alone cannot say it. */
const ONE_CHANGE = "Give the id and at least one field to change. Fields left out stay as they are.";

/** What an agent may propose: a name, which the approver must see, and no other personal detail. */
export const agentContactInput = z.object({ id: newId, kind, name }).strict();

function contactCommands(area: "crm" | "purchase", permission: Permission) {
  const privateFields = ["name", "email", "phone"];
  const create = defineCommand({
    name: `${area}.contact.create`,
    permissions: [permission],
    input: agentContactInput.extend({ email: email.optional(), phone: phone.optional() }).strict(),
    privateFields,
    async run(db, ctx, input) {
      const id = input.id ?? randomUUID();
      await createParty(db, ctx, {
        id,
        kind: input.kind,
        name: input.name,
        ...(input.email === undefined ? {} : { email: input.email }),
        ...(input.phone === undefined ? {} : { phone: input.phone }),
      });
      return { id };
    },
  });
  const update = defineCommand({
    name: `${area}.contact.update`,
    permissions: [permission],
    input: z
      .object({ contactId: idOf("the contact", "contact.list"), name: name.optional(), email: email.nullable().optional(), phone: phone.nullable().optional(), isActive: isActive.optional() })
      .strict()
      .refine(changesSomething, CHANGES_NOTHING)
      .describe(ONE_CHANGE),
    privateFields,
    async run(db, ctx, { contactId, ...changes }) {
      await updateParty(db, ctx, contactId, changes);
      return { id: contactId };
    },
  });
  return { create, update };
}

export const salesContact = contactCommands("crm", "crm:write");
export const purchaseContact = contactCommands("purchase", "purchase:write");

/* ---- Products ---- */

/** Costs are for callers with `accounting:read` only. */
const visibleProduct = (ctx: AuthorizedContext, { standardCost, ...product }: Product) => ({
  product: ctx.permissions.has("accounting:read") && standardCost !== undefined ? { ...product, standardCost } : product,
});

export const addProduct = defineCommand({
  name: "inventory.product.create",
  permissions: ["inventory:write"],
  input: z
    .object({ id: newId, sku: text(64).describe("The product code, unique in the company."), name, uom: text(32).describe("The unit it is counted in, such as unit, kg or box."), costingMethod: z.enum(["fifo", "avco"]).describe("How its cost is worked out: fifo is first in, first out; avco is average cost."), barcode: barcode.optional() })
    .strict(),
  async run(db, ctx, { id, barcode, ...input }) {
    return visibleProduct(
      ctx,
      await createProduct(db, ctx, { ...input, id: id ?? randomUUID(), tracking: "none", ...(barcode === undefined ? {} : { barcode }) }),
    );
  },
});

export const changeProduct = defineCommand({
  name: "inventory.product.update",
  permissions: ["inventory:write"],
  input: z
    .object({ productId: idOf("the product", "inventory.product.list"), name: name.optional(), barcode: text(64).nullable().describe("Barcode printed on the product. Null removes it.").optional(), isActive: isActive.optional() })
    .strict()
    .refine(changesSomething, CHANGES_NOTHING)
      .describe(ONE_CHANGE),
  run: async (db, ctx, { productId, ...changes }) => visibleProduct(ctx, await updateProduct(db, ctx, productId, changes)),
});

/* ---- Accounts ---- */

const isCash = z.boolean().describe("True for a bank or cash account: it counts in the cash balance. Only an asset account can be one.");

/** Receivables, input tax and stock follow their documents, so none of them is money in hand. */
async function requireMayHoldCash(db: OzenoDb, ctx: AuthorizedContext, accountId: string): Promise<void> {
  const posting = await findPostingSettings(db, ctx);
  const inventory = await loadValuationAccounts(db, ctx);
  if ([posting?.accounts.arAccountId, posting?.accounts.taxReceivableAccountId, inventory?.inventoryAssetAccountId].includes(accountId)) {
    throw new FieldConflictError("isCash", "The company's settings use this account for receivables, input tax or stock, so it cannot be a bank or cash account");
  }
}

const code = text(20).describe("The account code, unique in the company, such as 5200.");

export const addAccount = defineCommand({
  name: "accounting.account.create",
  permissions: ["accounting:write"],
  input: z.object({ id: newId, code, name, type: z.enum(["asset", "liability", "equity", "revenue", "expense"]).describe("What kind of account it is. It cannot be changed later."), isCash: isCash.optional() }).strict(),
  async run(db, ctx, input) {
    // Setup only runs in an empty company, so one early account would block it for good.
    if (await needsSetup(db, ctx)) {
      throw new SubledgerError("This company is not set up yet. Its owner has to do that first");
    }
    const id = input.id ?? randomUUID();
    await createAccount(db, ctx, { ...input, id });
    return { id };
  },
});

/** Posting would stop if an account the settings name went inactive. */
async function requireNotInSettings(db: OzenoDb, ctx: AuthorizedContext, accountId: string): Promise<void> {
  const posting = await findPostingSettings(db, ctx);
  const inventory = await loadValuationAccounts(db, ctx);
  const used: unknown[] = [posting, posting?.accounts, inventory].flatMap((group): unknown[] => Object.values(group ?? {}));
  if (used.includes(accountId)) {
    throw new FieldConflictError("isActive", "The company's settings use this account, so it has to stay active");
  }
}

export const changeAccount = defineCommand({
  name: "accounting.account.update",
  permissions: ["accounting:write"],
  input: z
    .object({ accountId: idOf("the account", "accounting.account.list"), code: code.optional(), name: name.optional(), isActive: isActive.optional(), isCash: isCash.optional() })
    .strict()
    .refine(changesSomething, CHANGES_NOTHING)
      .describe(ONE_CHANGE),
  async run(db, ctx, { accountId, ...changes }) {
    if (changes.isActive === false) {
      await requireNotInSettings(db, ctx, accountId);
    }
    if (changes.isCash === true) {
      await requireMayHoldCash(db, ctx, accountId);
    }
    await updateAccount(db, ctx, accountId, changes);
    return { id: accountId };
  },
});

/* ---- Periods ---- */

export const openYear = defineCommand({
  name: "accounting.period.open_year",
  permissions: ["accounting:close_period"],
  input: z.object({ startDate: dateOf("First day of the fiscal year") }).strict(),
  async run(db, ctx, input) {
    await openFiscalYear(db, ctx, input.startDate);
    return { ok: true };
  },
});

export const closePeriod = defineCommand({
  name: "accounting.period.close",
  permissions: ["accounting:close_period"],
  input: z.object({ periodId: idOf("the fiscal period", "accounting.period.list") }).strict(),
  async run(db, ctx, input) {
    await closeOldestPeriod(db, ctx, input.periodId);
    return { ok: true };
  },
});
