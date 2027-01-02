/**
 * The small reads agents get over MCP (specs/mcp-server.spec.md §4), so an action never needs a guessed
 * id. Lists come in pages. A purchase price or a cost needs accounting:read, as it does for people, and no
 * contact's email or phone number is read at all: what an agent reads goes to its model's provider.
 */
import { z } from "zod";
import { formatMoney, subtractMoney, type Money } from "@ozeno/kernel";
import {
  getCompany,
  pageAccounts,
  pageFiscalPeriods,
  pageJournalEntries,
  pageParties,
  RecordNotFoundError,
  type OzenoDb,
  type Page,
  type Permission,
} from "@ozeno/kernel/db";
import { computeInvoiceTotals } from "@ozeno/accounting";
import { findListedInvoice, listPayments, pageInvoices, type ListedInvoice } from "@ozeno/accounting/pg";
import { computeSalesOrderTotals } from "@ozeno/crm";
import { loadListedSalesOrder, pageDeliveries, pageOpportunities, pageSalesOrders, pageStages, type ListedSalesOrder } from "@ozeno/crm/pg";
import { listSupplierPlaces, pageProducts, pageStock } from "@ozeno/inventory/pg";
import { computePurchaseOrderTotals } from "@ozeno/purchase";
import { readStockLevels } from "@ozeno/pulse/pg";
import { isMatchedBill, loadListedPurchaseOrder, pagePurchaseOrders, type ListedPurchaseOrder } from "@ozeno/purchase/pg";
import type { AgentIdentity } from "./agents.js";
import { BRIEF_PERMISSIONS, readBrief, serverToday } from "./brief.js";
import { dateOf, idOf, text } from "./inputs.js";
import { ANY_REPORT, reportQuestion, runReport } from "./reports.js";

export interface ReadTool<I = never> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** Any one of these is enough. */
  readonly permissions: readonly Permission[];
  readonly input: z.ZodType<I, unknown>;
  run(db: OzenoDb, agent: AgentIdentity, input: I): Promise<unknown>;
}

const MAX_ROWS = 100;
const page = {
  limit: z.number().int().min(1).max(MAX_ROWS).default(50).describe("Rows in one answer, 100 at most. Left out, 50."),
  cursor: z.string().min(1).max(8_000).describe("nextCursor from the answer before, to get the rows after it. Keep the other fields the same.").optional(),
};
const search = (what: string) => ({ search: text(200).describe(`Only rows whose ${what} contains this text, in any case.`).optional() });
const active = (what: string) => ({ isActive: z.boolean().describe(`True for ${what} in use, false for those taken out of use. Left out, both.`).optional() });
const byContact = { partyId: idOf("a contact", "contact.list", "Only what is with this contact.").optional() };
const byProduct = { productId: idOf("a product", "inventory.product.list", "Only rows with this product.").optional() };
const days = (what: string) => ({ from: dateOf(`First ${what} to include`).optional(), to: dateOf(`Last ${what} to include`).optional() });
const status = <const T extends readonly [string, ...string[]]>(values: T) => ({ status: z.enum(values).describe("Only rows in this state. Left out, all of them.").optional() });

/** As people write it, and as actions take it. */
const moneyOf = (money: Money) => ({ amount: formatMoney(money), currency: money.currency, minor: money.minorUnits.toString() });
const listed = <T>({ rows, nextCursor }: Page<T>, show: (row: T) => unknown = (row) => row) => ({ rows: rows.map(show), ...(nextCursor === undefined ? {} : { nextCursor }) });

function salesOrderHead({ order, customer }: ListedSalesOrder) {
  return {
    id: order.id,
    name: `SO ${order.number}`,
    status: order.status,
    customerId: order.partyId,
    customer,
    orderDate: order.orderDate,
    total: moneyOf(computeSalesOrderTotals(order.lines, order.currency, order.scale).grandTotal),
  };
}

const canSeeCosts = ({ context }: AgentIdentity): boolean => context.permissions.has("accounting:read");

function purchaseOrderHead({ order, supplier }: ListedPurchaseOrder, agent: AgentIdentity) {
  return {
    id: order.id,
    name: `PO ${order.number}`,
    status: order.status,
    supplierId: order.vendorPartyId,
    supplier,
    orderDate: order.orderDate,
    expectedDate: order.expectedDate,
    ...(canSeeCosts(agent) ? { total: moneyOf(computePurchaseOrderTotals(order.lines, order.currency, order.scale).grandTotal) } : {}),
  };
}

