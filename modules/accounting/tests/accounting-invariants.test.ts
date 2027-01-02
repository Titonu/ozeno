import {
  createMoney,
  CurrencyMismatchError,
  isValidIsoCalendarDate,
} from "@ozeno/kernel";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AccountError,
  applyPayment,
  computeInvoiceTotals,
  computeTrialBalance,
  InvalidInvoiceError,
  InvalidInvoiceStateError,
  OverpaymentError,
  PeriodClosedError,
  postInvoice,
  registerAccount,
  voidInvoice,
  type Account,
  type FiscalPeriod,
  type Invoice,
  type PostingAccounts,
} from "../src/index.js";

const accounts: PostingAccounts = {
  arAccountId: "acct:ar",
  apAccountId: "acct:ap",
  taxPayableAccountId: "acct:tax-payable",
  taxReceivableAccountId: "acct:tax-receivable",
};

const openPeriods: readonly FiscalPeriod[] = [
  { id: "fy26-12", startDate: "2026-12-01", endDate: "2026-12-31", status: "open" },
];

const closedPeriods: readonly FiscalPeriod[] = [
  { id: "fy26-11", startDate: "2026-11-01", endDate: "2026-11-30", status: "closed" },
];

function makeDraftInvoice(
  overrides: Partial<Invoice> = {},
): Invoice {
  const zero = createMoney(0n, "USD", 2);
  return {
    id: "inv-1",
    tenantId: "tenant-a",
    companyId: "co-1",
    direction: "customer_invoice",
    partyId: "cust-1",
    currency: zero.currency,
    scale: 2,
    issueDate: "2026-12-15",
    lines: [
      {
        description: "SaaS Subscription",
        quantity: "2",
        unitPrice: createMoney(5000n, "USD", 2),
        taxRateBps: 1100, // 11.00%
        revenueOrExpenseAccountId: "acct:rev-saas",
      },
    ],
    status: "draft",
    amountPaid: zero,
    ...overrides,
  };
}

