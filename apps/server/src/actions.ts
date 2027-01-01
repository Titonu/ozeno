import type { Pool } from "pg";
import {
  createProposalEngine,
  defineAction,
  executeCommand,
  loadAccounts,
  loadParties,
  RecordNotFoundError,
  type Action,
  type ActionAbout,
  type AuthorizedContext,
  type CommandDefinition,
  type OzenoDb,
} from "@ozeno/kernel/db";
import { loadOpportunity, loadSalesOrder, loadStages } from "@ozeno/crm/pg";
import { loadProduct } from "@ozeno/inventory/pg";
import { loadPurchaseOrder } from "@ozeno/purchase/pg";
import { advanceOpportunity, billAndPostOrder, invoiceAndPostOrder, receivePurchaseLine } from "./commands.js";
import { addAccount, addProduct, agentContactInput, changeAccount, changeProduct, closePeriod, openYear, purchaseContact, salesContact } from "./masters.js";
import { setupCompany } from "./setup.js";
import { TABLE_RULES } from "./tables.js";

/*
 * Every action of the product (specs/setup.spec.md §2): one command, run directly by people and, when it
 * is `proposable`, proposed by agents. Registering it here is all it takes for both.
 */

type AnyCommand = CommandDefinition<unknown, unknown>;

const commands: AnyCommand[] = [];
const actions: Action[] = [];

function peopleOnly<I, R>(command: CommandDefinition<I, R>): void {
  commands.push(command);
}

function proposable<I, R>(command: CommandDefinition<I, R>, about: ActionAbout<I>): void {
  commands.push(command);
  actions.push(defineAction(command, about));
}

/* ---- Words for the approvals list. No prices or costs: everyone who may run the action reads them ---- */

async function contactName(db: OzenoDb, ctx: AuthorizedContext, id: string): Promise<string> {
  return (await loadParties(db, ctx)).find((party) => party.id === id)?.name ?? "Unknown contact";
}

/** "10 Titanium Bolt", with the number of other lines when there are more. */
function linesInWords(lines: readonly { readonly quantity: string; readonly description: string }[]): string {
  const [first] = lines;
  const rest = lines.length - 1;
  return first === undefined ? "no lines" : `${first.quantity} ${first.description}${rest === 0 ? "" : ` and ${rest} more ${rest === 1 ? "line" : "lines"}`}`;
}

async function purchaseSubject(
  db: OzenoDb,
  ctx: AuthorizedContext,
  orderId: string,
  lines: readonly { readonly lineId: string; readonly quantity: string }[],
): Promise<string> {
  const { order } = await loadPurchaseOrder(db, ctx, orderId);
  const named = lines.map(({ lineId, quantity }) => ({ quantity, description: order.lines.find((line) => line.lineId === lineId)?.description ?? "item" }));
  return `${await contactName(db, ctx, order.vendorPartyId)}, ${linesInWords(named)}`;
}

/* ---- The actions ---- */

peopleOnly(setupCompany);

proposable(salesContact.create, { title: "Add a contact", module: "crm", agentInput: agentContactInput, subject: (_db, _ctx, input) => Promise.resolve(input.name) });
peopleOnly(salesContact.update);
proposable(advanceOpportunity, {
  title: "Move an opportunity to another stage",
  module: "crm",
  async subject(db, ctx, input) {
    const stage = (await loadStages(db, ctx)).find((candidate) => candidate.id === input.targetStageId);
    return `${(await loadOpportunity(db, ctx, input.opportunityId)).title} to ${stage?.name ?? "another stage"}`;
  },
});
proposable(invoiceAndPostOrder, {
  title: "Invoice a sales order and post it",
  module: "crm",
  async subject(db, ctx, input) {
    const order = await loadSalesOrder(db, ctx, input.orderId);
    return `${await contactName(db, ctx, order.partyId)}, ${linesInWords(order.lines)}`;
  },
});

proposable(purchaseContact.create, { title: "Add a supplier contact", module: "purchase", agentInput: agentContactInput, subject: (_db, _ctx, input) => Promise.resolve(input.name) });
peopleOnly(purchaseContact.update);
proposable(receivePurchaseLine, {
  title: "Receive a purchase order line",
  module: "purchase",
  subject: (db, ctx, input) => purchaseSubject(db, ctx, input.orderId, [input]),
});
proposable(billAndPostOrder, {
  title: "Bill a purchase order and post it",
  module: "purchase",
  subject: (db, ctx, input) => purchaseSubject(db, ctx, input.orderId, input.lines.map((line) => ({ lineId: line.lineId, quantity: line.billedQty }))),
});

proposable(addProduct, { title: "Add a product", module: "inventory", subject: (_db, _ctx, input) => Promise.resolve(`${input.sku} ${input.name}`) });
proposable(changeProduct, {
  title: "Change a product",
  module: "inventory",
  async subject(db, ctx, input) {
    const product = await loadProduct(db, ctx, input.productId);
    return `${product.sku} ${product.name}`;
  },
});

proposable(addAccount, { title: "Add an account", module: "accounting", subject: (_db, _ctx, input) => Promise.resolve(`${input.code} ${input.name}`) });
proposable(changeAccount, {
  title: "Change an account",
  module: "accounting",
  async subject(db, ctx, input) {
    const account = (await loadAccounts(db, ctx)).find((candidate) => candidate.id === input.accountId);
    return account === undefined ? "Unknown account" : `${account.code} ${account.name}`;
  },
});
peopleOnly(openYear);
peopleOnly(closePeriod);

export const COMMANDS: ReadonlyMap<string, AnyCommand> = new Map(commands.map((command) => [command.name, command]));

/** `purchase.settings.save` has its own route and is not here: an agent must not propose looser bill limits. */
export const proposalEngine = createProposalEngine({ actions, tables: TABLE_RULES });

/** Runs an action directly, for a person. */
export async function runAction(pool: Pool, ctx: AuthorizedContext, name: string, input: unknown): Promise<unknown> {
  const command = COMMANDS.get(name);
  if (command === undefined) {
    throw new RecordNotFoundError("No such action");
  }
  return executeCommand(pool, ctx, command, input);
}
