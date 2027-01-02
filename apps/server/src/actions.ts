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
  type ProposalRecord,
  type ProposalStep,
} from "@ozeno/kernel/db";
import { loadOpportunity, loadSalesOrder, loadStages } from "@ozeno/crm/pg";
import { loadInvoiceNumbers, loadRequiredInvoice, paidInvoiceId } from "@ozeno/accounting/pg";
import { loadProduct } from "@ozeno/inventory/pg";
import { loadPurchaseOrder } from "@ozeno/purchase/pg";
import { advanceOpportunity, billAndPostOrder, invoiceAndPostOrder, receivePurchaseLine } from "./commands.js";
import { addAccount, addProduct, agentContact, agentProduct, changeAccount, changeProduct, closePeriod, openYear, purchaseContact, salesContact } from "./masters.js";
import { addOpportunity, addPurchaseOrder, addSalesOrder, cancelPurchase, cancelSale, confirmPurchase, confirmSale } from "./orders.js";
import { chooseDefaultAccounts, postBill, postJournal, postOpeningInvoice, postOpeningStock, recordPayment, reversePayment, voidDocument } from "./postings.js";
import { removeStockLevel, setStockLevel } from "./reorder.js";
import { setupCompany } from "./setup.js";
import { deliverSalesLine, writeOffStock } from "./stock.js";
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
  /** The whole order when left out. */
  lines?: readonly { readonly lineId: string; readonly quantity: string }[],
): Promise<string> {
  const { order } = await loadPurchaseOrder(db, ctx, orderId);
  const named = (lines ?? order.lines.map((line) => ({ lineId: line.lineId, quantity: line.orderedQty }))).map(({ lineId, quantity }) => ({
    quantity,
    description: order.lines.find((line) => line.lineId === lineId)?.description ?? "item",
  }));
  return `PO ${order.number}, ${await contactName(db, ctx, order.vendorPartyId)}, ${linesInWords(named)}`;
}

async function saleSubject(db: OzenoDb, ctx: AuthorizedContext, orderId: string): Promise<string> {
  const order = await loadSalesOrder(db, ctx, orderId);
  return `SO ${order.number}, ${await contactName(db, ctx, order.partyId)}, ${linesInWords(order.lines)}`;
}

/** "Invoice 12, Acme Manufacturing" */
async function invoiceSubject(db: OzenoDb, ctx: AuthorizedContext, invoiceId: string): Promise<string> {
  const invoice = await loadRequiredInvoice(db, ctx, invoiceId);
  const number = (await loadInvoiceNumbers(db, ctx)).get(invoiceId);
  return `${invoice.direction === "customer_invoice" ? "Invoice" : "Bill"} ${number ?? "draft"}, ${await contactName(db, ctx, invoice.partyId)}`;
}

/**
 * The order, invoice or bill an action is about, and the step of "Where it stands" it would change
 * (specs/record-page.spec.md §4). An action that makes a new record is about none yet.
 */
const about = (entity: "sales_order" | "purchase_order" | "invoice", recordId: string, step: ProposalStep): Promise<readonly ProposalRecord[]> =>
  Promise.resolve([{ entity, recordId, step }]);

/* ---- The actions ---- */

peopleOnly(setupCompany);

proposable(salesContact.create, { title: "Add a contact", module: "crm", ...agentContact, subject: (_db, _ctx, input) => Promise.resolve(input.name) });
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
  subject: (db, ctx, input) => saleSubject(db, ctx, input.orderId),
  records: (_db, _ctx, input) => about("sales_order", input.orderId, "document"),
});
proposable(addOpportunity, { title: "Add a deal", module: "crm", subject: async (db, ctx, input) => `${input.title}, ${await contactName(db, ctx, input.partyId)}` });
proposable(addSalesOrder, { title: "Create a sales order", module: "crm", subject: async (db, ctx, input) => `${await contactName(db, ctx, input.partyId)}, ${linesInWords(input.lines)}` });
proposable(confirmSale, { title: "Confirm a sales order", module: "crm", subject: (db, ctx, input) => saleSubject(db, ctx, input.orderId), records: (_db, _ctx, input) => about("sales_order", input.orderId, "order") });
proposable(cancelSale, { title: "Cancel a sales order", module: "crm", subject: (db, ctx, input) => saleSubject(db, ctx, input.orderId), records: (_db, _ctx, input) => about("sales_order", input.orderId, "order") });