describe("Ozeno Accounting Invariants (I-ACC-*)", () => {
  it("I-ACC-01: enforces unique CoA account codes per tenant/company and non-blank fields", () => {
    const base: Account = {
      id: "a-1",
      tenantId: "tenant-a",
      companyId: "co-1",
      code: "1000",
      name: "Cash",
      type: "asset",
      isActive: true,
    };

    const list = registerAccount([], base);
    expect(list).toHaveLength(1);

    // Duplicate code in same tenant/company fails
    expect(() =>
      registerAccount(list, { ...base, id: "a-2", name: "Petty Cash" }),
    ).toThrow(AccountError);

    // Same code in another company is allowed
    const otherCo = registerAccount(list, {
      ...base,
      id: "a-3",
      companyId: "co-2",
    });
    expect(otherCo).toHaveLength(2);

    // Blank code/name rejected
    expect(() => registerAccount(list, { ...base, id: "a-4", code: "   " })).toThrow(
      AccountError,
    );
  });

  it("I-ACC-02: computes exact minor-unit invoice totals with zero float tax math", () => {
    const usd = createMoney(0n, "USD", 2).currency;

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            qty: fc.integer({ min: 1, max: 100 }),
            priceMinor: fc.bigInt({ min: 1n, max: 10_000_000n }),
            taxRateBps: fc.integer({ min: 0, max: 10_000 }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        (items) => {
          const lines = items.map((item, idx) => ({
            description: `Item ${idx}`,
            quantity: String(item.qty),
            unitPrice: createMoney(item.priceMinor, "USD", 2),
            taxRateBps: item.taxRateBps,
            revenueOrExpenseAccountId: `acct:rev-${idx}`,
          }));

          const totals = computeInvoiceTotals(lines, usd, 2);
          expect(totals.grandTotal.minorUnits).toBe(
            totals.subtotal.minorUnits + totals.taxTotal.minorUnits,
          );
          expect(totals.lineSubtotals).toHaveLength(lines.length);
          expect(totals.lineTaxes).toHaveLength(lines.length);
        },
      ),
      { numRuns: 1000 },
    );

    // Rejects invalid taxRateBps / non-positive quantity
    expect(() =>
      computeInvoiceTotals(
        [
          {
            description: "Bad tax",
            quantity: "1",
            unitPrice: createMoney(1000n, "USD", 2),
            taxRateBps: 10_001,
            revenueOrExpenseAccountId: "acct:rev",
          },
        ],
        usd,
        2,
      ),
    ).toThrow(InvalidInvoiceError);

    expect(() =>
      computeInvoiceTotals(
        [
          {
            description: "Bad qty",
            quantity: "0",
            unitPrice: createMoney(1000n, "USD", 2),
            taxRateBps: 0,
            revenueOrExpenseAccountId: "acct:rev",
          },
        ],
        usd,
        2,
      ),
    ).toThrow(InvalidInvoiceError);
  });

  it("I-ACC-03: posts balanced journal entries for both customer invoices and vendor bills", () => {
    const cust = makeDraftInvoice();
    const postedCust = postInvoice(cust, "2026-12-15", accounts, openPeriods, "je-1");
    expect(postedCust.invoice.status).toBe("posted");
    expect(postedCust.invoice.postedEntryId).toBe("je-1");

    const custDebits = postedCust.entry.lines.reduce((s, l) => s + l.debit.minorUnits, 0n);
    const custCredits = postedCust.entry.lines.reduce((s, l) => s + l.credit.minorUnits, 0n);
    expect(custDebits).toBe(11100n); // 100.00 + 11.00 tax
    expect(custCredits).toBe(11100n);

    // Vendor bill posts balanced AP/Expense/Tax Receivable
    const bill = makeDraftInvoice({ id: "bill-1", direction: "vendor_bill" });
    const postedBill = postInvoice(bill, "2026-12-15", accounts, openPeriods, "je-2");
    expect(postedBill.invoice.status).toBe("posted");
    const billDebits = postedBill.entry.lines.reduce((s, l) => s + l.debit.minorUnits, 0n);
    const billCredits = postedBill.entry.lines.reduce((s, l) => s + l.credit.minorUnits, 0n);
    expect(billDebits).toBe(11100n);
    expect(billCredits).toBe(11100n);

    // Double posting rejected
    expect(() =>
      postInvoice(postedCust.invoice, "2026-12-15", accounts, openPeriods, "je-3"),
    ).toThrow(InvalidInvoiceStateError);

    // Zero-total draft invoice rejected cleanly with InvalidInvoiceError
    const zeroDraft = makeDraftInvoice({
      id: "inv-zero",
      lines: [
        {
          description: "Free sample",
          quantity: "1",
          unitPrice: createMoney(0n, "USD", 2),
          taxRateBps: 0,
          revenueOrExpenseAccountId: "acct:rev-saas",
        },
      ],
    });
    expect(() =>
      postInvoice(zeroDraft, "2026-12-15", accounts, openPeriods, "je-zero"),
    ).toThrow(InvalidInvoiceError);
  });

  it("I-ACC-04: voids a posted invoice via immutable reversal journal entry", () => {
    const { invoice: posted, entry } = postInvoice(
      makeDraftInvoice(),
      "2026-12-15",
      accounts,
      openPeriods,
      "je-orig",
    );

    // Rejects cross-tenant originalEntry spoof
    expect(() =>
      voidInvoice(posted, { ...entry, tenantId: "tenant-other" }, "je-rev-spoof", "2026-12-16", openPeriods),
    ).toThrow(InvalidInvoiceStateError);

    // Rejects voiding an invoice that already has payments
    const partial = applyPayment(
      posted,
      {
        id: "pay-partial-void",
        invoiceId: posted.id,
        amount: createMoney(1000n, "USD", 2),
        paymentDate: "2026-12-16",
        cashAccountId: "acct:cash",
      },
      accounts,
      openPeriods,
      "je-pay-partial-void",
    );
    expect(() => voidInvoice(partial.invoice, entry, "je-rev-paid", "2026-12-16", openPeriods)).toThrow(
      InvalidInvoiceStateError,
    );

    const voided = voidInvoice(posted, entry, "je-rev", "2026-12-16", openPeriods);
    expect(voided.invoice.status).toBe("voided");
    expect(voided.invoice.reversalEntryId).toBe("je-rev");
    expect(voided.reversalEntry.reversalOfId).toBe("je-orig");
    expect(voided.reversalEntry.entryDate).toBe("2026-12-16");

    const tb = computeTrialBalance([entry, voided.reversalEntry]);
    expect(tb.isBalanced).toBe(true);
    for (const acct of tb.accounts) {
      expect(acct.netDebitMinusCredit).toBe(0n);
    }
  });

  it("I-ACC-05: blocks posting invoices or payments into closed fiscal periods", () => {
    const inv = makeDraftInvoice({ issueDate: "2026-11-15" });
    expect(() =>
      postInvoice(inv, "2026-11-15", accounts, closedPeriods, "je-closed"),
    ).toThrow(PeriodClosedError);

    // Overlapping open annual period listed BEFORE closed month must still fail closed
    const overlappingPeriods: readonly FiscalPeriod[] = [
      { id: "fy26-all", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
      { id: "fy26-11", startDate: "2026-11-01", endDate: "2026-11-30", status: "closed" },
    ];
    expect(() =>
      postInvoice(inv, "2026-11-15", accounts, overlappingPeriods, "je-overlap-closed"),
    ).toThrow(PeriodClosedError);

    const { invoice: posted } = postInvoice(
      makeDraftInvoice(),
      "2026-12-15",
      accounts,
      openPeriods,
      "je-open",
    );
    expect(() =>
      applyPayment(
        posted,
        {
          id: "pay-closed",
          invoiceId: posted.id,
          amount: createMoney(1000n, "USD", 2),
          paymentDate: "2026-11-20",
          cashAccountId: "acct:cash",
        },
        accounts,
        closedPeriods,
        "je-pay-closed",
      ),
    ).toThrow(PeriodClosedError);
  });

  it("I-ACC-06: handles partial/full payments and blocks overpayment or currency mismatch", () => {
    const { invoice: posted, entry: invEntry } = postInvoice(
      makeDraftInvoice(),
      "2026-12-15",
      accounts,
      openPeriods,
      "je-inv",
    );

    // Currency mismatch rejected
    expect(() =>
      applyPayment(
        posted,
        {
          id: "pay-eur",
          invoiceId: posted.id,
          amount: createMoney(1000n, "EUR", 2),
          paymentDate: "2026-12-16",
          cashAccountId: "acct:cash",
        },
        accounts,
        openPeriods,
        "je-pay-eur",
      ),
    ).toThrow(CurrencyMismatchError);

    // Partial payment (50.00 of 111.00)
    const p1 = applyPayment(
      posted,
      {
        id: "pay-1",
        invoiceId: posted.id,
        amount: createMoney(5000n, "USD", 2),
        paymentDate: "2026-12-16",
        cashAccountId: "acct:cash",
      },
      accounts,
      openPeriods,
      "je-pay-1",
    );
    expect(p1.invoice.status).toBe("partially_paid");
    expect(p1.invoice.amountPaid.minorUnits).toBe(5000n);

    // Overpayment (61.01 > 61.00 remaining)
    expect(() =>
      applyPayment(
        p1.invoice,
        {
          id: "pay-over",
          invoiceId: posted.id,
          amount: createMoney(6101n, "USD", 2),
          paymentDate: "2026-12-17",
          cashAccountId: "acct:cash",
        },
        accounts,
        openPeriods,
        "je-pay-over",
      ),
    ).toThrow(OverpaymentError);

    // Exact remaining payment (61.00) -> paid
    const p2 = applyPayment(
      p1.invoice,
      {
        id: "pay-2",
        invoiceId: posted.id,
        amount: createMoney(6100n, "USD", 2),
        paymentDate: "2026-12-18",
        cashAccountId: "acct:cash",
      },
      accounts,
      openPeriods,
      "je-pay-2",
    );
    expect(p2.invoice.status).toBe("paid");
    expect(p2.invoice.amountPaid.minorUnits).toBe(11100n);

    // I-ACC-07: trial balance remains strictly balanced across invoice + payments
    const tb = computeTrialBalance([invEntry, p1.entry, p2.entry]);
    expect(tb.isBalanced).toBe(true);
    expect(tb.totalDebits).toBe(tb.totalCredits);

    // Vendor bill settlement (Debit AP / Credit Cash)
    const { invoice: postedBill, entry: billEntry } = postInvoice(
      makeDraftInvoice({ id: "bill-pay-1", direction: "vendor_bill" }),
      "2026-12-15",
      accounts,
      openPeriods,
      "je-bill-1",
    );
    const paidBill = applyPayment(
      postedBill,
      {
        id: "pay-bill-1",
        invoiceId: postedBill.id,
        amount: createMoney(11100n, "USD", 2),
        paymentDate: "2026-12-19",
        cashAccountId: "acct:cash",
      },
      accounts,
      openPeriods,
      "je-pay-bill-1",
    );
    expect(paidBill.invoice.status).toBe("paid");
    expect(paidBill.entry.lines[0]?.accountId).toBe(accounts.apAccountId);
    expect(paidBill.entry.lines[0]?.debit.minorUnits).toBe(11100n);
    expect(paidBill.entry.lines[1]?.accountId).toBe("acct:cash");
    expect(paidBill.entry.lines[1]?.credit.minorUnits).toBe(11100n);
    expect(computeTrialBalance([billEntry, paidBill.entry]).isBalanced).toBe(true);

    // I-ACC-07: rejects mixing currencies in a single Trial Balance
    const eurZero = createMoney(0n, "EUR", 2);
    const { entry: eurEntry } = postInvoice(
      makeDraftInvoice({
        id: "inv-eur",
        currency: eurZero.currency,
        amountPaid: eurZero,
        lines: [
          {
            description: "EU SaaS",
            quantity: "1",
            unitPrice: createMoney(1000n, "EUR", 2),
            taxRateBps: 0,
            revenueOrExpenseAccountId: "acct:rev-eu",
          },
        ],
      }),
      "2026-12-15",
      accounts,
      openPeriods,
      "je-eur",
    );
    expect(() => computeTrialBalance([invEntry, eurEntry])).toThrow(
      CurrencyMismatchError,
    );
  });
});

