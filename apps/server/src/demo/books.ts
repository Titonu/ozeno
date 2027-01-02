import { z } from "zod";
import { accountId, contactId, OPENING_DOCUMENTS } from "./base.js";
import { daysBefore, HISTORY_DAYS, yearOf } from "./dates.js";
import { demoId } from "./ids.js";
import { TAX_BPS } from "./plan.js";
import type { Step } from "./runner.js";
import { invoiceIdOf, unpaidOf } from "./selling.js";

/**
 * The Books chapter (specs/demo-company.spec.md §4): the running costs of a workshop and a showroom,
 * the old invoices that get paid, a payment booked by mistake and taken back, and the months that are
 * closed. Budi, the accountant, does all of it.
 */

const paymentAnswer = z.object({ paymentId: z.string() });

/** The months of costs the history holds, by the day their bills arrive. */
const COST_DAYS = [112, 82, 52, 22] as const;

/** What it costs to run the place each month, in whole rupiah: [rent, electricity and water, freight, wages]. */
const MONTHLY = [
  ["9500000", "1840000", "2650000", "38000000"],
  ["9500000", "2010000", "3120000", "38000000"],
  ["9500000", "1925000", "2480000", "39500000"],
  ["9500000", "2130000", "3340000", "39500000"],
] as const;

/** Months older than this many days are closed. The rest stay open, as a bookkeeper would leave them. */
const CLOSED_BEFORE_DAYS = 50;

const DAY_MS = 86_400_000;
const dayAfter = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The first days of the months to close, oldest first, each with the day Budi closes it. */
export function closings(today: string): readonly { readonly periodId: string; readonly on: string }[] {
  const start = daysBefore(today, HISTORY_DAYS);
  const limit = daysBefore(today, CLOSED_BEFORE_DAYS);
  const months: { periodId: string; on: string }[] = [];
  for (let year = yearOf(start), month = 0; ; month++) {
    const first = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
    const last = new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
    if (last >= limit) {
      return months;
    }
    // Five days into the next month, and never before the company was set up.
    const closedOn = dayAfter(last, 5);
    months.push({ periodId: first, on: closedOn < start ? start : closedOn });
  }
}

function bill(today: string, day: number, key: string, supplier: string, description: string, amount: string, account: string, taxRateBps: number): readonly Step[] {
  const issued = daysBefore(today, day);
  const paid = daysBefore(today, day - 4);
  const id = demoId(`expense/${key}/${day}`);
  return [
    {
      date: issued,
      as: "budi",
      action: "accounting.bill.post",
      input: async (read) => ({
        id,
        partyId: contactId(supplier),
        issueDate: issued,
        dueDate: daysBefore(today, day - 14),
        lines: [{ description, quantity: "1", unitPriceMinor: amount, taxRateBps, accountId: await accountId(read, account) }],
      }),
    },
    {
      date: paid,
      as: "budi",
      action: "accounting.payment.record",
      input: async (read) => ({ id: demoId(`payment/expense/${key}/${day}`), invoiceId: id, amountMinor: (await unpaidOf(read, id)).toString(), paymentDate: paid, accountId: await accountId(read, "1000") }),
    },
  ];
}

export function booksSteps(today: string): readonly Step[] {
  const on = (day: number): string => daysBefore(today, day);
  const steps: Step[] = [];

  // Budi looks over the two accounts orders and opening balances use, and saves them as setup chose them.
  steps.push({
    date: on(117),
    as: "budi",
    action: "accounting.default_accounts.save",
    input: async (read) => ({ salesAccountId: await accountId(read, "4000"), openingBalanceAccountId: await accountId(read, "3100") }),
  });

  // The invoices and the bill from the old books are settled in the first weeks.
  OPENING_DOCUMENTS.forEach(({ id }, index) => {
    const day = 104 - index * 5;
    steps.push({
      date: on(day),
      as: "budi",
      action: "accounting.payment.record",
      input: async (read) => ({ id: demoId(`payment/opening/${index + 1}`), invoiceId: id, amountMinor: (await unpaidOf(read, id)).toString(), paymentDate: on(day), accountId: await accountId(read, "1000") }),
    });
  });

  COST_DAYS.forEach((day, month) => {
    const [rent, utilities, freight, wages] = MONTHLY[month]!;
    steps.push(
      ...bill(today, day, "rent", "griya-sewa-workshop", "Rent for the workshop and the showroom, one month", rent, "6100", 0),
      ...bill(today, day - 2, "utilities", "griya-sewa-workshop", "Electricity and water, passed on by the landlord", utilities, "6400", 0),
      ...bill(today, day - 6, "freight", "ekspedisi-lintas-jawa", "Deliveries to customers, one month", freight, "6300", TAX_BPS),
      {
        date: on(day - 8),
        as: "budi",
        action: "accounting.journal.post",
        input: async (read) => ({
          id: demoId(`journal/wages/${day}`),
          entryDate: on(day - 8),
          memo: "Wages for the workshop and the showroom, one month",
          lines: [
            { accountId: await accountId(read, "6200"), side: "debit", amountMinor: wages },
            { accountId: await accountId(read, "1000"), side: "credit", amountMinor: wages },
          ],
        }),
      },
    );
  });

  // A transfer from another customer was booked on the café's invoice, and taken back the next day.
  steps.push(
    {
      date: on(12),
      as: "budi",
      action: "accounting.payment.record",
      key: "payment/mistake",
      input: async (read, got) => ({ id: demoId("payment/mistake"), invoiceId: invoiceIdOf(got, "kafe"), amountMinor: "4000000", paymentDate: on(12), accountId: await accountId(read, "1000") }),
    },
    { date: on(11), as: "budi", action: "accounting.payment.reverse", input: (_read, got) => ({ paymentId: paymentAnswer.parse(got("payment/mistake")).paymentId, reversalDate: on(11) }) },
  );

  for (const closing of closings(today)) {
    steps.push({ date: closing.on, as: "budi", action: "accounting.period.close", input: { periodId: closing.periodId } });
  }
  return steps;
}