proposable(purchaseContact.create, { title: "Add a supplier contact", module: "purchase", ...agentContact, subject: (_db, _ctx, input) => Promise.resolve(input.name) });
peopleOnly(purchaseContact.update);
proposable(addPurchaseOrder, {
  title: "Create a purchase order",
  module: "purchase",
  async subject(db, ctx, input) {
    const [first, ...rest] = input.lines;
    const named = [{ quantity: first!.quantity, description: first!.description ?? (await loadProduct(db, ctx, first!.productId)).name }, ...rest.map((line) => ({ quantity: line.quantity, description: "" }))];
    return `${await contactName(db, ctx, input.vendorPartyId)}, ${linesInWords(named)}`;
  },
});
proposable(confirmPurchase, { title: "Confirm a purchase order", module: "purchase", subject: (db, ctx, input) => purchaseSubject(db, ctx, input.orderId), records: (_db, _ctx, input) => about("purchase_order", input.orderId, "order") });
proposable(cancelPurchase, { title: "Cancel a purchase order", module: "purchase", subject: (db, ctx, input) => purchaseSubject(db, ctx, input.orderId), records: (_db, _ctx, input) => about("purchase_order", input.orderId, "order") });
proposable(receivePurchaseLine, {
  title: "Receive a purchase order line",
  module: "purchase",
  subject: (db, ctx, input) => purchaseSubject(db, ctx, input.orderId, [input]),
  records: (_db, _ctx, input) => about("purchase_order", input.orderId, "goods"),
});
proposable(billAndPostOrder, {
  title: "Bill a purchase order and post it",
  module: "purchase",
  subject: (db, ctx, input) => purchaseSubject(db, ctx, input.orderId, input.lines.map((line) => ({ lineId: line.lineId, quantity: line.billedQty }))),
  records: (_db, _ctx, input) => about("purchase_order", input.orderId, "document"),
});

proposable(addProduct, { title: "Add a product", module: "inventory", ...agentProduct.create, subject: (_db, _ctx, input) => Promise.resolve(`${input.sku} ${input.name}`) });
proposable(changeProduct, {
  title: "Change a product",
  module: "inventory",
  ...agentProduct.update,
  async subject(db, ctx, input) {
    const product = await loadProduct(db, ctx, input.productId);
    return `${product.sku} ${product.name}`;
  },
});

proposable(postOpeningStock, {
  title: "Bring in opening stock",
  module: "inventory",
  subject: async (db, ctx, input) => `${input.quantity} ${(await loadProduct(db, ctx, input.productId)).name}`,
});

proposable(writeOffStock, {
  title: "Write off stock",
  module: "inventory",
  subject: async (db, ctx, input) => `${input.quantity} ${(await loadProduct(db, ctx, input.productId)).name}, ${input.reason}`,
});
proposable(setStockLevel, {
  title: "Set a stock level",
  module: "inventory",
  async subject(db, ctx, input) {
    const product = await loadProduct(db, ctx, input.productId);
    return `${product.sku} ${product.name}: minimum ${input.minQty}, target ${input.targetQty}`;
  },
});
proposable(removeStockLevel, {
  title: "Remove a stock level",
  module: "inventory",
  async subject(db, ctx, input) {
    const product = await loadProduct(db, ctx, input.productId);
    return `${product.sku} ${product.name}`;
  },
});
// The warehouse's work, so those who read inventory read what it is about.
proposable(deliverSalesLine, {
  title: "Deliver a sales order line",
  module: "inventory",
  async subject(db, ctx, input) {
    const order = await loadSalesOrder(db, ctx, input.orderId);
    const productId = order.lines[input.lineNo - 1]?.productId;
    const description = productId === undefined ? "item" : (await loadProduct(db, ctx, productId)).name;
    return `SO ${order.number}, ${await contactName(db, ctx, order.partyId)}, ${linesInWords([{ quantity: input.quantity, description }])}`;
  },
  records: (_db, _ctx, input) => about("sales_order", input.orderId, "goods"),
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
proposable(postBill, { title: "Post a supplier bill", module: "accounting", subject: async (db, ctx, input) => `${await contactName(db, ctx, input.partyId)}, ${linesInWords(input.lines)}` });
proposable(recordPayment, { title: "Record a payment", module: "accounting", subject: (db, ctx, input) => invoiceSubject(db, ctx, input.invoiceId), records: (_db, _ctx, input) => about("invoice", input.invoiceId, "payment") });
proposable(reversePayment, {
  title: "Reverse a payment",
  module: "accounting",
  subject: async (db, ctx, input) => invoiceSubject(db, ctx, await paidInvoiceId(db, ctx, input.paymentId)),
  records: async (db, ctx, input) => about("invoice", await paidInvoiceId(db, ctx, input.paymentId), "payment"),
});
proposable(voidDocument, { title: "Void an invoice or bill", module: "accounting", subject: (db, ctx, input) => invoiceSubject(db, ctx, input.invoiceId), records: (_db, _ctx, input) => about("invoice", input.invoiceId, "document") });
proposable(postJournal, { title: "Post a journal entry", module: "accounting", subject: (_db, _ctx, input) => Promise.resolve(input.memo) });
proposable(postOpeningInvoice, {
  title: "Bring in an unpaid invoice or bill",
  module: "accounting",
  subject: async (db, ctx, input) => `${input.direction === "customer_invoice" ? "Invoice to" : "Bill from"} ${await contactName(db, ctx, input.partyId)}, ${input.description}`,
});
peopleOnly(chooseDefaultAccounts);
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
