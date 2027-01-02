import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { createMoney } from "@ozeno/kernel";
import { invoices } from "@ozeno/accounting/pg";
import { computeSalesOrderTotals } from "@ozeno/crm";
import { loadListedSalesOrder, opportunities, pageDeliveries, pageOpportunities, pageSalesOrders, readPipelineTotal } from "@ozeno/crm/pg";
import { findStockPlaces, loadValuationAccounts, pageCostLayers, pageProductCards, pageStock } from "@ozeno/inventory/pg";
import { computePurchaseOrderTotals } from "@ozeno/purchase";
import { loadListedPurchaseOrder, pagePurchaseOrders } from "@ozeno/purchase/pg";
import { readStockLevels } from "@ozeno/pulse/pg";
import { getCompany, inCompany, journalLines, RecordNotFoundError, type AuthorizedContext, type OzenoDb } from "@ozeno/kernel/db";
import { briefQuery } from "./brief.js";
import { withoutPurchaseCost } from "./costs.js";
import { flag, idOf, isActive, paged, search, SHORT_LIST_LIMIT, type ListRead, type RecordRead } from "./page-parts.js";

/**
 * Sales, Purchasing and Inventory, a page at a time (specs/page-loading.spec.md §3). As everywhere here, no
 * role gets a field that the dashboard does not give it: prices of purchases, costs and invoice numbers are
 * for those who can read accounting.
 */

/** An order holds this many lines at most (`linesOf` in inputs.ts), so one read of its lines gets them all. */
const MOST_LINES = 200;

const seesCosts = (ctx: AuthorizedContext): boolean => ctx.permissions.has("accounting:read");

/** The lines given, each with the places its product can be taken from now. */
async function withPlaces<T extends { readonly productId: string }>(db: OzenoDb, ctx: AuthorizedContext, lines: readonly T[]) {
  const places = await findStockPlaces(db, ctx, lines.map((line) => line.productId));
  return lines.map((line) => ({ ...line, places: places.get(line.productId) ?? [] }));
}

/** The numbers of these invoices, by id. A draft has none. */
async function invoiceNumbers(db: OzenoDb, ctx: AuthorizedContext, ids: readonly string[]) {
  const rows = ids.length === 0 ? [] : await db.select({ id: invoices.id, number: invoices.number, direction: invoices.direction }).from(invoices).where(and(inCompany(invoices, ctx), inArray(invoices.id, [...new Set(ids)])));
  return new Map(rows.map((row) => [row.id, row]));
}

export const TRADE_LISTS: Readonly<Record<string, ListRead>> = {
  /** By code. */
  products: {
    permissions: ["inventory:read"],
    run: (db, ctx, query) => pageProductCards(db, ctx, z.object({ ...paged, ...search, ...isActive, inStock: flag }).strict().parse(query)),
  },
  /** One product in one place, by code, then place. */
  stock: {
    permissions: ["inventory:read"],
    run: (db, ctx, query) => pageStock(db, ctx, z.object({ ...paged, ...search, productId: idOf }).strict().parse(query)),
  },
  /** Whole, because the page puts the low ones first. A company with more is told so. */
  "stock-levels": {
    permissions: ["inventory:read"],
    run: (db, ctx, query) => readStockLevelList(db, ctx, query),
  },
  /** By product code, then oldest. */
  "cost-layers": {
    permissions: ["inventory:read", "accounting:read"],
    needsAll: true,
    async run(db, ctx, query) {
      const { rows, ...rest } = await pageCostLayers(db, ctx, z.object({ ...paged, ...search }).strict().parse(query));
      return { ...rest, rows: rows.map(({ layer, sku, product }) => ({ ...layer, sku, product })) };
    },
  },
  /** What is left to deliver, oldest order first, with where each product is now. */
  deliveries: {
    permissions: ["inventory:read"],
    async run(db, ctx, query) {
      const { rows, ...rest } = await pageDeliveries(db, ctx, z.object({ ...paged, ...search, productId: idOf }).strict().parse(query));
      return { ...rest, rows: await withPlaces(db, ctx, rows) };
    },
  },
  /** By title. The total is of all open deals, whatever the search. */
  opportunities: {
    permissions: ["crm:read"],
    async run(db, ctx, query) {
      const { rows, ...rest } = await pageOpportunities(db, ctx, z.object({ ...paged, ...search, partyId: idOf, notLost: flag }).strict().parse(query));
      const total = await readPipelineTotal(db, ctx);
      const company = total === undefined ? undefined : await getCompany(db, ctx);
      return {
        ...rest,
        rows: rows.map(({ opportunity, contact, stage }) => ({ ...opportunity, contact, stage })),
        ...(total === undefined || company === undefined ? {} : { total: { totalWeighted: createMoney(total.totalWeightedMinor, company.functionalCurrency, company.scale), openCount: total.openCount } }),
      };
    },
  },
  /** By number, newest first. */
  "sales-orders": {
    permissions: ["crm:read"],
    async run(db, ctx, query) {
      const filter = z.object({ ...paged, ...search, status: z.enum(["draft", "sent", "confirmed", "invoiced", "cancelled"]).optional() }).strict().parse(query);
      const { rows, ...rest } = await pageSalesOrders(db, ctx, filter);
      const numbers = seesCosts(ctx) ? await invoiceNumbers(db, ctx, rows.flatMap(({ order }) => (order.invoiceId === undefined ? [] : [order.invoiceId]))) : undefined;
      return {
        ...rest,
        rows: rows.map(({ order, customer }) => {
          const number = order.invoiceId === undefined ? undefined : numbers?.get(order.invoiceId)?.number;
          return {
            id: order.id,
            number: order.number,
            partyId: order.partyId,
            customer,
            orderDate: order.orderDate,
            status: order.status,
            total: computeSalesOrderTotals(order.lines, order.currency, order.scale).grandTotal,
            ...(order.invoiceId === undefined ? {} : { invoiceId: order.invoiceId }),
            ...(number === undefined || number === null ? {} : { invoiceNumber: number.toString() }),
          };
        }),
      };
    },
  },
  /** By number, newest first. Prices and what is received and not billed are for those who can read accounting. */
  "purchase-orders": {
    permissions: ["purchase:read"],
    async run(db, ctx, query) {
      const filter = z.object({ ...paged, ...search, status: z.enum(["rfq", "sent", "confirmed", "partially_received", "received", "billed", "cancelled"]).optional() }).strict().parse(query);
      const { rows, ...rest } = await pagePurchaseOrders(db, ctx, filter);
      return {
        ...rest,
        rows: rows.map(({ order, supplier }) => ({
          id: order.id,
          number: order.number,
          vendorPartyId: order.vendorPartyId,
          supplier,
          orderDate: order.orderDate,
          status: order.status,
          firstItem: order.lines[0]?.description ?? "",
          moreItems: Math.max(order.lines.length - 1, 0),
          ...(seesCosts(ctx) ? { total: computePurchaseOrderTotals(order.lines, order.currency, order.scale).grandTotal } : {}),
        })),
        ...(seesCosts(ctx) ? { total: { interimNet: await readInterimNet(db, ctx) } } : {}),
      };
    },
  },
};

