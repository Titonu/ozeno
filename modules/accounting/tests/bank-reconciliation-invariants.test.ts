import {
  compileZenblockMcpTools,
  createMoney,
  CurrencyMismatchError,
} from "@ozeno/kernel";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ACCOUNTING_BANK_RECON_ZENBLOCK,
  AlreadyReconciledError,
  BankStatementError,
  computeTrialBalance,
  ingestBankStatement,
  parseBankStatementCsv,
  PeriodClosedError,
  postInvoice,
  reconcileBankLineDirect,
  reconcileBankLineToInvoices,
  ReconciliationMismatchError,
  stageBankReconciliationProposal,
  StatementBalanceError,
  suggestBankMatches,
  unreconcileBankLine,
  type BankStatementLine,
  type FiscalPeriod,
  type Invoice,
  type PostingAccounts,
} from "../src/index.js";

const usdCurrency = createMoney(0n, "USD", 2).currency;
const eurCurrency = createMoney(0n, "EUR", 2).currency;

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

function makePostedInvoice(
  id: string,
  unitPriceMinor: bigint,
  overrides: Partial<Invoice> = {},
): Invoice {
  const zero = createMoney(0n, "USD", 2);
  const draft: Invoice = {
    id,
    tenantId: "tenant-a",
    companyId: "co-1",
    direction: "customer_invoice",
    partyId: "cust-1",
    currency: usdCurrency,
    scale: 2,
    issueDate: "2026-12-05",
    lines: [
      {
        description: `Line for ${id}`,
        quantity: "1",
        unitPrice: createMoney(unitPriceMinor, "USD", 2),
        taxRateBps: 0,
        revenueOrExpenseAccountId: "acct:rev",
      },
    ],
    status: "draft",
    amountPaid: zero,
    ...overrides,
  };
  return postInvoice(draft, "2026-12-05", accounts, openPeriods, `je-${id}`).invoice;
}

function makeBankLine(
  amountMinor: bigint,
  overrides: Partial<BankStatementLine> = {},
): BankStatementLine {
  return {
    id: "bl-1",
    tenantId: "tenant-a",
    companyId: "co-1",
    bankAccountId: "acct:bank-main",
    txDate: "2026-12-15",
    amount: createMoney(amountMinor, "USD", 2),
    reference: "WIRE-001",
    counterparty: "Acme Corp",
    fingerprint: "fp-bl-1",
    status: "unmatched",
    ...overrides,
  };
}

