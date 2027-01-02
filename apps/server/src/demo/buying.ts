import { z } from "zod";
import { accountId, contactId, productId } from "./base.js";
import { daysBefore } from "./dates.js";
import { demoId } from "./ids.js";
import { buyPrice, PURCHASES, TAX_BPS, type PlannedPurchase } from "./plan.js";
import type { Got, Step } from "./runner.js";

/**
 * The Buying chapter (specs/demo-company.spec.md §4): orders to partner workshops and suppliers, received,
 * billed and paid. Budi, the accountant, places the orders, Agus receives the goods.
 */

const orderAnswer = z.object({ order: z.object({ id: z.string(), lines: z.array(z.object({ lineId: z.string() })) }) });
const billAnswer = z.object({ bill: z.object({ id: z.string() }) });
const invoiceRead = z.object({ unpaid: z.object({ minor: z.string() }) });

const orderKey = (purchase: PlannedPurchase): string => `purchase/${purchase.key}`;
/** The order as it was created. Its line ids are the system's. */
const orderOf = (got: Got, purchase: PlannedPurchase) => orderAnswer.parse(got(orderKey(purchase))).order;

function stepsOf(purchase: PlannedPurchase, today: string): readonly Step[] {
  const on = (day: number): string => daysBefore(today, day);
  const id = demoId(orderKey(purchase));
  const steps: Step[] = [
    {
      date: on(purchase.orderDay),
      as: "budi",
      action: "purchase.order.create",
      key: orderKey(purchase),
      input: {
        id,
        vendorPartyId: contactId(purchase.supplier),
        orderDate: on(purchase.orderDay),
        expectedDate: on(purchase.orderDay - 5),
        lines: purchase.lines.map((line) => ({ productId: productId(line.sku), quantity: line.quantity, unitPriceMinor: buyPrice(line.sku), taxRateBps: TAX_BPS })),
      },
    },
  ];
  if (purchase.confirmDay !== undefined) {
    steps.push({ date: on(purchase.confirmDay), as: "budi", action: "purchase.order.confirm", input: { orderId: id, confirmedDate: on(purchase.confirmDay) } });
  }
  for (const receipt of purchase.receipts) {
    steps.push({
      date: on(receipt.day),
      as: "agus",
      action: "purchase.order.receive_line",
      input: (_read, got) => ({ orderId: id, lineId: orderOf(got, purchase).lines[receipt.line]!.lineId, quantity: receipt.quantity, receiveDate: on(receipt.day) }),
    });
  }
  if (purchase.billDay !== undefined) {
    const billDay = purchase.billDay;
    steps.push({
      date: on(billDay),
      as: "budi",
      action: "purchase.order.bill_and_post",
      key: `bill/${purchase.key}`,
      input: (_read, got) => ({
        orderId: id,
        issueDate: on(billDay),
        dueDate: on(billDay - 30),
        lines: purchase.lines.map((line, index) => ({ lineId: orderOf(got, purchase).lines[index]!.lineId, billedQty: line.quantity, billedUnitPriceMinor: buyPrice(line.sku) })),
      }),
    });
  }
  if (purchase.payDay !== undefined) {
    const payDay = purchase.payDay;
    steps.push({
      date: on(payDay),
      as: "budi",
      action: "accounting.payment.record",
      input: async (read, got) => {
        const billId = billAnswer.parse(got(`bill/${purchase.key}`)).bill.id;
        return {
          id: demoId(`payment/purchase/${purchase.key}`),
          invoiceId: billId,
          amountMinor: invoiceRead.parse(await read("accounting.invoice.get", { invoiceId: billId })).unpaid.minor,
          paymentDate: on(payDay),
          accountId: await accountId(read, "1000"),
        };
      },
    });
  }
  if (purchase.cancelDay !== undefined) {
    steps.push({ date: on(purchase.cancelDay), as: "budi", action: "purchase.order.cancel", input: { orderId: id } });
  }
  return steps;
}

export function buyingSteps(today: string): readonly Step[] {
  return [
    // The owner lets a bill differ from its order by 2% at most, and never be billed before the goods came.
    { date: daysBefore(today, 118), as: "sari", action: "purchase.settings.save", input: { maxPriceVarianceBps: 200, allowUnreceivedBilling: false } },
    { date: daysBefore(today, 70), as: "budi", action: "purchase.contact.update", input: { contactId: contactId("ud-sumber-logam"), email: "penjualan@sumberlogam.example" } },
    ...PURCHASES.flatMap((purchase) => stepsOf(purchase, today)),
  ];
}
