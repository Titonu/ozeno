import { sql } from "drizzle-orm";
import { addMoney, createMoney, subtractMoney, type Money } from "@ozeno/kernel";
import { RecordNotFoundError, type AuthorizedContext, type OzenoDb, type Permission, type ProposalOnRecord, type ProposalStep, type RecordRef } from "@ozeno/kernel/db";
import { computeInvoiceTotals, type Invoice } from "@ozeno/accounting";
import { loadInvoices } from "@ozeno/accounting/pg";
import { loadSalesOrders } from "@ozeno/crm/pg";
import { loadPurchaseOrders } from "@ozeno/purchase/pg";

/**
 * Where a record stands (specs/record-page.spec.md §3): the documents that belong to one order or
 * invoice, each as one step. Which documents belong together is known here and nowhere else, so the
 * modules do not import each other for it.
 *
 * A step whose module the reader may not read holds no number, amount, date or link: only what the
 * order's own status already tells.
 */

export const CHAIN_KINDS = ["sales_order", "purchase_order", "invoice"] as const;
export type ChainKind = (typeof CHAIN_KINDS)[number];

/** The read permission of the page's own record. Without it the route answers 403 before any query. */
export const CHAIN_PERMISSION: Readonly<Record<ChainKind, Permission>> = {
  sales_order: "crm:read",
  purchase_order: "purchase:read",
  invoice: "accounting:read",
};

/** What an order's status says about a step the reader may not read. */
type Told = "invoiced" | "not_invoiced" | "nothing_received" | "part_received" | "received" | "billed";

interface Hidden {
  readonly restricted: true;
  readonly told?: Told;
}

/** Set on a step that a pending proposal, which the reader may see, would change. Its words and numbers stay as they are. */
interface Proposable {
  readonly proposed?: true;
}

interface OrderStep extends Proposable {
  readonly step: "order";
  readonly kind: "sales_order" | "purchase_order";
  readonly here: boolean;
  readonly id: string;
  readonly number?: string;
  readonly status: string;
  readonly date: string;
}

type MovedStep = Proposable & { readonly step: "delivery" | "receipt" } & (
  | Hidden
  | {
      readonly state: "not_needed" | "none" | "part" | "all";
      /** Lines moved in full, of the lines that move stock. */
      readonly done: number;
      readonly of: number;
    }
);

interface ChainDocument {
  readonly id: string;
  readonly number?: string;
  readonly direction: Invoice["direction"];
  readonly status: Invoice["status"];
  readonly total: Money;
}

type DocumentStep = Proposable & { readonly step: "invoice" | "bill"; readonly here: boolean } & (
  | Hidden
  | {
      readonly documents: readonly ChainDocument[];
      /** Of every document that is not void, when there are several. */
      readonly total?: Money;
    }
);

type PaymentStep = Proposable & { readonly step: "payment" } & (
  | Hidden
  | { readonly state: "not_due" }
  | {
      readonly state: "none" | "part" | "paid";
      readonly received: Money;
      readonly open: Money;
      /** The earliest due date of a document that is still open. */
      readonly dueDate?: string;
    }
);

export type ChainStep = OrderStep | MovedStep | DocumentStep | PaymentStep;

export interface Chain {
  readonly kind: ChainKind;
  readonly id: string;
  readonly currency: string;
  readonly steps: readonly ChainStep[];
}

const scope = (ctx: AuthorizedContext, alias: string) => sql`${sql.raw(alias)}.tenant_id = ${ctx.tenantId} AND ${sql.raw(alias)}.company_id = ${ctx.companyId}`;

interface Counts extends Record<string, unknown> {
  readonly of: number;
  readonly done: number;
  readonly started: number;
}

/** Counts the lines whose stock moves add up to what was ordered, in the database, so no quantity is rounded. */
function moved(counts: Counts | undefined): { readonly state: "not_needed" | "none" | "part" | "all"; readonly done: number; readonly of: number } {
  const { of, done, started } = counts ?? { of: 0, done: 0, started: 0 };
  return { state: of === 0 ? "not_needed" : done === of ? "all" : started === 0 ? "none" : "part", done, of };
}