describe("I-PULSE-00: Ledger entryDate & Invoice.dueDate", () => {
  const isoDateArb = fc
    .date({
      min: new Date("2000-01-01T00:00:00.000Z"),
      max: new Date("2099-12-31T00:00:00.000Z"),
    })
    .map((d) => d.toISOString().slice(0, 10));

  it("stamps entryDate from posting/payment business dates", () => {
    const { invoice: posted, entry } = postInvoice(
      makeDraftInvoice(),
      "2026-12-15",
      accounts,
      openPeriods,
      "je-pulse-post",
    );
    expect(entry.entryDate).toBe("2026-12-15");

    const paid = applyPayment(
      posted,
      {
        id: "pay-pulse",
        invoiceId: posted.id,
        amount: createMoney(5000n, "USD", 2),
        paymentDate: "2026-12-16",
        cashAccountId: "acct:cash",
      },
      accounts,
      openPeriods,
      "je-pulse-pay",
    );
    expect(paid.entry.entryDate).toBe("2026-12-16");
  });

  it("validates Invoice.dueDate >= issueDate across 1,000 randomized pairs", () => {
    fc.assert(
      fc.property(
        isoDateArb,
        fc.option(isoDateArb, { nil: undefined }),
        (issueDate, dueDate) => {
          const draft = makeDraftInvoice({
            issueDate,
            ...(dueDate !== undefined ? { dueDate } : {}),
          });
          if (dueDate !== undefined && dueDate < issueDate) {
            expect(() =>
              postInvoice(draft, "2026-12-15", accounts, openPeriods, "je-dd"),
            ).toThrow(InvalidInvoiceError);
          } else {
            const posted = postInvoice(
              draft,
              "2026-12-15",
              accounts,
              openPeriods,
              "je-dd",
            );
            expect(posted.invoice.dueDate).toBe(dueDate);
          }
        },
      ),
      { numRuns: 1000 },
    );

    // Malformed / impossible calendar dueDates are rejected even when >= issueDate lexically fails
    expect(() =>
      postInvoice(
        makeDraftInvoice({ issueDate: "2026-12-15", dueDate: "2026-13-40" }),
        "2026-12-15",
        accounts,
        openPeriods,
        "je-dd-bad",
      ),
    ).toThrow(InvalidInvoiceError);
    expect(() =>
      postInvoice(
        makeDraftInvoice({ issueDate: "2026-12-15", dueDate: "2026-02-30" }),
        "2026-12-15",
        accounts,
        openPeriods,
        "je-dd-bad2",
      ),
    ).toThrow(InvalidInvoiceError);
    // dueDate === issueDate is allowed (due on issue date)
    const sameDay = postInvoice(
      makeDraftInvoice({ issueDate: "2026-12-15", dueDate: "2026-12-15" }),
      "2026-12-15",
      accounts,
      openPeriods,
      "je-dd-same",
    );
    expect(sameDay.invoice.dueDate).toBe("2026-12-15");
  });

  it("voidInvoice rejects closed/uncovered/invalid reversal dates and stamps entryDate", () => {
    const { invoice: posted, entry } = postInvoice(
      makeDraftInvoice(),
      "2026-12-15",
      accounts,
      openPeriods,
      "je-void-orig",
    );

    // Closed fiscal period covering the reversal date
    expect(() =>
      voidInvoice(posted, entry, "je-rev-closed", "2026-11-15", closedPeriods),
    ).toThrow(PeriodClosedError);
    // No period covers the reversal date at all
    expect(() =>
      voidInvoice(posted, entry, "je-rev-uncovered", "2027-01-15", openPeriods),
    ).toThrow(PeriodClosedError);
    // Malformed date fails format validation
    expect(() =>
      voidInvoice(posted, entry, "je-rev-bad", "not-a-date", openPeriods),
    ).toThrow(InvalidInvoiceError);
    // Impossible calendar date inside an open period is rejected by period validation
    const wideOpenPeriods: readonly FiscalPeriod[] = [
      { id: "fy26-all", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
    ];
    expect(() =>
      voidInvoice(posted, entry, "je-rev-impossible", "2026-02-30", wideOpenPeriods),
    ).toThrow(InvalidInvoiceError);

    const voided = voidInvoice(posted, entry, "je-rev", "2026-12-20", openPeriods);
    expect(voided.invoice.status).toBe("voided");
    expect(voided.reversalEntry.entryDate).toBe("2026-12-20");
    expect(voided.reversalEntry.reversalOfId).toBe("je-void-orig");
  });

  it("voidInvoice reversalDate round-trips a valid entryDate across 1,000 randomized dates", () => {
    const dec2026Arb = fc
      .date({
        min: new Date("2026-12-15T00:00:00.000Z"),
        max: new Date("2026-12-31T00:00:00.000Z"),
      })
      .map((d) => d.toISOString().slice(0, 10));

    fc.assert(
      fc.property(dec2026Arb, (reversalDate) => {
        const { invoice: posted, entry } = postInvoice(
          makeDraftInvoice({ id: `inv-${reversalDate}` }),
          "2026-12-15",
          accounts,
          openPeriods,
          `je-orig-${reversalDate}`,
        );
        const voided = voidInvoice(
          posted,
          entry,
          `je-rev-${reversalDate}`,
          reversalDate,
          openPeriods,
        );
        expect(voided.reversalEntry.entryDate).toBe(reversalDate);
        expect(isValidIsoCalendarDate(voided.reversalEntry.entryDate)).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });

  it("rejects impossible calendar business dates with module errors before the kernel", () => {
    const wideOpenPeriods: readonly FiscalPeriod[] = [
      { id: "fy26-all", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
    ];

    // Impossible posting date fails assertOpenPeriod, not validateAndPostEntry
    expect(() =>
      postInvoice(makeDraftInvoice(), "2026-02-30", accounts, wideOpenPeriods, "je-bad-post"),
    ).toThrow(InvalidInvoiceError);

    // Impossible payment date fails assertOpenPeriod as well
    const { invoice: posted } = postInvoice(
      makeDraftInvoice(),
      "2026-12-15",
      accounts,
      openPeriods,
      "je-ok-post",
    );
    expect(() =>
      applyPayment(
        posted,
        {
          id: "pay-bad",
          invoiceId: posted.id,
          amount: createMoney(5000n, "USD", 2),
          paymentDate: "2026-02-30",
          cashAccountId: "acct:cash",
        },
        accounts,
        wideOpenPeriods,
        "je-bad-pay",
      ),
    ).toThrow(InvalidInvoiceError);

    // dueDate present forces issueDate itself to be a valid calendar date
    expect(() =>
      postInvoice(
        makeDraftInvoice({ issueDate: "2026-02-30", dueDate: "2026-12-20" }),
        "2026-12-15",
        accounts,
        openPeriods,
        "je-bad-issue",
      ),
    ).toThrow(InvalidInvoiceError);
    expect(() =>
      postInvoice(
        makeDraftInvoice({ issueDate: "not-a-date", dueDate: "2026-12-20" }),
        "2026-12-15",
        accounts,
        openPeriods,
        "je-bad-issue2",
      ),
    ).toThrow(InvalidInvoiceError);
  });
});

it("I-DISC-03: refuses a discount that is not a whole number of basis points from 0 to 10,000", () => {
  const usd = createMoney(0n, "USD", 2).currency;
  const priced = (discountBps: number) =>
    computeInvoiceTotals([{ description: "Work", quantity: "1", unitPrice: createMoney(5n, usd, 2), discountBps, taxRateBps: 0, revenueOrExpenseAccountId: "rev" }], usd, 2);
  for (const bad of [-1, 10_001, 0.5, Number.NaN]) {
    expect(() => priced(bad)).toThrow(InvalidInvoiceError);
  }
  // The discount is rounded first: 0.05 less 0.01, not 0.045 rounded up.
  expect(priced(1_000).subtotal.minorUnits).toBe(4n);
});
