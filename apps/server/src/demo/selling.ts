import { z } from "zod";
import { accountId, contactId, productId } from "./base.js";
import { daysBefore } from "./dates.js";
import { demoId } from "./ids.js";
import { productName, SALES, sellPrice, TAX_BPS, type PlannedSale } from "./plan.js";
import type { Got, Read, Step } from "./runner.js";

/**
 * The Selling chapter (specs/demo-company.spec.md §4): deals, orders, deliveries, invoices and the money
 * that comes in. Dewi sells and invoices, Agus delivers, Budi books the payments.
 */

const invoiceAnswer = z.object({ invoice: z.object({ id: z.string() }) });
const invoiceRead = z.object({ unpaid: z.object({ minor: z.string() }) });

export const saleId = (key: string): string => demoId(`sale/${key}`);
export const invoiceKey = (key: string): string => `invoice/${key}`;
/** The id of the invoice a sale was given. The system chose it. */
export const invoiceIdOf = (got: Got, key: string): string => invoiceAnswer.parse(got(invoiceKey(key))).invoice.id;
export const unpaidOf = async (read: Read, invoiceId: string): Promise<bigint> => BigInt(invoiceRead.parse(await read("accounting.invoice.get", { invoiceId })).unpaid.minor);

function stepsOf(sale: PlannedSale, today: string): readonly Step[] {
  const on = (day: number): string => daysBefore(today, day);
  const id = saleId(sale.key);
  const steps: Step[] = [
    {
      date: on(sale.orderDay),
      as: "dewi",
      action: "crm.order.create",
      input: {
        id,
        partyId: contactId(sale.customer),
        ...(sale.key === "hotel" ? { opportunityId: dealId("hotel") } : {}),
        orderDate: on(sale.orderDay),
        lines: sale.lines.map((line) => ({ productId: productId(line.sku), description: productName(line.sku), quantity: line.quantity, unitPriceMinor: sellPrice(line.sku), taxRateBps: TAX_BPS })),
      },
    },
  ];
  if (sale.confirmDay !== undefined) {
    steps.push({ date: on(sale.confirmDay), as: "dewi", action: "crm.order.confirm", input: { orderId: id, confirmedDate: on(sale.confirmDay) } });
  }
  for (const delivery of sale.deliveries) {
    steps.push({
      date: on(delivery.day),
      as: "agus",
      action: "crm.order.deliver_line",
      input: { id: demoId(`delivery/${sale.key}/${delivery.lineNo}`), orderId: id, lineNo: delivery.lineNo, quantity: delivery.quantity, deliveryDate: on(delivery.day) },
    });
  }
  if (sale.invoiceDay !== undefined) {
    const invoiceDay = sale.invoiceDay;
    steps.push({
      date: on(invoiceDay),
      as: "dewi",
      action: "crm.order.invoice_and_post",
      key: invoiceKey(sale.key),
      input: { orderId: id, issueDate: on(invoiceDay), dueDate: on(invoiceDay - (sale.terms ?? 0)) },
    });
  }
  sale.payments.forEach((payment, index) => {
    steps.push({
      date: on(payment.day),
      as: "budi",
      action: "accounting.payment.record",
      input: async (read, got) => {
        const invoiceId = invoiceIdOf(got, sale.key);
        const unpaid = await unpaidOf(read, invoiceId);
        return {
          id: demoId(`payment/sale/${sale.key}/${index + 1}`),
          invoiceId,
          amountMinor: (payment.part === "half" ? unpaid / 2n : unpaid).toString(),
          paymentDate: on(payment.day),
          accountId: await accountId(read, payment.account),
        };
      },
    });
  });
  if (sale.voidDay !== undefined) {
    const voidDay = sale.voidDay;
    steps.push({ date: on(voidDay), as: "budi", action: "accounting.invoice.void", input: (_read, got) => ({ invoiceId: invoiceIdOf(got, sale.key), voidDate: on(voidDay) }) });
  }
  if (sale.cancelDay !== undefined) {
    steps.push({ date: on(sale.cancelDay), as: "dewi", action: "crm.order.cancel", input: { orderId: id } });
  }
  return steps;
}

/* ---- Deals: one in every stage, one won and one lost with its reason ---- */

const dealId = (key: string): string => demoId(`deal/${key}`);

interface Deal {
  readonly key: string;
  readonly customer: string;
  readonly title: string;
  /** Whole rupiah. */
  readonly expected: string;
  readonly createdDay: number;
  /** Each move to another stage: [day, stage, why it was lost]. Setup names the stages. */
  readonly moves: readonly (readonly [day: number, stage: string, lostReason?: string])[];
}

const DEALS: readonly Deal[] = [
  { key: "hotel", customer: "hotel-nusa-indah", title: "Restaurant refit, 12 chairs and tables", expected: "52000000", createdDay: 55, moves: [[50, "qualified"], [45, "proposal"], [41, "negotiation"], [38, "won"]] },
  { key: "villa-rooms", customer: "villa-teratai-ubud", title: "Eight guest rooms, beds and side tables", expected: "96000000", createdDay: 30, moves: [[22, "qualified"], [12, "proposal"], [5, "negotiation"]] },
  { key: "sekolah-library", customer: "sekolah-alam-lestari", title: "Library shelving", expected: "41000000", createdDay: 25, moves: [[18, "qualified"], [9, "proposal"]] },
  { key: "garis-office", customer: "kantor-arsitek-garis", title: "Studio desks for the new office", expected: "28000000", createdDay: 16, moves: [[10, "qualified"]] },
  { key: "pantai-terrace", customer: "penginapan-pantai-karang", title: "Terrace benches", expected: "19500000", createdDay: 6, moves: [] },
  { key: "galeri-display", customer: "galeri-rupa-jawa", title: "Display cabinets for the new wing", expected: "64000000", createdDay: 48, moves: [[40, "qualified"], [31, "proposal"], [15, "lost", "They chose a supplier who could deliver a month sooner"]] },
  { key: "sentosa-resale", customer: "toko-perabot-sentosa", title: "Resale range for the Semarang shop", expected: "35000000", createdDay: 3, moves: [] },
];

function dealSteps(deal: Deal, today: string): readonly Step[] {
  const on = (day: number): string => daysBefore(today, day);
  return [
    {
      date: on(deal.createdDay),
      as: "dewi",
      action: "crm.opportunity.create",
      input: { id: dealId(deal.key), partyId: contactId(deal.customer), title: deal.title, expectedRevenueMinor: deal.expected, expectedCloseDate: on(deal.createdDay - 45) },
    },
    ...deal.moves.map(
      ([day, stage, lostReason]): Step => ({
        date: on(day),
        as: "dewi",
        action: "crm.opportunity.advance",
        input: { opportunityId: dealId(deal.key), targetStageId: stage, ...(lostReason === undefined ? {} : { lostReason }) },
      }),
    ),
  ];
}

export function sellingSteps(today: string): readonly Step[] {
  return [
    { date: daysBefore(today, 60), as: "dewi", action: "crm.contact.update", input: { contactId: contactId("hotel-nusa-indah"), email: "pengadaan@hotelnusaindah.example" } },
    ...DEALS.flatMap((deal) => dealSteps(deal, today)),
    ...SALES.flatMap((sale) => stepsOf(sale, today)),
  ];
}