async function deliveredLines(db: OzenoDb, ctx: AuthorizedContext, orderId: string) {
  const { rows } = await db.execute<Counts>(sql`
    SELECT count(*)::int AS of,
           (count(*) FILTER (WHERE coalesce(m.quantity, 0) = l.quantity))::int AS done,
           (count(*) FILTER (WHERE coalesce(m.quantity, 0) > 0))::int AS started
      FROM ozeno.sales_order_lines l
      LEFT JOIN (
        SELECT s.sales_line_no, sum(s.quantity) AS quantity
          FROM ozeno.stock_moves s
         WHERE ${scope(ctx, "s")} AND s.sales_order_id = ${orderId}
         GROUP BY s.sales_line_no
      ) m ON m.sales_line_no = l.line_no
     WHERE ${scope(ctx, "l")} AND l.order_id = ${orderId} AND l.product_id IS NOT NULL`);
  return moved(rows[0]);
}

async function receivedLines(db: OzenoDb, ctx: AuthorizedContext, orderId: string) {
  const { rows } = await db.execute<Counts>(sql`
    SELECT count(*)::int AS of,
           (count(*) FILTER (WHERE coalesce(m.quantity, 0) = l.ordered_qty))::int AS done,
           (count(*) FILTER (WHERE coalesce(m.quantity, 0) > 0))::int AS started
      FROM ozeno.purchase_order_lines l
      LEFT JOIN (
        SELECT s.purchase_line_id, sum(s.quantity) AS quantity
          FROM ozeno.stock_moves s
         WHERE ${scope(ctx, "s")} AND s.purchase_order_id = ${orderId}
         GROUP BY s.purchase_line_id
      ) m ON m.purchase_line_id = l.line_id
     WHERE ${scope(ctx, "l")} AND l.order_id = ${orderId}`);
  return moved(rows[0]);
}

async function billIds(db: OzenoDb, ctx: AuthorizedContext, orderId: string): Promise<readonly string[]> {
  const { rows } = await db.execute<{ id: string }>(
    sql`SELECT DISTINCT b.invoice_id AS id FROM ozeno.purchase_bill_lines b WHERE ${scope(ctx, "b")} AND b.order_id = ${orderId}`,
  );
  return rows.map((row) => row.id);
}

/** The order that points to an invoice or a bill, if there is one. */
async function orderOf(db: OzenoDb, ctx: AuthorizedContext, invoiceId: string): Promise<{ readonly kind: "sales_order" | "purchase_order"; readonly id: string } | undefined> {
  const { rows } = await db.execute<{ kind: "sales_order" | "purchase_order"; id: string }>(sql`
    SELECT 'sales_order' AS kind, o.id FROM ozeno.sales_orders o WHERE ${scope(ctx, "o")} AND o.invoice_id = ${invoiceId}
    UNION ALL
    SELECT DISTINCT 'purchase_order' AS kind, b.order_id AS id FROM ozeno.purchase_bill_lines b WHERE ${scope(ctx, "b")} AND b.invoice_id = ${invoiceId}
    ORDER BY kind, id LIMIT 1`);
  return rows[0];
}

const totalOf = (invoice: Invoice): Money => computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale).grandTotal;

/** Invoice numbers are read here, because the loaded invoice does not carry its number. */
async function documentsOf(db: OzenoDb, ctx: AuthorizedContext, ids: readonly string[]): Promise<{ readonly invoices: readonly Invoice[]; readonly documents: readonly ChainDocument[] }> {
  if (ids.length === 0) {
    return { invoices: [], documents: [] };
  }
  const invoices = await loadInvoices(db, ctx, ids);
  const { rows } = await db.execute<{ id: string; number: string | null }>(
    sql`SELECT i.id, i.number::text AS number FROM ozeno.invoices i WHERE ${scope(ctx, "i")} AND i.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`,
  );
  const numbers = new Map(rows.map((row) => [row.id, row.number]));
  const documents = invoices.map((invoice): ChainDocument => {
    const number = numbers.get(invoice.id);
    return { id: invoice.id, ...(number === null || number === undefined ? {} : { number }), direction: invoice.direction, status: invoice.status, total: totalOf(invoice) };
  });
  return { invoices, documents };
}

