import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  compileZenblockMcpTools,
  createMoney,
  CurrencyMismatchError,
  InvalidMoneyError,
  toDecimalString,
  type CurrencyCode,
  type JournalEntry,
} from "@ozeno/kernel";
import {
  ACCOUNTING_FX_ZENBLOCK,
  computeTrialBalance,
  convertMoney,
  FxRateError,
  FxSettlementError,
  InvalidInvoiceStateError,
  OverpaymentError,
  PeriodClosedError,
  postForeignInvoice,
  resolveExchangeRate,
  reverseForeignSettlement,
  settleForeignInvoiceWithFx,
  validateExchangeRate,
  type ExchangeRate,
  type FiscalPeriod,
  type FxPostingAccounts,
  type Invoice,
} from "../src/index.js";

const TENANT = "tenant-fx";
const COMPANY = "company-id";
const USD = "USD" as CurrencyCode;
const IDR = "IDR" as CurrencyCode;
const EUR = "EUR" as CurrencyCode;

const OPEN_PERIODS: readonly FiscalPeriod[] = [
  { id: "fy2026", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
];

const CLOSED_PERIODS: readonly FiscalPeriod[] = [
  { id: "fy2026-jan", startDate: "2026-01-01", endDate: "2026-01-31", status: "closed" },
  { id: "fy2026-rest", startDate: "2026-02-01", endDate: "2026-12-31", status: "open" },
];

const FX_ACCOUNTS: FxPostingAccounts = {
  arAccountId: "1100-ar",
  apAccountId: "2100-ap",
  taxPayableAccountId: "2200-tax-out",
  taxReceivableAccountId: "1200-tax-in",
  cashAccountId: "1010-bank-idr",
  fxGainAccountId: "4900-fx-gain",
  fxLossAccountId: "5900-fx-loss",
};

function makeRate(
  rate: string,
  effectiveDate = "2026-03-01",
  baseCurrency: CurrencyCode = USD,
  quoteCurrency: CurrencyCode = IDR,
  id = `rate-${effectiveDate}-${rate}`,
): ExchangeRate {
  return {
    id,
    tenantId: TENANT,
    companyId: COMPANY,
    baseCurrency,
    quoteCurrency,
    rate: toDecimalString(rate),
    effectiveDate,
    source: "bi",
  };
}

function makeForeignInvoice(
  direction: "customer_invoice" | "vendor_bill",
  unitPriceMinor: bigint,
  quantity = "1",
  taxRateBps = 0,
  issueDate = "2026-03-05",
  id = "inv-fx-1",
): Invoice {
  return {
    id,
    tenantId: TENANT,
    companyId: COMPANY,
    direction,
    partyId: direction === "customer_invoice" ? "cust-global" : "vend-cloud",
    currency: USD,
    scale: 2,
    issueDate,
    lines: [
      {
        description: "Cross-border SaaS license",
        quantity,
        unitPrice: createMoney(unitPriceMinor, USD, 2),
        taxRateBps,
        revenueOrExpenseAccountId:
          direction === "customer_invoice" ? "4000-rev" : "5000-exp",
      },
    ],
    status: "draft",
    amountPaid: createMoney(0n, USD, 2),
  };
}

function sumEntrySides(entry: JournalEntry): { debits: bigint; credits: bigint } {
  let debits = 0n;
  let credits = 0n;
  for (const line of entry.lines) {
    debits += line.debit.minorUnits;
    credits += line.credit.minorUnits;
  }
  return { debits, credits };
}

describe("I-FX-01: Exchange Rate Validation & Deterministic Resolution", () => {
  it("validates positive rates, rejects non-positive/impossible dates/same-currency != 1, and resolves latest <= asOfDate", () => {
    const r1 = makeRate("15500", "2026-03-01");
    const r2 = makeRate("15800.25", "2026-03-10");
    const r3 = makeRate("16000", "2026-03-20");

    expect(validateExchangeRate(r1).rate).toBe("15500");

    expect(() => validateExchangeRate(makeRate("0", "2026-03-01"))).toThrow(FxRateError);
    expect(() => validateExchangeRate(makeRate("-15000", "2026-03-01"))).toThrow(FxRateError);
    expect(() => validateExchangeRate(makeRate("15500", "2026-02-31"))).toThrow(FxRateError);
    expect(() =>
      validateExchangeRate(makeRate("1.05", "2026-03-01", USD, USD)),
    ).toThrow(FxRateError);

    const resolved = resolveExchangeRate(
      [r3, r1, r2],
      TENANT,
      COMPANY,
      USD,
      IDR,
      "2026-03-15",
    );
    expect(resolved.id).toBe(r2.id);

    const identity = resolveExchangeRate([], TENANT, COMPANY, IDR, IDR, "2026-03-15");
    expect(identity.rate).toBe("1");

    expect(() =>
      resolveExchangeRate([r2], TENANT, COMPANY, USD, IDR, "2026-03-05"),
    ).toThrow(FxRateError);
  });
});

describe("I-FX-02: Deterministic Currency Conversion (Zero Float Drift)", () => {
  it("preserves exact sign symmetry, zero conservation, and cross-scale accuracy across 1,000 randomized inputs", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 100_000_000n }),
        fc.integer({ min: 1, max: 2_000_000 }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 4 }),
        (minor, rateScaled, fromScale, toScale) => {
          const rateStr = `${Math.floor(rateScaled / 100)}.${String(rateScaled % 100).padStart(2, "0")}`;
          const rate = makeRate(rateStr, "2026-03-01", USD, EUR);

          const pos = createMoney(minor, USD, fromScale);
          const neg = createMoney(-minor, USD, fromScale);

          const convPos = convertMoney(pos, EUR, toScale, rate);
          const convNeg = convertMoney(neg, EUR, toScale, rate);

          expect(convPos.currency).toBe(EUR);
          expect(convPos.scale).toBe(toScale);
          expect(convNeg.minorUnits).toBe(-convPos.minorUnits);

          const zero = convertMoney(createMoney(0n, USD, fromScale), EUR, toScale, rate);
          expect(zero.minorUnits).toBe(0n);
        },
      ),
      { numRuns: 1000 },
    );

    const rateUsdIdr = makeRate("15750.5", "2026-03-01", USD, IDR);
    expect(() =>
      convertMoney(createMoney(10000n, EUR, 2), IDR, 0, rateUsdIdr),
    ).toThrow(CurrencyMismatchError);
  });
});