function invoiceHead({ invoice, number, contact }: ListedInvoice) {
  const total = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale).grandTotal;
  const isOwed = invoice.status !== "draft" && invoice.status !== "voided";
  return {
    id: invoice.id,
    name: `${invoice.direction === "vendor_bill" ? "Bill" : "Invoice"} ${number ?? "draft"}`,
    direction: invoice.direction,
    status: invoice.status,
    contactId: invoice.partyId,
    contact,
    issueDate: invoice.issueDate,
    dueDate: invoice.dueDate,
    total: moneyOf(total),
    ...(isOwed ? { unpaid: moneyOf(subtractMoney(total, invoice.amountPaid)) } : {}),
  };
}

/** Infers the input type, which a plain array of tools would lose. */
const tool = <I>(definition: ReadTool<I>): ReadTool => definition as unknown as ReadTool;

/** Every amount inside an answer, shown like the others. */
function withMoney(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withMoney);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return "minorUnits" in value ? moneyOf(value as Money) : Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, withMoney(inner)]));
}

const ANY_READ: readonly Permission[] = ["crm:read", "accounting:read", "inventory:read", "purchase:read"];

/** In the order agents see them. */
export const READS: readonly ReadTool[] = [
  tool({
    name: "company.get",
    title: "Read the company",
    description: "Gives the company's name, its currency and decimals, today's date on the server (UTC), and your own name and permissions.",
    permissions: ANY_READ,
    input: z.object({}).strict(),
    async run(db, agent) {
      const company = await getCompany(db, agent.context);
      return {
        name: company.name,
        currency: company.functionalCurrency,
        decimals: company.scale,
        today: serverToday(),
        agent: { name: agent.name, permissions: [...agent.context.permissions].sort() },
      };
    },
  }),
  tool({
    name: "pulse.brief.get",
    title: "Read the daily brief",
    description: [
      "Gives how the company is doing today: its main figures, and findings, which are what needs a look. Start here for a question about the business as a whole.",
      "revenue, costOfGoodsSold and grossMargin cover the last 30 days (now) and the 30 before (before). cash, customersOwe, suppliersAreOwed and goodsNotBilled are balances today. cashAfterSettling is cash once everyone has paid. openDeals is weighted by the chance to win.",
      "state stopped means the books are wrong: tell the user first, and do not rely on the other figures. attention means a person should look.",
      "ledger_unbalanced: debits and credits differ. customers_late and suppliers_late: unpaid past the due date, with the days of the oldest. one_customer_owes_most: over 40% of what customers owe. margin_fell: by 5 points or more. purchase_prices_drifted: bills differ from standard cost by over 2% of cost of goods sold. payment_account_unmarked: a payment used an account not marked as bank or cash, so cash leaves it out. stock_low: how many products are below their minimum (low) and how many wait for a late order (late), with three of them named, low ones first and then by code, each with its state; inventory.reorder.list has them all.",
      "Shares and margins are in basis points: 2500 is 25%. A figure with unknown says why there is none; never call it zero. A figure that is not there needs a permission you do not have. notChecked lists the checks that could not run.",
    ].join(" "),
    permissions: BRIEF_PERMISSIONS,
    input: z.object({}).strict(),
    run: async (db, { context }) => withMoney(await readBrief(db, context, serverToday())),
  }),
  tool({
    name: "pulse.report.run",
    title: "Run a report",
    description: [
      "Adds up records and answers one question, such as who owes the most or sales by month. Use it instead of adding up lists yourself.",
      "Each dataset has its own fields.",
      "invoices (customer invoices and supplier bills): group by direction, status, partyId; show grand_total (with tax), amount_paid, open_amount (still unpaid), count; date issueDate. direction is customer_invoice or vendor_bill; status is posted, partially_paid, paid, draft or voided.",
      "ledger_lines: group by accountId, accountType; show debit, credit, net (debit less credit, so revenue is negative), line_count; date entryDate.",
      "opportunities (deals): group by stageId, stageCategory (open, won, lost), partyId; show expected_revenue, weighted_revenue (by the chance to win, open deals only), count; date expectedCloseDate.",
      "purchase_orders: group by vendorPartyId, status; show grand_total (with tax), count; date orderDate.",
      "inventory_valuation (stock value now): group by productId; show value, layer_count; date receivedDate. A first-in-first-out product has one layer for each receipt still in stock. A product at average or standard cost has one layer in all, dated at its last receipt, so do not use its date as the age of its stock.",
      "Drafts, voided invoices and cancelled orders are left out unless a filter names status. Rows carry names next to ids. totals covers every row that matched, one for each currency, also when truncated is true. Never add up amounts in different currencies.",
    ].join(" "),
    permissions: ANY_REPORT,
    input: reportQuestion,
    run: async (db, { context }, question) => withMoney(await runReport(db, context, question)),
  }),
  tool({
    name: "contact.list",
    title: "List contacts",
    description: "Lists customers, suppliers and other contacts by name.",
    permissions: ["crm:read", "purchase:read", "accounting:read"],
    input: z.object({ ...search("name"), ...active("contacts"), ...page }).strict(),
    run: async (db, { context }, input) => listed(await pageParties(db, context, input)),
  }),
  tool({
    name: "crm.stage.list",
    title: "List deal stages",
    description: "Lists the stages a deal goes through, in order, with the usual chance of winning in hundredths of a percent.",
    permissions: ["crm:read"],
    input: z.object(page).strict(),
    run: async (db, { context }, input) => listed(await pageStages(db, context, input)),
  }),
  tool({
    name: "crm.opportunity.list",
    title: "List deals",
    description: "Lists deals by title, with their stage and expected value.",
    permissions: ["crm:read"],
    input: z.object({ ...search("title or contact"), stageId: idOf("a stage", "crm.stage.list", "Only deals in this stage.").optional(), ...byContact, ...page }).strict(),
    run: async (db, { context }, input) =>
      listed(await pageOpportunities(db, context, input), ({ opportunity, contact, stage }) => ({
        id: opportunity.id,
        title: opportunity.title,
        contactId: opportunity.partyId,
        contact,
        stageId: opportunity.stageId,
        stage,
        expectedRevenue: moneyOf(opportunity.expectedRevenue),
        probabilityBps: opportunity.probabilityBps,
        expectedCloseDate: opportunity.expectedCloseDate,
        lostReason: opportunity.lostReason,
      })),
  }),
  tool({
    name: "crm.order.list",
    title: "List sales orders",
    description: "Lists sales orders, newest first, without their lines.",
    permissions: ["crm:read"],
    input: z
      .object({ ...search("number or customer"), ...status(["draft", "sent", "confirmed", "invoiced", "cancelled"]), ...byContact, ...byProduct, ...days("order date"), ...page })
      .strict(),
    run: async (db, { context }, input) => listed(await pageSalesOrders(db, context, input), salesOrderHead),
  }),
  tool({
    name: "crm.order.get",
    title: "Read a sales order",
    description: "Gives one sales order with its lines and how much of each was delivered.",
    permissions: ["crm:read"],
    input: z.object({ orderId: idOf("the sales order", "crm.order.list") }).strict(),
    async run(db, { context }, { orderId }) {
      const found = await loadListedSalesOrder(db, context, orderId);
      const { order } = found;
      return {
        ...salesOrderHead(found),
        validUntil: order.validUntil,
        opportunityId: order.opportunityId,
        invoiceId: order.invoiceId,
        lines: order.lines.map((line, index) => ({
          lineNo: index + 1,
          productId: line.productId,
          description: line.description,
          quantity: line.quantity,
          delivered: line.deliveredQty,
          unitPrice: moneyOf(line.unitPrice),
          discountBps: line.discountBps,
          taxRateBps: line.taxRateBps,
        })),
      };
    },
  }),
  tool({
    name: "inventory.product.list",
    title: "List products",
    description: "Lists products by code, with the unit each is counted in.",
    permissions: ["inventory:read"],
    input: z.object({ ...search("code or name"), ...active("products"), ...page }).strict(),
    run: async (db, { context }, input) =>
      listed(await pageProducts(db, context, input), ({ id, sku, name, uom, isActive }) => ({ id, code: sku, name, unit: uom, isActive })),
  }),
  tool({
    name: "inventory.stock.list",
    title: "List stock",
    description: "Lists what is on hand, reserved and available, by product and place. Empty places are listed too, because goods can go there.",
    permissions: ["inventory:read"],
    input: z.object({ ...search("product code, product name or place"), ...byProduct, ...page }).strict(),
    run: async (db, { context }, input) =>
      listed(await pageStock(db, context, input), ({ productId, sku, product, uom, locationId, location, onHand, reserved, available }) => ({
        productId,
        code: sku,
        product,
        unit: uom,
        placeId: locationId,
        place: location,
        onHand,
        reserved,
        available,
      })),
  }),
  tool({
    name: "inventory.delivery.list",
    title: "List what is left to deliver",
    description: "Lists the lines of confirmed sales orders that still have goods to send, oldest order first.",
    permissions: ["inventory:read"],
    input: z.object({ ...search("order number, customer or product"), ...byProduct, ...page }).strict(),
    run: async (db, { context }, input) =>
      listed(await pageDeliveries(db, context, input), ({ orderId, orderNumber, lineNo, orderDate, customer, productId, sku, product, uom, ordered, delivered, remaining }) => ({
        orderId,
        order: `SO ${orderNumber}`,
        lineNo,
        orderDate,
        customer,
        productId,
        code: sku,
        product,
        unit: uom,
        ordered,
        delivered,
        remaining,
      })),
  }),
  tool({
    name: "inventory.reorder.list",
    title: "List stock levels",
    description:
      "Lists the products that have a minimum stock level, by code: what is on hand, on order from suppliers and still to deliver, and whether it is low (order more), waiting (enough is on order) or enough.",
    permissions: ["inventory:read"],
    input: z.object({ ...search("product code or name"), ...byProduct, state: z.enum(["low", "waiting", "enough"]).describe("Only products in this state. Left out, all of them.").optional(), ...page }).strict(),
    run: async (db, { context }, { limit, cursor, ...filter }) =>
      listed(
        await readStockLevels(db, context, { ...filter, today: new Date().toISOString().slice(0, 10), page: { limit, cursor } }),
        ({ ruleId: _rule, sku, unit, locationId, minQty, maxQty, multipleQty, onHandQty, reservedQty, onOrderQty, toDeliverQty, expectedQty, orderQty, ...rest }) => ({
          ...rest,
          code: sku,
          unit,
          placeId: locationId,
          minimum: minQty,
          target: maxQty,
          multiple: multipleQty,
          onHand: onHandQty,
          reserved: reservedQty,
          onOrder: onOrderQty,
          toDeliver: toDeliverQty,
          expected: expectedQty,
          toOrder: orderQty,
        }),
      ),
  }),
  tool({
    name: "purchase.order.list",
    title: "List purchase orders",
    description: "Lists purchase orders, newest first, without their lines.",
    permissions: ["purchase:read"],
    input: z
      .object({
        ...search("number or supplier"),
        ...status(["rfq", "sent", "confirmed", "partially_received", "received", "billed", "cancelled"]),
        ...byContact,
        ...byProduct,
        ...days("order date"),
        ...page,
      })
      .strict(),
    run: async (db, agent, input) => listed(await pagePurchaseOrders(db, agent.context, input), (row) => purchaseOrderHead(row, agent)),
  }),
  tool({
    name: "purchase.order.get",
    title: "Read a purchase order",
    description: "Gives one purchase order with its lines and how much of each was received and billed.",
    permissions: ["purchase:read"],
    input: z.object({ orderId: idOf("the purchase order", "purchase.order.list") }).strict(),
    async run(db, agent, { orderId }) {
      const found = await loadListedPurchaseOrder(db, agent.context, orderId);
      return {
        ...purchaseOrderHead(found, agent),
        lines: found.order.lines.map((line) => ({
          lineId: line.lineId,
          productId: line.productId,
          description: line.description,
          ordered: line.orderedQty,
          received: line.receivedQty,
          billed: line.billedQty,
          ...(canSeeCosts(agent) ? { unitPrice: moneyOf(line.unitPrice) } : {}),
          taxRateBps: line.taxRateBps,
        })),
        // Places belong to inventory, for people too.
        ...(agent.context.permissions.has("inventory:read") ? { supplierPlaces: await listSupplierPlaces(db, agent.context) } : {}),
      };
    },
  }),
  tool({
    name: "accounting.invoice.list",
    title: "List invoices and bills",
    description: "Lists customer invoices and supplier bills, newest first, with what is still unpaid and without their lines.",
    permissions: ["accounting:read"],
    input: z
      .object({
        ...search("number or contact"),
        direction: z.enum(["customer_invoice", "vendor_bill"]).describe("Only invoices to customers, or only bills from suppliers. Left out, both.").optional(),
        ...status(["draft", "posted", "partially_paid", "paid", "voided"]),
        ...byContact,
        ...days("date on the document"),
        ...page,
      })
      .strict(),
    run: async (db, { context }, input) => listed(await pageInvoices(db, context, input), invoiceHead),
  }),
  tool({
    name: "accounting.invoice.get",
    title: "Read an invoice or bill",
    description: "Gives one invoice or bill with its lines and payments.",
    permissions: ["accounting:read"],
    input: z.object({ invoiceId: idOf("the invoice or bill", "accounting.invoice.list") }).strict(),
    async run(db, { context }, { invoiceId }) {
      const found = await findListedInvoice(db, context, invoiceId);
      if (found === undefined) {
        throw new RecordNotFoundError("Invoice not found");
      }
      const { invoice } = found;
      const { lineSubtotals } = computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale);
      return {
        ...invoiceHead(found),
        /** Its purchase order counts on it, so it cannot be voided. */
        isFromPurchaseOrder: await isMatchedBill(db, context, invoice.id),
        lines: invoice.lines.map((line, index) => ({
          description: line.description,
          quantity: line.quantity,
          unitPrice: moneyOf(line.unitPrice),
          discountBps: line.discountBps ?? 0,
          taxRateBps: line.taxRateBps,
          /** After the discount, before tax. */
          net: moneyOf(lineSubtotals[index]!),
          accountId: line.revenueOrExpenseAccountId,
        })),
        payments: (await listPayments(db, context, invoice)).map(({ id, date, amount, reversedOn, isRecorded }) => ({
          // One from a bank statement cannot be reversed by itself, so it gets no id to try with.
          ...(isRecorded ? { paymentId: id } : { isFromBankStatement: true }),
          date,
          amount: moneyOf(amount),
          reversedOn: reversedOn ?? undefined,
        })),
      };
    },
  }),
  tool({
    name: "accounting.account.list",
    title: "List accounts",
    description: "Lists the chart of accounts by code, each with its balance, the side it is on, and isCash: whether it is marked as a bank or cash account.",
    permissions: ["accounting:read"],
    input: z
      .object({
        ...search("code or name"),
        type: z.enum(["asset", "liability", "equity", "revenue", "expense"]).describe("Only accounts of this kind. Bank and cash accounts are assets.").optional(),
        ...active("accounts"),
        ...page,
      })
      .strict(),
    run: async (db, { context }, input) =>
      listed(await pageAccounts(db, context, input), ({ id, code, name, type, isActive, isCash, balance }) => ({
        id,
        code,
        name,
        type,
        isActive,
        isCash,
        balance: { side: balance.side, ...moneyOf(balance.amount) },
      })),
  }),
  tool({
    name: "accounting.journal.list",
    title: "List journal entries",
    description: "Lists journal entries, newest first, with their lines.",
    permissions: ["accounting:read"],
    input: z.object({ ...search("number or memo"), ...days("posting date"), ...page }).strict(),
    run: async (db, { context }, input) =>
      listed(await pageJournalEntries(db, context, input), ({ id, number, entryDate, memo, sourceType, reversalOf, lines }) => ({
        id,
        name: `Entry ${number}`,
        entryDate,
        memo: memo ?? undefined,
        source: sourceType,
        reverses: reversalOf === null ? undefined : `Entry ${reversalOf}`,
        lines: lines.map(({ accountId, account, contact, side, amount }) => ({ accountId, account, contact: contact ?? undefined, side, ...moneyOf(amount) })),
      })),
  }),
  tool({
    name: "accounting.period.list",
    title: "List fiscal periods",
    description: "Lists fiscal periods, oldest first. Nothing can be posted in a closed one.",
    permissions: ["accounting:read"],
    input: z.object({ ...status(["open", "closed"]), ...page }).strict(),
    run: async (db, { context }, input) => listed(await pageFiscalPeriods(db, context, input)),
  }),
];