function documentStep(step: "invoice" | "bill", here: boolean, documents: readonly ChainDocument[]): DocumentStep {
  const counted = documents.filter((document) => document.status !== "voided");
  return {
    step,
    here,
    documents,
    ...(documents.length > 1 && counted.length > 0 ? { total: counted.map((document) => document.total).reduce(addMoney) } : {}),
  };
}

/** Only a posted document is owed: a draft and a void one are not. */
function paymentStep(invoices: readonly Invoice[]): PaymentStep {
  const owed = invoices.filter((invoice) => invoice.status !== "draft" && invoice.status !== "voided");
  const [first] = owed;
  if (first === undefined) {
    return { step: "payment", state: "not_due" };
  }
  const zero = createMoney(0n, first.currency, first.scale);
  const received = owed.map((invoice) => invoice.amountPaid).reduce(addMoney, zero);
  const open = subtractMoney(owed.map(totalOf).reduce(addMoney, zero), received);
  const due = owed
    .filter((invoice) => invoice.dueDate !== undefined && subtractMoney(totalOf(invoice), invoice.amountPaid).minorUnits > 0n)
    .map((invoice) => invoice.dueDate!)
    .sort()[0];
  return {
    step: "payment",
    state: received.minorUnits === 0n ? "none" : open.minorUnits <= 0n ? "paid" : "part",
    received,
    open,
    ...(due === undefined ? {} : { dueDate: due }),
  };
}

const RECEIVED: Readonly<Record<string, Told>> = { partially_received: "part_received", received: "received", billed: "received" };

interface Found {
  readonly currency: string;
  readonly steps: readonly ChainStep[];
}

async function salesChain(db: OzenoDb, ctx: AuthorizedContext, id: string, from: ChainKind): Promise<Found> {
  const can = (permission: Permission) => ctx.permissions.has(permission);
  const [order] = await loadSalesOrders(db, ctx, [id]);
  if (order === undefined) {
    throw new RecordNotFoundError("This sales order was not found");
  }
  const steps: ChainStep[] = [];
  if (can("crm:read")) {
    steps.push({ step: "order", kind: "sales_order", here: from === "sales_order", id: order.id, ...(order.number === undefined ? {} : { number: order.number }), status: order.status, date: order.orderDate });
  }
  if (from === "sales_order") {
    steps.push({ step: "delivery", ...(can("inventory:read") ? await deliveredLines(db, ctx, order.id) : { restricted: true }) });
  }
  if (!can("accounting:read")) {
    steps.push({ step: "invoice", here: false, restricted: true, told: order.status === "invoiced" ? "invoiced" : "not_invoiced" }, { step: "payment", restricted: true });
    return { currency: order.currency, steps };
  }
  const { invoices, documents } = await documentsOf(db, ctx, order.invoiceId === undefined ? [] : [order.invoiceId]);
  steps.push(documentStep("invoice", from === "invoice", documents), paymentStep(invoices));
  return { currency: order.currency, steps };
}

async function purchaseChain(db: OzenoDb, ctx: AuthorizedContext, id: string, from: ChainKind, only?: string): Promise<Found> {
  const can = (permission: Permission) => ctx.permissions.has(permission);
  const [order] = await loadPurchaseOrders(db, ctx, [id]);
  if (order === undefined) {
    throw new RecordNotFoundError("This purchase order was not found");
  }
  const steps: ChainStep[] = [];
  if (can("purchase:read")) {
    steps.push({ step: "order", kind: "purchase_order", here: from === "purchase_order", id: order.id, ...(order.number === undefined ? {} : { number: order.number }), status: order.status, date: order.orderDate });
  }
  if (from === "purchase_order") {
    const told = RECEIVED[order.status] ?? "nothing_received";
    steps.push({ step: "receipt", ...(can("inventory:read") ? await receivedLines(db, ctx, order.id) : { restricted: true, told }) });
  }
  if (!can("accounting:read")) {
    steps.push({ step: "bill", here: false, restricted: true, ...(order.status === "billed" ? { told: "billed" as const } : {}) }, { step: "payment", restricted: true });
    return { currency: order.currency, steps };
  }
  // A bill's own page is about that bill; the order's page counts every bill of the order.
  const { invoices, documents } = await documentsOf(db, ctx, only === undefined ? await billIds(db, ctx, order.id) : [only]);
  steps.push(documentStep("bill", from === "invoice", documents), paymentStep(invoices));
  return { currency: order.currency, steps };
}