/** `productId` gives the level of one product, which a form needs also when the whole list is too long. */
export async function readStockLevelList(db: OzenoDb, ctx: AuthorizedContext, query: Readonly<Record<string, string | undefined>>, limit = SHORT_LIST_LIMIT) {
  const { today, ...filter } = z.object({ ...briefQuery.shape, ...search, productId: idOf }).strict().parse(query);
  const { rows, nextCursor } = await readStockLevels(db, ctx, { ...filter, today, page: { limit } });
  // Low first, then late, then the rest. Within each the rows stay by product code, as they were read.
  const rank = (row: (typeof rows)[number]): number => (row.state === "low" ? 0 : row.lateSince !== undefined ? 1 : 2);
  return { rows: [...rows].sort((a, b) => rank(a) - rank(b)), tooLong: nextCursor !== undefined };
}

/** The balance of the account for goods received and not billed, debit less credit, in the smallest unit. */
async function readInterimNet(db: OzenoDb, ctx: AuthorizedContext): Promise<bigint> {
  const accountId = (await loadValuationAccounts(db, ctx))?.stockInterimAccountId;
  if (accountId === undefined) {
    return 0n;
  }
  const { scale } = await getCompany(db, ctx);
  const [row] = await db
    .select({ net: sql<string>`(COALESCE(sum(${journalLines.debit} - ${journalLines.credit}), 0) * power(10::numeric, ${scale}::int))::text` })
    .from(journalLines)
    .where(and(inCompany(journalLines, ctx), eq(journalLines.accountId, accountId)));
  return BigInt((row?.net ?? "0").replace(/\.0*$/, ""));
}

/** The same answer for an order of another company as for one that does not exist. */
async function found<T>(what: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (err instanceof RecordNotFoundError) {
      throw new RecordNotFoundError(`${what} not found`);
    }
    throw err;
  }
}

/** One whole sales order as the dashboard gave it, with the names its page shows and what is left to deliver. */
async function readSalesOrderRecord(db: OzenoDb, ctx: AuthorizedContext, id: string) {
  const { order, customer } = await found("Sales order", () => loadListedSalesOrder(db, ctx, id));
  const [deal] = order.opportunityId === undefined ? [] : await db.select({ title: opportunities.title }).from(opportunities).where(and(inCompany(opportunities, ctx), eq(opportunities.id, order.opportunityId)));
  const invoice = seesCosts(ctx) && order.invoiceId !== undefined ? (await invoiceNumbers(db, ctx, [order.invoiceId])).get(order.invoiceId) : undefined;
  const deliveries = ctx.permissions.has("inventory:read") ? await withPlaces(db, ctx, (await pageDeliveries(db, ctx, { limit: MOST_LINES, orderId: id })).rows) : undefined;
  return {
    ...order,
    total: computeSalesOrderTotals(order.lines, order.currency, order.scale).grandTotal,
    customer,
    ...(deal === undefined ? {} : { deal: deal.title }),
    ...(invoice === undefined ? {} : { invoice: { id: invoice.id, direction: invoice.direction, ...(invoice.number === null ? {} : { number: invoice.number.toString() }) } }),
    ...(deliveries === undefined ? {} : { deliveries }),
  };
}

/** One whole purchase order as the dashboard gave it: without prices for those who cannot read accounting. */
async function readPurchaseOrderRecord(db: OzenoDb, ctx: AuthorizedContext, id: string) {
  const { order, supplier } = await found("Purchase order", () => loadListedPurchaseOrder(db, ctx, id));
  return seesCosts(ctx)
    ? { ...order, total: computePurchaseOrderTotals(order.lines, order.currency, order.scale).grandTotal, supplier }
    : { ...withoutPurchaseCost(order), supplier };
}

export const TRADE_RECORDS: Readonly<Record<string, RecordRead>> = {
  sales_order: { permissions: ["crm:read"], run: readSalesOrderRecord },
  purchase_order: { permissions: ["purchase:read"], run: readPurchaseOrderRecord },
};