describe("I-FX-03: Multi-Currency Invoice & Bill Functional-Currency Posting", () => {
  it("books foreign invoices into balanced functional-currency journal entries across 1,000 randomized drafts", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"customer_invoice" | "vendor_bill">(
          "customer_invoice",
          "vendor_bill",
        ),
        fc.bigInt({ min: 100n, max: 500_000n }),
        fc.integer({ min: 0, max: 2000 }),
        fc.integer({ min: 1000, max: 20000 }),
        (direction, unitPriceMinor, taxRateBps, rateInt) => {
          const inv = makeForeignInvoice(direction, unitPriceMinor, "2", taxRateBps);
          const bookingRate = makeRate(String(rateInt), "2026-03-01", USD, IDR);

          const { position, entry } = postForeignInvoice(
            inv,
            IDR,
            0,
            bookingRate,
            FX_ACCOUNTS,
            OPEN_PERIODS,
            "je-post-1",
          );

          expect(entry.currency).toBe(IDR);
          const { debits, credits } = sumEntrySides(entry);
          expect(debits).toBe(credits);
          expect(debits).toBe(position.functionalTotal.minorUnits);
          expect(position.invoice.status).toBe("posted");
          expect(position.functionalSettled.minorUnits).toBe(0n);
          expect(position.cumulativeRealizedFx.minorUnits).toBe(0n);

          const tb = computeTrialBalance([entry]);
          expect(tb.isBalanced).toBe(true);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-FX-04: Realized FX Gain / Loss Sign & Balanced Settlement", () => {
  it("books exact realized FX gain/loss for customer invoices and vendor bills across 1,000 randomized rate pairs", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"customer_invoice" | "vendor_bill">(
          "customer_invoice",
          "vendor_bill",
        ),
        fc.bigInt({ min: 100n, max: 500_000n }),
        fc.integer({ min: 10000, max: 20000 }),
        fc.integer({ min: 10000, max: 20000 }),
        (direction, amountUsdCents, bookRateInt, settleRateInt) => {
          const inv = makeForeignInvoice(direction, amountUsdCents, "1", 0);
          const { position, entry: postEntry } = postForeignInvoice(
            inv,
            IDR,
            0,
            makeRate(String(bookRateInt), "2026-03-01", USD, IDR),
            FX_ACCOUNTS,
            OPEN_PERIODS,
            "je-post",
          );

          const settleRes = settleForeignInvoiceWithFx(
            position,
            createMoney(amountUsdCents, USD, 2),
            makeRate(String(settleRateInt), "2026-03-20", USD, IDR),
            "2026-03-20",
            FX_ACCOUNTS,
            OPEN_PERIODS,
            "je-settle",
          );

          const { debits, credits } = sumEntrySides(settleRes.entry);
          expect(debits).toBe(credits);
          expect(settleRes.position.invoice.status).toBe("paid");
          expect(settleRes.position.functionalSettled.minorUnits).toBe(
            settleRes.position.functionalTotal.minorUnits,
          );

          const expectedFx =
            direction === "customer_invoice"
              ? settleRes.settlement.cashFunctional.minorUnits -
                settleRes.settlement.carryingValueSettled.minorUnits
              : settleRes.settlement.carryingValueSettled.minorUnits -
                settleRes.settlement.cashFunctional.minorUnits;
          expect(settleRes.settlement.realizedFx.minorUnits).toBe(expectedFx);
          expect(settleRes.position.cumulativeRealizedFx.minorUnits).toBe(expectedFx);

          const tb = computeTrialBalance([postEntry, settleRes.entry]);
          expect(tb.isBalanced).toBe(true);

          // AR/AP account must net to exactly 0 once fully paid
          const controlAccountId =
            direction === "customer_invoice"
              ? FX_ACCOUNTS.arAccountId
              : FX_ACCOUNTS.apAccountId;
          const controlBal = tb.accounts.find((a) => a.accountId === controlAccountId);
          expect(controlBal?.netDebitMinusCredit).toBe(0n);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-FX-05: Partial Settlement Conservation (Zero Residual Carrying Dust)", () => {
  it("clears 100% of functional carrying value across 3 partial payments without rounding dust", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 300n, max: 300_000n }),
        fc.integer({ min: 14000, max: 17000 }),
        fc.integer({ min: 14000, max: 17000 }),
        fc.integer({ min: 14000, max: 17000 }),
        (totalCents, rBook, rPay1, rPay2) => {
          const inv = makeForeignInvoice("customer_invoice", totalCents, "1", 0);
          const { position: pos0, entry: e0 } = postForeignInvoice(
            inv,
            IDR,
            0,
            makeRate(String(rBook), "2026-03-01", USD, IDR),
            FX_ACCOUNTS,
            OPEN_PERIODS,
            "je-0",
          );

          const p1 = totalCents / 3n;
          const p2 = totalCents / 3n;
          const p3 = totalCents - p1 - p2;

          const s1 = settleForeignInvoiceWithFx(
            pos0,
            createMoney(p1, USD, 2),
            makeRate(String(rPay1), "2026-03-10", USD, IDR),
            "2026-03-10",
            FX_ACCOUNTS,
            OPEN_PERIODS,
            "je-1",
          );
          expect(s1.position.invoice.status).toBe("partially_paid");

          const s2 = settleForeignInvoiceWithFx(
            s1.position,
            createMoney(p2, USD, 2),
            makeRate(String(rPay2), "2026-03-15", USD, IDR),
            "2026-03-15",
            FX_ACCOUNTS,
            OPEN_PERIODS,
            "je-2",
          );
          expect(s2.position.invoice.status).toBe("partially_paid");

          const s3 = settleForeignInvoiceWithFx(
            s2.position,
            createMoney(p3, USD, 2),
            makeRate(String(rBook), "2026-03-20", USD, IDR),
            "2026-03-20",
            FX_ACCOUNTS,
            OPEN_PERIODS,
            "je-3",
          );
          expect(s3.position.invoice.status).toBe("paid");
          expect(s3.position.functionalSettled.minorUnits).toBe(
            pos0.functionalTotal.minorUnits,
          );

          const tb = computeTrialBalance([e0, s1.entry, s2.entry, s3.entry]);
          expect(tb.isBalanced).toBe(true);
          const arBal = tb.accounts.find((a) => a.accountId === FX_ACCOUNTS.arAccountId);
          expect(arBal?.netDebitMinusCredit).toBe(0n);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-FX-06: Immutable Settlement Reversal, Period Locks & MCP Zenblock", () => {
  it("reverses foreign settlement via kernel reversal, enforces period locks/overpayment, and compiles MCP tools", () => {
    const inv = makeForeignInvoice("customer_invoice", 10000n, "1", 0, "2026-02-05");
    const { position: posted, entry: postEntry } = postForeignInvoice(
      inv,
      IDR,
      0,
      makeRate("15000", "2026-02-01", USD, IDR),
      FX_ACCOUNTS,
      CLOSED_PERIODS,
      "je-post-fx",
    );
    expect(postEntry.entryDate).toBe("2026-02-05");

    // Closed period rejection
    expect(() =>
      settleForeignInvoiceWithFx(
        posted,
        createMoney(5000n, USD, 2),
        makeRate("15500", "2026-01-15", USD, IDR),
        "2026-01-15",
        FX_ACCOUNTS,
        CLOSED_PERIODS,
        "je-closed",
      ),
    ).toThrow(PeriodClosedError);

    // Overpayment rejection
    expect(() =>
      settleForeignInvoiceWithFx(
        posted,
        createMoney(10001n, USD, 2),
        makeRate("15500", "2026-02-15", USD, IDR),
        "2026-02-15",
        FX_ACCOUNTS,
        CLOSED_PERIODS,
        "je-over",
      ),
    ).toThrow(OverpaymentError);

    // Zero-amount rejection
    expect(() =>
      settleForeignInvoiceWithFx(
        posted,
        createMoney(0n, USD, 2),
        makeRate("15500", "2026-02-15", USD, IDR),
        "2026-02-15",
        FX_ACCOUNTS,
        CLOSED_PERIODS,
        "je-zero",
      ),
    ).toThrow(FxSettlementError);

    // Settle full amount with FX gain, then reverse
    const settled = settleForeignInvoiceWithFx(
      posted,
      createMoney(10000n, USD, 2),
      makeRate("15500", "2026-02-15", USD, IDR),
      "2026-02-15",
      FX_ACCOUNTS,
      CLOSED_PERIODS,
      "je-settle-fx",
    );
    expect(settled.position.invoice.status).toBe("paid");
    expect(settled.settlement.realizedFx.minorUnits).toBe(50000n);
    expect(settled.entry.entryDate).toBe("2026-02-15");

    // Settling an already-paid invoice must fail
    expect(() =>
      settleForeignInvoiceWithFx(
        settled.position,
        createMoney(100n, USD, 2),
        makeRate("15500", "2026-02-16", USD, IDR),
        "2026-02-16",
        FX_ACCOUNTS,
        CLOSED_PERIODS,
        "je-again",
      ),
    ).toThrow(InvalidInvoiceStateError);

    // Reverse in closed period fails
    expect(() =>
      reverseForeignSettlement(
        settled.position,
        settled.settlement,
        settled.entry,
        "je-rev-closed",
        CLOSED_PERIODS,
        "2026-01-20",
      ),
    ).toThrow(PeriodClosedError);

    // Reverse in open period restores exact pre-settlement state
    const reversed = reverseForeignSettlement(
      settled.position,
      settled.settlement,
      settled.entry,
      "je-rev-ok",
      CLOSED_PERIODS,
      "2026-02-20",
    );
    expect(reversed.position.invoice.status).toBe("posted");
    expect(reversed.position.invoice.amountPaid.minorUnits).toBe(0n);
    expect(reversed.position.functionalSettled.minorUnits).toBe(0n);
    expect(reversed.position.cumulativeRealizedFx.minorUnits).toBe(0n);
    expect(reversed.reversalEntry.entryDate).toBe("2026-02-20");

    const tb = computeTrialBalance([postEntry, settled.entry, reversed.reversalEntry]);
    expect(tb.isBalanced).toBe(true);
    const fxGainBal = tb.accounts.find((a) => a.accountId === FX_ACCOUNTS.fxGainAccountId);
    expect(fxGainBal?.netDebitMinusCredit).toBe(0n);

    // MCP Zenblock compilation
    const tools = compileZenblockMcpTools(ACCOUNTING_FX_ZENBLOCK);
    expect(tools.map((t) => t.name)).toEqual([
      "accounting_fx.query",
      "accounting_fx.simulate",
      "accounting_fx.propose",
      "accounting_fx.audit",
    ]);
  });
});

describe("Adversarial Hardening Regressions", () => {
  it("caps non-final partial carrying value so small remaining balances never brick the invoice", () => {
    const inv = makeForeignInvoice("customer_invoice", 10n, "1", 0, "2026-03-05", "inv-tiny");
    // 0.10 USD at 20 IDR/USD => 2 IDR functional carrying value
    const { position: pos0, entry: e0 } = postForeignInvoice(
      inv,
      IDR,
      0,
      makeRate("20", "2026-03-01", USD, IDR),
      FX_ACCOUNTS,
      OPEN_PERIODS,
      "je-tiny-post",
    );
    expect(pos0.functionalTotal.minorUnits).toBe(2n);

    // 90% partial settlement: 0.09 USD => proportional 1.8 rounds up to 2, MUST cap at 1
    const s1 = settleForeignInvoiceWithFx(
      pos0,
      createMoney(9n, USD, 2),
      makeRate("20", "2026-03-10", USD, IDR),
      "2026-03-10",
      FX_ACCOUNTS,
      OPEN_PERIODS,
      "je-tiny-s1",
    );
    expect(s1.settlement.carryingValueSettled.minorUnits).toBe(1n);
    expect(s1.position.invoice.status).toBe("partially_paid");

    // Final 10% settlement succeeds and clears AR to 0
    const s2 = settleForeignInvoiceWithFx(
      s1.position,
      createMoney(1n, USD, 2),
      makeRate("100", "2026-03-15", USD, IDR),
      "2026-03-15",
      FX_ACCOUNTS,
      OPEN_PERIODS,
      "je-tiny-s2",
    );
    expect(s2.position.invoice.status).toBe("paid");
    expect(s2.position.functionalSettled.minorUnits).toBe(2n);
    expect(s2.settlement.carryingValueSettled.minorUnits).toBe(1n);

    const tb = computeTrialBalance([e0, s1.entry, s2.entry]);
    expect(tb.isBalanced).toBe(true);
    expect(
      tb.accounts.find((a) => a.accountId === FX_ACCOUNTS.arAccountId)?.netDebitMinusCredit,
    ).toBe(0n);
  });

  it("blocks reversing a reversal entry, zero settlement records, and incoherent post-reversal balances", () => {
    const inv = makeForeignInvoice("customer_invoice", 10000n, "1", 0, "2026-03-05", "inv-rev-guard");
    const { position: posted } = postForeignInvoice(
      inv,
      IDR,
      0,
      makeRate("15000", "2026-03-01", USD, IDR),
      FX_ACCOUNTS,
      OPEN_PERIODS,
      "je-rg-post",
    );
    const settled = settleForeignInvoiceWithFx(
      posted,
      createMoney(10000n, USD, 2),
      makeRate("15500", "2026-03-10", USD, IDR),
      "2026-03-10",
      FX_ACCOUNTS,
      OPEN_PERIODS,
      "je-rg-settle",
    );
    const reversed = reverseForeignSettlement(
      settled.position,
      settled.settlement,
      settled.entry,
      "je-rg-rev1",
      OPEN_PERIODS,
      "2026-03-12",
    );

    // Reject reversing an entry that is itself a reversal
    expect(() =>
      reverseForeignSettlement(
        settled.position,
        { ...settled.settlement, entryId: reversed.reversalEntry.id },
        reversed.reversalEntry,
        "je-rg-rev2",
        OPEN_PERIODS,
        "2026-03-13",
      ),
    ).toThrow(FxSettlementError);

    // Reject zero settlement record amounts
    expect(() =>
      reverseForeignSettlement(
        settled.position,
        { ...settled.settlement, carryingValueSettled: createMoney(0n, IDR, 0) },
        settled.entry,
        "je-rg-zero",
        OPEN_PERIODS,
        "2026-03-13",
      ),
    ).toThrow(FxSettlementError);

    // Reject incoherent state: amountPaid becomes 0 while cumulativeRealizedFx remains non-zero
    expect(() =>
      reverseForeignSettlement(
        settled.position,
        { ...settled.settlement, realizedFx: createMoney(0n, IDR, 0) },
        settled.entry,
        "je-rg-incoh",
        OPEN_PERIODS,
        "2026-03-13",
      ),
    ).toThrow(FxSettlementError);
  });

  it("converts per-line taxes individually to match the frozen spec on multi-line invoices", () => {
    const inv: Invoice = {
      id: "inv-multiline-tax",
      tenantId: TENANT,
      companyId: COMPANY,
      direction: "customer_invoice",
      partyId: "cust-multi",
      currency: USD,
      scale: 2,
      issueDate: "2026-03-05",
      lines: [
        {
          description: "Line A",
          quantity: "1",
          unitPrice: createMoney(100n, USD, 2),
          taxRateBps: 100, // tax = 1 cent
          revenueOrExpenseAccountId: "4000-rev",
        },
        {
          description: "Line B",
          quantity: "1",
          unitPrice: createMoney(100n, USD, 2),
          taxRateBps: 100, // tax = 1 cent
          revenueOrExpenseAccountId: "4000-rev",
        },
      ],
      status: "draft",
      amountPaid: createMoney(0n, USD, 2),
    };
    // Rate 25 IDR/USD: each 0.01 USD tax converts to 0.25 -> 0 IDR (sum = 0)
    // Aggregated 0.02 USD tax would convert to 0.50 -> 1 IDR!
    const rate = makeRate("25", "2026-03-01", USD, IDR);
    const { position, entry } = postForeignInvoice(
      inv,
      IDR,
      0,
      rate,
      FX_ACCOUNTS,
      OPEN_PERIODS,
      "je-ml-tax",
    );

    // Line subtotals: 25 + 25 = 50; per-line taxes: 0 + 0 = 0 => functionalTotal = 50
    expect(position.functionalTotal.minorUnits).toBe(50n);
    const tb = computeTrialBalance([entry]);
    expect(tb.isBalanced).toBe(true);
    expect(tb.totalDebits).toBe(50n);
  });

  it("rejects forged out-of-range scales, negative position totals, and whitespace-spoofed tenantIds", () => {
    const rate = makeRate("15000", "2026-03-01", USD, IDR);
    const forgedMoney = { minorUnits: 100n, currency: USD, scale: 99 };
    expect(() => convertMoney(forgedMoney, IDR, 0, rate)).toThrow(InvalidMoneyError);

    const inv = makeForeignInvoice("customer_invoice", 10000n, "1", 0, "2026-03-05", "inv-forged");
    const { position: posted } = postForeignInvoice(
      inv,
      IDR,
      0,
      rate,
      FX_ACCOUNTS,
      OPEN_PERIODS,
      "je-forged-post",
    );
    expect(() =>
      settleForeignInvoiceWithFx(
        { ...posted, functionalSettled: createMoney(-1n, IDR, 0) },
        createMoney(100n, USD, 2),
        rate,
        "2026-03-10",
        FX_ACCOUNTS,
        OPEN_PERIODS,
        "je-forged-settle",
      ),
    ).toThrow(FxSettlementError);

    expect(() =>
      resolveExchangeRate([rate], ` ${TENANT} `, COMPANY, USD, IDR, "2026-03-10"),
    ).toThrow(FxRateError);
  });

  it("tightens ACCOUNTING_FX_ZENBLOCK MCP schema to reject zero and >18 integer digit or >12 decimal rates", () => {
    const basePayload = {
      invoiceId: "inv-1",
      baseCurrency: "USD",
      quoteCurrency: "IDR",
      settlementDate: "2026-03-10",
    };

    expect(ACCOUNTING_FX_ZENBLOCK.schema.safeParse({ ...basePayload, rate: "0" }).success).toBe(
      false,
    );
    expect(
      ACCOUNTING_FX_ZENBLOCK.schema.safeParse({ ...basePayload, rate: "0.000000" }).success,
    ).toBe(false);
    expect(
      ACCOUNTING_FX_ZENBLOCK.schema.safeParse({ ...basePayload, rate: "1234567890123456789" })
        .success,
    ).toBe(false);
    expect(
      ACCOUNTING_FX_ZENBLOCK.schema.safeParse({ ...basePayload, rate: "123456789012345678.123456789012" })
        .success,
    ).toBe(true);
    expect(
      ACCOUNTING_FX_ZENBLOCK.schema.safeParse({ ...basePayload, rate: "1.0000000000001" }).success,
    ).toBe(false);
    expect(
      ACCOUNTING_FX_ZENBLOCK.schema.safeParse({ ...basePayload, rate: "15800.250000" }).success,
    ).toBe(true);
    expect(
      ACCOUNTING_FX_ZENBLOCK.schema.safeParse({ ...basePayload, rate: "12345678901234.123456" })
        .success,
    ).toBe(true);
  });

  it("I-PULSE-00: rejects impossible calendar settlement/reversal dates with FxSettlementError", () => {
    const inv = makeForeignInvoice(
      "customer_invoice",
      10000n,
      "1",
      0,
      "2026-03-05",
      "inv-bad-date",
    );
    const { position: posted } = postForeignInvoice(
      inv,
      IDR,
      0,
      makeRate("15000", "2026-03-01", USD, IDR),
      FX_ACCOUNTS,
      OPEN_PERIODS,
      "je-bad-date-post",
    );

    // Impossible settlementDate fails assertOpenFxPeriod before reaching the kernel
    expect(() =>
      settleForeignInvoiceWithFx(
        posted,
        createMoney(5000n, USD, 2),
        makeRate("15500", "2026-03-10", USD, IDR),
        "2026-02-30",
        FX_ACCOUNTS,
        OPEN_PERIODS,
        "je-bad-date-settle",
      ),
    ).toThrow(FxSettlementError);

    // Impossible reversalDate on reverseForeignSettlement likewise
    const settled = settleForeignInvoiceWithFx(
      posted,
      createMoney(10000n, USD, 2),
      makeRate("15500", "2026-03-10", USD, IDR),
      "2026-03-10",
      FX_ACCOUNTS,
      OPEN_PERIODS,
      "je-bad-date-settle-ok",
    );
    expect(() =>
      reverseForeignSettlement(
        settled.position,
        settled.settlement,
        settled.entry,
        "je-bad-date-rev",
        OPEN_PERIODS,
        "2026-02-30",
      ),
    ).toThrow(FxSettlementError);
  });
});