/** The caller has already been checked for the read permission of `kind`. */
export async function readChain(db: OzenoDb, ctx: AuthorizedContext, kind: ChainKind, id: string): Promise<Chain> {
  if (kind === "sales_order") {
    return { kind, id, ...(await salesChain(db, ctx, id, kind)) };
  }
  if (kind === "purchase_order") {
    return { kind, id, ...(await purchaseChain(db, ctx, id, kind)) };
  }
  const { invoices, documents } = await documentsOf(db, ctx, [id]);
  const [invoice] = invoices;
  if (invoice === undefined) {
    throw new RecordNotFoundError("This invoice was not found");
  }
  const order = await orderOf(db, ctx, id);
  const steps =
    order === undefined
      ? [documentStep(invoice.direction === "vendor_bill" ? "bill" : "invoice", true, documents), paymentStep(invoices)]
      : (await (order.kind === "sales_order" ? salesChain(db, ctx, order.id, kind) : purchaseChain(db, ctx, order.id, kind, id))).steps;
  return { kind, id, currency: invoice.currency, steps };
}

/**
 * The records of one chain: the order and its invoice or bills. A bill's own page is about the order
 * and that bill, as its strip is. The caller has been checked for the read permission of `kind`.
 */
export async function chainRecords(db: OzenoDb, ctx: AuthorizedContext, kind: ChainKind, id: string): Promise<readonly RecordRef[]> {
  const invoice = (invoiceId: string): RecordRef => ({ entity: "invoice", recordId: invoiceId });
  if (kind === "sales_order") {
    const [order] = await loadSalesOrders(db, ctx, [id]);
    if (order === undefined) {
      throw new RecordNotFoundError("This sales order was not found");
    }
    return [{ entity: kind, recordId: id }, ...(order.invoiceId === undefined ? [] : [invoice(order.invoiceId)])];
  }
  if (kind === "purchase_order") {
    const [order] = await loadPurchaseOrders(db, ctx, [id]);
    if (order === undefined) {
      throw new RecordNotFoundError("This purchase order was not found");
    }
    return [{ entity: kind, recordId: id }, ...(await billIds(db, ctx, id)).map(invoice)];
  }
  const { rows } = await db.execute(sql`SELECT 1 FROM ozeno.invoices i WHERE ${scope(ctx, "i")} AND i.id = ${id}`);
  if (rows.length === 0) {
    throw new RecordNotFoundError("This invoice was not found");
  }
  const order = await orderOf(db, ctx, id);
  return [...(order === undefined ? [] : [{ entity: order.kind, recordId: order.id }]), invoice(id)];
}

const STEP_OF: Readonly<Record<ChainStep["step"], ProposalStep>> = { order: "order", delivery: "goods", receipt: "goods", invoice: "document", bill: "document", payment: "payment" };

/**
 * Marks the steps that a pending proposal about one of the chain's records would change. On the page of
 * an invoice or bill the document and payment steps show that document alone, so only a proposal about
 * that document marks them: one that would add another bill to the order changes neither.
 */
export function withProposed(chain: Chain, records: readonly RecordRef[], proposals: readonly ProposalOnRecord[]): Chain {
  const inChain = new Set(records.map((record) => JSON.stringify([record.entity, record.recordId])));
  const ofThisDocument = (record: ProposalOnRecord["records"][number]): boolean =>
    chain.kind !== "invoice" || (record.step !== "document" && record.step !== "payment") || (record.entity === "invoice" && record.recordId === chain.id);
  const proposed = new Set(
    proposals
      .filter((proposal) => proposal.status === "pending")
      .flatMap((proposal) => proposal.records.filter((record) => inChain.has(JSON.stringify([record.entity, record.recordId])) && ofThisDocument(record)).map((record) => record.step)),
  );
  return { ...chain, steps: chain.steps.map((step) => (proposed.has(STEP_OF[step.step]) ? { ...step, proposed: true as const } : step)) };
}