describe("Bank Statement Reconciliation Invariants (I-REC-*)", () => {
  it("I-REC-01a: parses quoted CSV rows with signed amounts and rejects zero/malformed lines", () => {
    const csv = [
      "txDate,amount,reference,counterparty,externalTxId",
      '2026-12-10,1250.50,"INV-100, Dec","Acme, Inc.",tx-001',
      "2026-12-11,-15.00,FEE-DEC,Bank Corp,tx-002",
    ].join("\n");

    const parsed = parseBankStatementCsv(csv, {
      tenantId: "tenant-a",
      companyId: "co-1",
      bankAccountId: "acct:bank-main",
      currency: usdCurrency,
      scale: 2,
    });

    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.amount.minorUnits).toBe(125050n);
    expect(parsed[0]?.reference).toBe("INV-100, Dec");
    expect(parsed[0]?.counterparty).toBe("Acme, Inc.");
    expect(parsed[0]?.externalTxId).toBe("tx-001");
    expect(parsed[1]?.amount.minorUnits).toBe(-1500n);

    // Rejects zero-amount line
    expect(() =>
      parseBankStatementCsv("txDate,amount,reference,counterparty\n2026-12-10,0.00,ZERO,None", {
        tenantId: "tenant-a",
        companyId: "co-1",
        bankAccountId: "acct:bank-main",
        currency: usdCurrency,
        scale: 2,
      }),
    ).toThrow(BankStatementError);

    // Rejects malformed date
    expect(() =>
      parseBankStatementCsv("txDate,amount,reference,counterparty\n12/10/2026,10.00,BAD,None", {
        tenantId: "tenant-a",
        companyId: "co-1",
        bankAccountId: "acct:bank-main",
        currency: usdCurrency,
        scale: 2,
      }),
    ).toThrow(BankStatementError);

    // Rejects impossible calendar date (Feb 31)
    expect(() =>
      parseBankStatementCsv("txDate,amount,reference,counterparty\n2026-02-31,10.00,BAD,None", {
        tenantId: "tenant-a",
        companyId: "co-1",
        bankAccountId: "acct:bank-main",
        currency: usdCurrency,
        scale: 2,
      }),
    ).toThrow(BankStatementError);

    // Rejects extra unquoted comma columns
    expect(() =>
      parseBankStatementCsv("txDate,amount,reference,counterparty\n2026-12-10,10.00,REF,Acme,Inc.", {
        tenantId: "tenant-a",
        companyId: "co-1",
        bankAccountId: "acct:bank-main",
        currency: usdCurrency,
        scale: 2,
      }),
    ).toThrow(BankStatementError);
  });

  it("I-REC-01b: verifies statement balance conservation and deduplicates re-imports", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 1_000_000n }),
        fc.array(
          fc
            .bigInt({ min: -50_000n, max: 50_000n })
            .filter((value) => value !== 0n),
          { minLength: 1, maxLength: 6 },
        ),
        (openingMinor, deltas) => {
          const closingMinor = deltas.reduce((sum, delta) => sum + delta, openingMinor);
          const lines = deltas.map((delta, idx) => ({
            id: `bl-${idx}`,
            tenantId: "tenant-a",
            companyId: "co-1",
            bankAccountId: "acct:bank-main",
            txDate: "2026-12-15",
            amount: createMoney(delta, "USD", 2),
            reference: `REF-${idx}`,
            counterparty: `Party ${idx}`,
            externalTxId: `ext-${idx}`,
          }));

          const statement = {
            statementId: "stmt-1",
            tenantId: "tenant-a",
            companyId: "co-1",
            bankAccountId: "acct:bank-main",
            currency: usdCurrency,
            scale: 2,
            openingBalance: createMoney(openingMinor, "USD", 2),
            closingBalance: createMoney(closingMinor, "USD", 2),
            lines,
          };

          const first = ingestBankStatement([], statement);
          expect(first.addedCount).toBe(lines.length);
          expect(first.skippedDuplicates).toBe(0);
          expect(first.lines).toHaveLength(lines.length);

          // Re-importing the exact same statement skips every duplicate
          const second = ingestBankStatement(first.lines, statement);
          expect(second.addedCount).toBe(0);
          expect(second.skippedDuplicates).toBe(lines.length);
          expect(second.lines).toHaveLength(lines.length);
        },
      ),
      { numRuns: 1000 },
    );

    // Mismatched closing balance throws StatementBalanceError
    expect(() =>
      ingestBankStatement([], {
        statementId: "stmt-bad",
        tenantId: "tenant-a",
        companyId: "co-1",
        bankAccountId: "acct:bank-main",
        currency: usdCurrency,
        scale: 2,
        openingBalance: createMoney(10_000n, "USD", 2),
        closingBalance: createMoney(99_999n, "USD", 2),
        lines: [
          {
            id: "bl-bad",
            tenantId: "tenant-a",
            companyId: "co-1",
            bankAccountId: "acct:bank-main",
            txDate: "2026-12-15",
            amount: createMoney(5000n, "USD", 2),
            reference: "REF-BAD",
            counterparty: "Nobody",
          },
        ],
      }),
    ).toThrow(StatementBalanceError);

    // Cross-mode dedup: re-importing identical line WITHOUT externalTxId skips duplicate
    const withExt = ingestBankStatement([], {
      statementId: "stmt-ext",
      tenantId: "tenant-a",
      companyId: "co-1",
      bankAccountId: "acct:bank-main",
      currency: usdCurrency,
      scale: 2,
      openingBalance: createMoney(0n, "USD", 2),
      closingBalance: createMoney(5000n, "USD", 2),
      lines: [
        {
          id: "tx-1",
          tenantId: "tenant-a",
          companyId: "co-1",
          bankAccountId: "acct:bank-main",
          txDate: "2026-12-15",
          amount: createMoney(5000n, "USD", 2),
          reference: "REF-DUP",
          counterparty: "Acme",
          externalTxId: "ext-dup-1",
        },
      ],
    });
    const withoutExt = ingestBankStatement(withExt.lines, {
      statementId: "stmt-no-ext",
      tenantId: "tenant-a",
      companyId: "co-1",
      bankAccountId: "acct:bank-main",
      currency: usdCurrency,
      scale: 2,
      openingBalance: createMoney(0n, "USD", 2),
      closingBalance: createMoney(5000n, "USD", 2),
      lines: [
        {
          id: "csv-row-1",
          tenantId: "tenant-a",
          companyId: "co-1",
          bankAccountId: "acct:bank-main",
          txDate: "2026-12-15",
          amount: createMoney(5000n, "USD", 2),
          reference: "REF-DUP",
          counterparty: "Acme",
        },
      ],
    });
    expect(withoutExt.addedCount).toBe(0);
    expect(withoutExt.skippedDuplicates).toBe(1);
    expect(withoutExt.lines).toHaveLength(1);
  });

  it("I-REC-02a: ranks exact open invoices highest and filters wrong direction/status/tenant", () => {
    const exact = makePostedInvoice("inv-exact", 50_000n);
    const partial = makePostedInvoice("inv-partial", 80_000n);
    const bill = makePostedInvoice("bill-1", 50_000n, { direction: "vendor_bill" });
    const otherTenant = makePostedInvoice("inv-other", 50_000n, { tenantId: "tenant-b" });
    const draft: Invoice = {
      id: "inv-draft",
      tenantId: "tenant-a",
      companyId: "co-1",
      direction: "customer_invoice",
      partyId: "cust-1",
      currency: usdCurrency,
      scale: 2,
      issueDate: "2026-12-05",
      lines: exact.lines,
      status: "draft",
      amountPaid: createMoney(0n, "USD", 2),
    };

    const candidates = suggestBankMatches(makeBankLine(50_000n), [
      partial,
      bill,
      otherTenant,
      draft,
      exact,
    ]);

    expect(candidates.map((c) => c.invoiceId)).toEqual(["inv-exact", "inv-partial"]);
    expect(candidates[0]?.matchType).toBe("exact");
    expect(candidates[1]?.matchType).toBe("partial");
  });

  it("I-REC-02b: reconciles 1:many batch and bank-fee variance into balanced ledger entries", () => {
    fc.assert(
      fc.property(
        fc.array(fc.bigInt({ min: 100n, max: 100_000n }), { minLength: 1, maxLength: 3 }),
        fc.bigInt({ min: 0n, max: 500n }),
        (amounts, feeMinor) => {
          const totalAllocated = amounts.reduce((sum, amt) => sum + amt, 0n);
          const safeFee = feeMinor < totalAllocated ? feeMinor : 0n;
          const wireMinor = totalAllocated - safeFee;
          const invoices = amounts.map((amt, idx) => makePostedInvoice(`inv-b-${idx}`, amt));
          const allocations = invoices.map((invoice, idx) => ({
            invoice,
            allocatedAmount: createMoney(amounts[idx]!, "USD", 2),
          }));

          const result = reconcileBankLineToInvoices(
            makeBankLine(wireMinor),
            allocations,
            accounts,
            openPeriods,
            "je-batch",
            safeFee > 0n
              ? {
                  amount: createMoney(safeFee, "USD", 2),
                  accountId: "acct:bank-fees",
                  memo: "Wire fee",
                }
              : undefined,
          );

          expect(result.line.status).toBe("reconciled");
          expect(result.line.reconciledEntryId).toBe("je-batch");
          expect(computeTrialBalance([result.entry]).isBalanced).toBe(true);
          for (const inv of result.invoices) {
            expect(inv.status).toBe("paid");
          }
        },
      ),
      { numRuns: 1000 },
    );

    // Concrete $985 wire + $15 bank fee settling $1,000 customer invoice
    const custInv = makePostedInvoice("inv-1000", 100_000n);
    const settled = reconcileBankLineToInvoices(
      makeBankLine(98_500n, { id: "bl-985" }),
      [{ invoice: custInv, allocatedAmount: createMoney(100_000n, "USD", 2) }],
      accounts,
      openPeriods,
      "je-985",
      { amount: createMoney(1500n, "USD", 2), accountId: "acct:bank-fees" },
    );
    const debitSum = settled.entry.lines.reduce((s, l) => s + l.debit.minorUnits, 0n);
    const creditSum = settled.entry.lines.reduce((s, l) => s + l.credit.minorUnits, 0n);
    expect(debitSum).toBe(100_000n);
    expect(creditSum).toBe(100_000n);

    // Mismatched total throws ReconciliationMismatchError
    expect(() =>
      reconcileBankLineToInvoices(
        makeBankLine(98_000n, { id: "bl-980" }),
        [{ invoice: custInv, allocatedAmount: createMoney(100_000n, "USD", 2) }],
        accounts,
        openPeriods,
        "je-bad",
        { amount: createMoney(1500n, "USD", 2), accountId: "acct:bank-fees" },
      ),
    ).toThrow(ReconciliationMismatchError);

    // Vendor outflow (-$1,015) + $15 wire fee settling $1,000 vendor bill
    const vendorBill = makePostedInvoice("bill-1000", 100_000n, {
      direction: "vendor_bill",
    });
    const billSettled = reconcileBankLineToInvoices(
      makeBankLine(-101_500n, { id: "bl-bill" }),
      [{ invoice: vendorBill, allocatedAmount: createMoney(100_000n, "USD", 2) }],
      accounts,
      openPeriods,
      "je-bill-settle",
      { amount: createMoney(1500n, "USD", 2), accountId: "acct:bank-fees" },
    );
    const billDebits = billSettled.entry.lines.reduce((s, l) => s + l.debit.minorUnits, 0n);
    const billCredits = billSettled.entry.lines.reduce((s, l) => s + l.credit.minorUnits, 0n);
    expect(billDebits).toBe(101_500n);
    expect(billCredits).toBe(101_500n);
    expect(billSettled.invoices[0]?.status).toBe("paid");
  });

  it("I-REC-03: stages shadow/copilot proposals in Zenith Indigo and commits autopilot in Jade", () => {
    const line = makeBankLine(50_000n);

    for (const mode of ["shadow", "copilot"] as const) {
      const staged = stageBankReconciliationProposal(
        line,
        mode,
        "agent-recon-1",
        "Match inv-exact ($500.00)",
      );
      expect(staged.rolledBack).toBe(true);
      expect(staged.state.status).toBe("unmatched");
      expect(staged.proposal.status).toBe("pending");
      expect(staged.proposal.epistemicState).toBe("zenith_indigo");
    }

    const auto = stageBankReconciliationProposal(
      line,
      "autopilot",
      "agent-recon-1",
      "Match inv-exact ($500.00)",
    );
    expect(auto.rolledBack).toBe(false);
    expect(auto.state.status).toBe("reconciled");
    expect(auto.proposal.status).toBe("committed");
    expect(auto.proposal.epistemicState).toBe("ozeno_jade");
  });

  it("I-REC-04: books non-invoice bank lines directly to counterpart CoA account", () => {
    const feeLine = makeBankLine(-2500n, { id: "bl-fee", reference: "MONTHLY-FEE" });
    const booked = reconcileBankLineDirect(
      feeLine,
      "acct:bank-fees",
      openPeriods,
      "je-fee-1",
      "December maintenance fee",
    );

    expect(booked.line.status).toBe("reconciled");
    expect(booked.line.reconciledEntryId).toBe("je-fee-1");
    expect(booked.entry.lines[0]?.accountId).toBe("acct:bank-fees");
    expect(booked.entry.lines[0]?.debit.minorUnits).toBe(2500n);
    expect(booked.entry.lines[1]?.accountId).toBe("acct:bank-main");
    expect(booked.entry.lines[1]?.credit.minorUnits).toBe(2500n);
    expect(booked.entry.entryDate).toBe(feeLine.txDate);
    expect(computeTrialBalance([booked.entry]).isBalanced).toBe(true);
  });

  it("I-REC-05 & I-REC-06: blocks double-reconcile, supports immutable unreconcile, locks periods & currencies", () => {
    const feeLine = makeBankLine(-2500n, { id: "bl-lock" });
    const booked = reconcileBankLineDirect(
      feeLine,
      "acct:bank-fees",
      openPeriods,
      "je-lock-1",
    );

    // Double reconcile blocked
    expect(() =>
      reconcileBankLineDirect(booked.line, "acct:bank-fees", openPeriods, "je-lock-2"),
    ).toThrow(AlreadyReconciledError);

    // Immutable unreconcile reverses entry and nets trial balance to 0
    const undone = unreconcileBankLine(
      booked.line,
      booked.entry,
      "je-lock-rev",
      openPeriods,
      "2026-12-20",
      [],
    );
    expect(undone.line.status).toBe("unmatched");
    expect(undone.reversalEntry.reversalOfId).toBe("je-lock-1");
    expect(undone.reversalEntry.entryDate).toBe("2026-12-20");
    const tb = computeTrialBalance([booked.entry, undone.reversalEntry]);
    expect(tb.isBalanced).toBe(true);
    for (const acct of tb.accounts) {
      expect(acct.netDebitMinusCredit).toBe(0n);
    }

    // Closed period blocked on reconcile and unreconcile
    expect(() =>
      reconcileBankLineDirect(
        makeBankLine(-1000n, { txDate: "2026-11-15" }),
        "acct:bank-fees",
        closedPeriods,
        "je-closed",
      ),
    ).toThrow(PeriodClosedError);

    expect(() =>
      unreconcileBankLine(
        booked.line,
        booked.entry,
        "je-closed-rev",
        closedPeriods,
        "2026-11-15",
        [],
      ),
    ).toThrow(PeriodClosedError);

    // Currency mismatch rejected
    const eurInv = makePostedInvoice("inv-eur", 2500n, {
      currency: eurCurrency,
      amountPaid: createMoney(0n, "EUR", 2),
      lines: [
        {
          description: "EU Invoice",
          quantity: "1",
          unitPrice: createMoney(2500n, "EUR", 2),
          taxRateBps: 0,
          revenueOrExpenseAccountId: "acct:rev-eu",
        },
      ],
    });
    expect(() =>
      reconcileBankLineToInvoices(
        makeBankLine(2500n),
        [{ invoice: eurInv, allocatedAmount: createMoney(2500n, "EUR", 2) }],
        accounts,
        openPeriods,
        "je-ccy-bad",
      ),
    ).toThrow(CurrencyMismatchError);
  });

  it("I-REC-06: compiles scoped MCP tools via @ozeno/kernel", () => {
    const tools = compileZenblockMcpTools(ACCOUNTING_BANK_RECON_ZENBLOCK);
    expect(tools.map((t) => t.name).sort()).toEqual([
      "accounting_bank_reconciliation.audit",
      "accounting_bank_reconciliation.propose",
      "accounting_bank_reconciliation.query",
      "accounting_bank_reconciliation.simulate",
    ]);
  });

  it("I-PULSE-00: rejects impossible calendar line/reversal dates with BankStatementError", () => {
    const wideOpen: readonly FiscalPeriod[] = [
      { id: "fy26-all", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
    ];

    // Impossible txDate fails period validation before reaching the kernel
    expect(() =>
      reconcileBankLineDirect(
        makeBankLine(-2500n, { id: "bl-bad-date", txDate: "2026-02-30" }),
        "acct:bank-fees",
        wideOpen,
        "je-bad-date",
      ),
    ).toThrow(BankStatementError);

    // Impossible reversalDate on unreconcile likewise
    const booked = reconcileBankLineDirect(
      makeBankLine(-2500n, { id: "bl-ok-date" }),
      "acct:bank-fees",
      openPeriods,
      "je-ok-date",
    );
    expect(() =>
      unreconcileBankLine(booked.line, booked.entry, "je-bad-rev-date", wideOpen, "2026-02-30", []),
    ).toThrow(BankStatementError);
  });
});
