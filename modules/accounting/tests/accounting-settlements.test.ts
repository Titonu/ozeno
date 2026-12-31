import {
  createMoney,
  toDecimalString,
  type CurrencyCode,
  type JournalEntry,
} from "@ozeno/kernel";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyPayment,
  BankStatementError,
  computeInvoiceTotals,
  FxSettlementError,
  InvalidInvoiceError,
  InvalidInvoiceStateError,
  openAmountAsOf,
  postForeignInvoice,
  postInvoice,
  reconcileBankLineDirect,
  reconcileBankLineToInvoices,
  reverseForeignSettlement,
  unexplainedPaid,
  unreconcileBankLine,
  voidInvoice,
  type BankStatementLine,
  type DocumentDirection,
  type ExchangeRate,
  type FiscalPeriod,
  type ForeignSettlementRecord,
  type FxPostingAccounts,
  type Invoice,
  type InvoiceSettlement,
  type PostingAccounts,
  settleForeignInvoiceWithFx,
} from "../src/index.js";

const TENANT = "tenant-settle";
const COMPANY = "co-settle";
const USD = "USD" as CurrencyCode;
const IDR = "IDR" as CurrencyCode;
const BASE = "2026-01-01";
const BANK = "acct:bank";

const ACCOUNTS: PostingAccounts = {
  arAccountId: "acct:ar",
  apAccountId: "acct:ap",
  taxPayableAccountId: "acct:tax-payable",
  taxReceivableAccountId: "acct:tax-receivable",
};

const OPEN: readonly FiscalPeriod[] = [
  { id: "all", startDate: "2020-01-01", endDate: "2030-12-31", status: "open" },
];

const FX_ACCOUNTS: FxPostingAccounts = {
  ...ACCOUNTS,
  cashAccountId: "acct:cash-idr",
  fxGainAccountId: "acct:fx-gain",
  fxLossAccountId: "acct:fx-loss",
};

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const toIsoDate = (d: Date): string => d.toISOString().slice(0, 10);

function draft(
  id: string,
  direction: DocumentDirection,
  amount: bigint,
  issueDate: string,
): Invoice {
  return {
    id,
    tenantId: TENANT,
    companyId: COMPANY,
    direction,
    partyId: "party-1",
    currency: USD,
    scale: 2,
    issueDate,
    lines: [
      {
        description: id,
        quantity: "1",
        unitPrice: createMoney(amount, USD, 2),
        taxRateBps: 0,
        revenueOrExpenseAccountId: "acct:rev",
      },
    ],
    status: "draft",
    amountPaid: createMoney(0n, USD, 2),
  };
}

function bankLine(id: string, txDate: string, minor: bigint): BankStatementLine {
  return {
    id,
    tenantId: TENANT,
    companyId: COMPANY,
    bankAccountId: BANK,
    txDate,
    amount: createMoney(minor, USD, 2),
    reference: `REF-${id}`,
    counterparty: "Counterparty",
    fingerprint: `fp-${id}`,
    status: "unmatched",
  };
}

function grandTotal(invoice: Invoice): bigint {
  return computeInvoiceTotals(invoice.lines, invoice.currency, invoice.scale).grandTotal.minorUnits;
}

function activeSum(settlements: readonly InvoiceSettlement[] | undefined): bigint {
  return (settlements ?? [])
    .filter((s) => s.reversedOn === undefined)
    .reduce((acc, s) => acc + s.amount.minorUnits, 0n);
}

function postedDraft(id: string, direction: DocumentDirection, amount: bigint, date: string) {
  return postInvoice(draft(id, direction, amount, date), date, ACCOUNTS, OPEN, `je-post-${id}`);
}

describe("accounting settlements: writers record dated settlements", () => {
  it("postInvoice sets postedOn to the posting date and leaves no settlements", () => {
    const { invoice } = postedDraft("inv-post", "customer_invoice", 10000n, "2026-03-01");
    expect(invoice.postedOn).toBe("2026-03-01");
    expect(invoice.settlements).toBeUndefined();
  });

  it("applyPayment appends a settlement referencing its entry, date and amount", () => {
    const { invoice } = postedDraft("inv-pay", "customer_invoice", 10000n, "2026-03-01");
    const paid = applyPayment(
      invoice,
      {
        id: "pay-1",
        invoiceId: invoice.id,
        amount: createMoney(4000n, USD, 2),
        paymentDate: "2026-03-10",
        cashAccountId: BANK,
      },
      ACCOUNTS,
      OPEN,
      "je-pay-1",
    );
    expect(paid.invoice.settlements).toEqual([
      { entryId: "je-pay-1", date: "2026-03-10", amount: createMoney(4000n, USD, 2) },
    ]);
    expect(paid.invoice.amountPaid.minorUnits).toBe(activeSum(paid.invoice.settlements));
  });

  it("reconcileBankLineToInvoices appends settlements and records the invoice ids on the line", () => {
    const { invoice } = postedDraft("inv-rec", "customer_invoice", 10000n, "2026-03-01");
    const result = reconcileBankLineToInvoices(
      bankLine("bl-rec", "2026-03-12", 6000n),
      [{ invoice, allocatedAmount: createMoney(6000n, USD, 2) }],
      ACCOUNTS,
      OPEN,
      "je-rec",
    );
    expect(result.line.reconciledInvoiceIds).toEqual(["inv-rec"]);
    expect(result.invoices[0]!.settlements).toEqual([
      { entryId: "je-rec", date: "2026-03-12", amount: createMoney(6000n, USD, 2) },
    ]);
  });

  it("reconcileBankLineDirect records an empty invoice link set", () => {
    const result = reconcileBankLineDirect(
      bankLine("bl-direct", "2026-03-12", -2500n),
      "acct:bank-fees",
      OPEN,
      "je-direct",
    );
    expect(result.line.reconciledInvoiceIds).toEqual([]);
  });

  it("postForeignInvoice sets postedOn to the issue date and settleForeignInvoiceWithFx appends a settlement", () => {
    const rate: ExchangeRate = {
      id: "rate-1",
      tenantId: TENANT,
      companyId: COMPANY,
      baseCurrency: USD,
      quoteCurrency: IDR,
      rate: toDecimalString("15000"),
      effectiveDate: "2026-03-01",
      source: "bi",
    };
    const { position } = postForeignInvoice(
      draft("inv-fx", "customer_invoice", 10000n, "2026-03-05"),
      IDR,
      0,
      rate,
      FX_ACCOUNTS,
      OPEN,
      "je-fx-post",
    );
    expect(position.invoice.postedOn).toBe("2026-03-05");

    expect(() =>
      settleForeignInvoiceWithFx(
        position,
        createMoney(4000n, USD, 2),
        { ...rate, id: "rate-early", effectiveDate: "2026-03-04" },
        "2026-03-04",
        FX_ACCOUNTS,
        OPEN,
        "je-fx-early",
      ),
    ).toThrow(/cannot precede posting/);

    const settled = settleForeignInvoiceWithFx(
      position,
      createMoney(4000n, USD, 2),
      { ...rate, id: "rate-2", effectiveDate: "2026-03-09", rate: toDecimalString("15500") },
      "2026-03-09",
      FX_ACCOUNTS,
      OPEN,
      "je-fx-settle",
    );
    expect(settled.position.invoice.settlements).toEqual([
      { entryId: "je-fx-settle", date: "2026-03-09", amount: createMoney(4000n, USD, 2) },
    ]);
  });
});

describe("accounting settlements: unreconcile restores invoices", () => {
  function reconciled(id: string, direction: DocumentDirection, minor: bigint) {
    const { invoice } = postedDraft(id, direction, 10000n, "2026-03-01");
    const sign = direction === "customer_invoice" ? 1n : -1n;
    const line = bankLine(`bl-${id}`, "2026-03-12", sign * minor);
    const result = reconcileBankLineToInvoices(
      line,
      [{ invoice, allocatedAmount: createMoney(minor, USD, 2) }],
      ACCOUNTS,
      OPEN,
      `je-${id}`,
    );
    return { before: invoice, line: result.line, entry: result.entry, invoice: result.invoices[0]! };
  }

  it("returns the invoice with reversedOn, amountPaid and status restored and drops the invoice link", () => {
    const { before, line, entry, invoice } = reconciled("inv-undo", "customer_invoice", 6000n);
    const undone = unreconcileBankLine(line, entry, "je-undo-rev", OPEN, "2026-03-20", [invoice]);

    expect(undone.line.status).toBe("unmatched");
    expect(undone.line.reconciledInvoiceIds).toBeUndefined();
    expect(undone.line.reconciledEntryId).toBeUndefined();
    expect(undone.reversalEntry.entryDate).toBe("2026-03-20");
    expect(undone.invoices).toHaveLength(1);
    const restored = undone.invoices[0]!;
    expect(restored.amountPaid.minorUnits).toBe(before.amountPaid.minorUnits);
    expect(restored.status).toBe(before.status);
    expect(restored.settlements).toEqual([
      {
        entryId: entry.id,
        date: "2026-03-12",
        amount: createMoney(6000n, USD, 2),
        reversedOn: "2026-03-20",
      },
    ]);
  });

  it("keeps a partially paid invoice partially_paid when other settlements remain", () => {
    const { invoice } = postedDraft("inv-two", "customer_invoice", 10000n, "2026-03-01");
    const first = applyPayment(
      invoice,
      {
        id: "pay-a",
        invoiceId: invoice.id,
        amount: createMoney(2000n, USD, 2),
        paymentDate: "2026-03-05",
        cashAccountId: BANK,
      },
      ACCOUNTS,
      OPEN,
      "je-pay-a",
    );
    const second = reconcileBankLineToInvoices(
      bankLine("bl-two", "2026-03-06", 3000n),
      [{ invoice: first.invoice, allocatedAmount: createMoney(3000n, USD, 2) }],
      ACCOUNTS,
      OPEN,
      "je-two",
    );
    const undone = unreconcileBankLine(second.line, second.entry, "je-two-rev", OPEN, "2026-03-07", [
      second.invoices[0]!,
    ]);
    expect(undone.invoices[0]!.status).toBe("partially_paid");
    expect(undone.invoices[0]!.amountPaid.minorUnits).toBe(2000n);
  });

  it("restores a vendor bill the same way", () => {
    const { before, line, entry, invoice } = reconciled("bill-undo", "vendor_bill", 2500n);
    const undone = unreconcileBankLine(line, entry, "je-bill-rev", OPEN, "2026-03-15", [invoice]);
    expect(undone.invoices[0]!.status).toBe(before.status);
    expect(undone.invoices[0]!.amountPaid.minorUnits).toBe(0n);
  });

  it("reverses a direct booking with an empty invoice list", () => {
    const booked = reconcileBankLineDirect(
      bankLine("bl-dir", "2026-03-12", -2500n),
      "acct:bank-fees",
      OPEN,
      "je-dir",
    );
    const undone = unreconcileBankLine(booked.line, booked.entry, "je-dir-rev", OPEN, "2026-03-13", []);
    expect(undone.invoices).toEqual([]);
    expect(undone.line.status).toBe("unmatched");
  });

  it("rejects a legacy bank line that has no invoice link set", () => {
    const { line, entry, invoice } = reconciled("inv-legacy", "customer_invoice", 6000n);
    const { reconciledInvoiceIds: _ids, ...legacy } = line;
    expect(() => unreconcileBankLine(legacy, entry, "je-legacy-rev", OPEN, "2026-03-20", [invoice])).toThrow(
      BankStatementError,
    );
  });

  it("rejects a missing, extra or duplicated invoice", () => {
    const { line, entry, invoice } = reconciled("inv-set", "customer_invoice", 6000n);
    const other = postedDraft("inv-other", "customer_invoice", 5000n, "2026-03-01").invoice;

    expect(() => unreconcileBankLine(line, entry, "je-r1", OPEN, "2026-03-20", [])).toThrow(BankStatementError);
    expect(() =>
      unreconcileBankLine(line, entry, "je-r2", OPEN, "2026-03-20", [invoice, other]),
    ).toThrow(BankStatementError);
    expect(() =>
      unreconcileBankLine(line, entry, "je-r3", OPEN, "2026-03-20", [invoice, invoice]),
    ).toThrow(BankStatementError);
  });

  it("rejects an invoice from another tenant or company", () => {
    const { line, entry, invoice } = reconciled("inv-tenant", "customer_invoice", 6000n);
    expect(() =>
      unreconcileBankLine(line, entry, "je-t", OPEN, "2026-03-20", [
        { ...invoice, tenantId: "tenant-other" },
      ]),
    ).toThrow(BankStatementError);
  });

  it("rejects an invoice with no unreversed settlement for the entry", () => {
    const { line, entry, invoice } = reconciled("inv-nosettle", "customer_invoice", 6000n);
    const { settlements: _s, ...bare } = invoice;
    expect(() => unreconcileBankLine(line, entry, "je-n", OPEN, "2026-03-20", [bare])).toThrow(BankStatementError);
  });

  it("rejects a reversal dated before the reconciled entry", () => {
    const { line, entry, invoice } = reconciled("inv-early", "customer_invoice", 6000n);
    expect(() => unreconcileBankLine(line, entry, "je-e", OPEN, "2026-03-11", [invoice])).toThrow(
      BankStatementError,
    );
  });
});

describe("accounting settlements: voidInvoice", () => {
  it("sets voidedOn to the reversal date", () => {
    const { invoice, entry } = postedDraft("inv-void", "customer_invoice", 10000n, "2026-03-01");
    const voided = voidInvoice(invoice, entry, "je-void-rev", "2026-03-04", OPEN);
    expect(voided.invoice.status).toBe("voided");
    expect(voided.invoice.voidedOn).toBe("2026-03-04");
  });

  it("rejects a reversal dated before the posting entry", () => {
    const { invoice, entry } = postedDraft("inv-void-early", "customer_invoice", 10000n, "2026-03-05");
    expect(() => voidInvoice(invoice, entry, "je-void-early", "2026-03-04", OPEN)).toThrow(
      InvalidInvoiceError,
    );
  });

  it("rejects an invoice with an unreversed settlement even when amountPaid is zero", () => {
    const { invoice, entry } = postedDraft("inv-active", "customer_invoice", 10000n, "2026-03-01");
    const withActive: Invoice = {
      ...invoice,
      settlements: [{ entryId: "je-x", date: "2026-03-02", amount: createMoney(0n, USD, 2) }],
    };
    expect(() => voidInvoice(withActive, entry, "je-void-active", "2026-03-04", OPEN)).toThrow(
      InvalidInvoiceStateError,
    );
  });

  it("allows voiding after every payment has been reversed", () => {
    const { invoice, entry } = postedDraft("inv-cycle", "customer_invoice", 10000n, "2026-03-01");
    const paid = reconcileBankLineToInvoices(
      bankLine("bl-cycle", "2026-03-03", 4000n),
      [{ invoice, allocatedAmount: createMoney(4000n, USD, 2) }],
      ACCOUNTS,
      OPEN,
      "je-cycle-pay",
    );
    const undone = unreconcileBankLine(paid.line, paid.entry, "je-cycle-rev", OPEN, "2026-03-04", [
      paid.invoices[0]!,
    ]);
    const voided = voidInvoice(undone.invoices[0]!, entry, "je-cycle-void", "2026-03-05", OPEN);
    expect(voided.invoice.status).toBe("voided");
    expect(voided.invoice.voidedOn).toBe("2026-03-05");
  });
});

describe("accounting settlements: as-of open amounts", () => {
  const { invoice: posted } = postedDraft("inv-asof", "customer_invoice", 10000n, "2026-03-01");
  const paid = reconcileBankLineToInvoices(
    bankLine("bl-asof", "2026-03-10", 4000n),
    [{ invoice: posted, allocatedAmount: createMoney(4000n, USD, 2) }],
    ACCOUNTS,
    OPEN,
    "je-asof",
  ).invoices[0]!;

  it("is zero for drafts and before posting", () => {
    const draftInv = draft("d", "customer_invoice", 10000n, "2026-03-01");
    expect(openAmountAsOf(draftInv, "2026-12-31").minorUnits).toBe(0n);
    expect(openAmountAsOf(posted, "2026-02-28").minorUnits).toBe(0n);
  });

  it("subtracts only settlements dated on or before the as-of date", () => {
    expect(openAmountAsOf(paid, "2026-03-09").minorUnits).toBe(10000n);
    expect(openAmountAsOf(paid, "2026-03-10").minorUnits).toBe(6000n);
  });

  it("re-opens a settlement that is reversed after the as-of date", () => {
    const booked = reconcileBankLineToInvoices(
      bankLine("bl-asof-2", "2026-03-10", 4000n),
      [{ invoice: posted, allocatedAmount: createMoney(4000n, USD, 2) }],
      ACCOUNTS,
      OPEN,
      "je-asof-2",
    );
    const undone = unreconcileBankLine(booked.line, booked.entry, "je-asof-2-rev", OPEN, "2026-03-20", [
      booked.invoices[0]!,
    ]);
    expect(undone.invoices[0]!.settlements?.[0]?.reversedOn).toBe("2026-03-20");
    expect(openAmountAsOf(booked.invoices[0]!, "2026-03-15").minorUnits).toBe(6000n);
    expect(openAmountAsOf(undone.invoices[0]!, "2026-03-15").minorUnits).toBe(6000n);
    expect(openAmountAsOf(undone.invoices[0]!, "2026-03-25").minorUnits).toBe(10000n);
  });

  it("is zero from the void date onward", () => {
    const voided = { ...posted, status: "voided" as const, voidedOn: "2026-03-15" };
    expect(openAmountAsOf(voided, "2026-03-14").minorUnits).toBe(10000n);
    expect(openAmountAsOf(voided, "2026-03-15").minorUnits).toBe(0n);
  });

  it("treats a voided invoice without voidedOn as zero", () => {
    expect(openAmountAsOf({ ...posted, status: "voided" }, "2026-12-31").minorUnits).toBe(0n);
  });

  it("counts legacy unexplained amountPaid as paid at every date", () => {
    const legacy: Invoice = { ...draft("legacy", "vendor_bill", 10000n, "2026-03-01"), status: "partially_paid", amountPaid: createMoney(3000n, USD, 2) };
    expect(unexplainedPaid(legacy)).toBe(3000n);
    expect(openAmountAsOf(legacy, "2026-03-01").minorUnits).toBe(7000n);
    expect(openAmountAsOf(legacy, "2026-12-31").minorUnits).toBe(7000n);
  });

  it("unexplainedPaid is zero for invoices whose payments are all recorded", () => {
    expect(unexplainedPaid(paid)).toBe(0n);
  });
});

describe("accounting settlements: foreign-currency reversal records", () => {
  const rate: ExchangeRate = {
    id: "rate-r",
    tenantId: TENANT,
    companyId: COMPANY,
    baseCurrency: USD,
    quoteCurrency: IDR,
    rate: toDecimalString("15000"),
    effectiveDate: "2026-03-01",
    source: "bi",
  };

  function twoSettlements() {
    const posted = postForeignInvoice(
      draft("inv-fxr", "customer_invoice", 10000n, "2026-03-05"),
      IDR,
      0,
      rate,
      FX_ACCOUNTS,
      OPEN,
      "je-fxr-post",
    ).position;
    const first = settleForeignInvoiceWithFx(
      posted,
      createMoney(3000n, USD, 2),
      { ...rate, id: "r-s1", effectiveDate: "2026-03-08" },
      "2026-03-08",
      FX_ACCOUNTS,
      OPEN,
      "je-fxr-s1",
    );
    const second = settleForeignInvoiceWithFx(
      first.position,
      createMoney(2000n, USD, 2),
      { ...rate, id: "r-s2", effectiveDate: "2026-03-09" },
      "2026-03-09",
      FX_ACCOUNTS,
      OPEN,
      "je-fxr-s2",
    );
    return { first, second };
  }

  it("marks the matching settlement reversedOn and keeps the other one active", () => {
    const { first, second } = twoSettlements();
    const reversed = reverseForeignSettlement(
      second.position,
      second.settlement as ForeignSettlementRecord,
      second.entry,
      "je-fxr-s2-rev",
      OPEN,
      "2026-03-10",
    );
    const records = reversed.position.invoice.settlements!;
    expect(records.map((s) => [s.entryId, s.reversedOn])).toEqual([
      ["je-fxr-s1", undefined],
      ["je-fxr-s2", "2026-03-10"],
    ]);
    expect(activeSum(records)).toBe(reversed.position.invoice.amountPaid.minorUnits);
    expect(first.settlement.entryId).toBe("je-fxr-s1");
  });

  it("rejects reversing a settlement that was already reversed", () => {
    const { second } = twoSettlements();
    const once = reverseForeignSettlement(
      second.position,
      second.settlement as ForeignSettlementRecord,
      second.entry,
      "je-fxr-once",
      OPEN,
      "2026-03-10",
    );
    expect(() =>
      reverseForeignSettlement(
        once.position,
        second.settlement as ForeignSettlementRecord,
        second.entry,
        "je-fxr-twice",
        OPEN,
        "2026-03-11",
      ),
    ).toThrow(FxSettlementError);
  });

  it("rejects a reversal dated before the settlement entry", () => {
    const { second } = twoSettlements();
    expect(() =>
      reverseForeignSettlement(
        second.position,
        second.settlement as ForeignSettlementRecord,
        second.entry,
        "je-fxr-early",
        OPEN,
        "2026-03-08",
      ),
    ).toThrow(FxSettlementError);
  });

  it("keeps legacy behaviour when the invoice has no settlement record for the entry", () => {
    const { second } = twoSettlements();
    const { settlements: _settlements, ...bareInvoice } = second.position.invoice;
    const legacyPosition = { ...second.position, invoice: bareInvoice };
    const reversed = reverseForeignSettlement(
      legacyPosition,
      second.settlement as ForeignSettlementRecord,
      second.entry,
      "je-fxr-legacy",
      OPEN,
      "2026-03-10",
    );
    expect(reversed.position.invoice.settlements).toBeUndefined();
    expect(reversed.position.invoice.status).toBe("partially_paid");
  });
});

describe("I-SETTLE-01: amountPaid equals active settlements after any sequence", () => {
  type Action = {
    readonly kind: "post" | "reconcile" | "payment" | "unreconcile" | "void";
    readonly direction: DocumentDirection;
    readonly pick: number;
    readonly fraction: number;
    readonly gap: number;
    readonly amount: bigint;
  };

  const actionArb: fc.Arbitrary<Action> = fc.record({
    kind: fc.constantFrom<Action["kind"]>("post", "reconcile", "payment", "unreconcile", "void"),
    direction: fc.constantFrom<DocumentDirection>("customer_invoice", "vendor_bill"),
    pick: fc.nat({ max: 1000 }),
    fraction: fc.integer({ min: 1, max: 100 }),
    gap: fc.integer({ min: 0, max: 30 }),
    amount: fc.bigInt({ min: 1000n, max: 100000n }),
  });

  interface ReconRecord {
    readonly line: BankStatementLine;
    readonly entry: JournalEntry;
    readonly invoiceId: string;
    active: boolean;
  }

  interface Sim {
    seq: number;
    invoices: Map<string, Invoice>;
    clocks: Map<string, string>;
    postEntries: Map<string, JournalEntry>;
    entries: JournalEntry[];
    recon: ReconRecord[];
  }

  function remaining(invoice: Invoice): bigint {
    return grandTotal(invoice) - invoice.amountPaid.minorUnits;
  }

  function clockOf(sim: Sim, id: string): string {
    return sim.clocks.get(id) ?? BASE;
  }

  function stepOf(sim: Sim, action: Action): void {
    const next = ++sim.seq;
    const candidatesFor = (statuses: readonly string[]): Invoice[] =>
      [...sim.invoices.values()].filter(
        (i) => statuses.includes(i.status) && i.direction === action.direction,
      );
    const pick = <T,>(items: readonly T[]): T | undefined =>
      items.length === 0 ? undefined : items[action.pick % items.length];

    if (action.kind === "post") {
      const id = `inv-${next}`;
      const date = addDays(BASE, action.gap);
      const result = postedDraft(id, action.direction, action.amount, date);
      sim.invoices.set(id, result.invoice);
      sim.postEntries.set(id, result.entry);
      sim.clocks.set(id, date);
      sim.entries.push(result.entry);
      return;
    }

    if (action.kind === "reconcile" || action.kind === "payment") {
      const target = pick(candidatesFor(["posted", "partially_paid"]).filter((i) => remaining(i) > 0n));
      if (target === undefined) return;
      const rem = remaining(target);
      const alloc = BigInt(Math.max(1, Math.floor((Number(rem) * action.fraction) / 100)));
      const amount = alloc > rem ? rem : alloc;
      const date = addDays(clockOf(sim, target.id), action.gap);
      sim.clocks.set(target.id, date);
      if (action.kind === "reconcile") {
        const sign = target.direction === "customer_invoice" ? 1n : -1n;
        const result = reconcileBankLineToInvoices(
          bankLine(`bl-${next}`, date, sign * amount),
          [{ invoice: target, allocatedAmount: createMoney(amount, USD, 2) }],
          ACCOUNTS,
          OPEN,
          `je-rec-${next}`,
        );
        sim.invoices.set(target.id, result.invoices[0]!);
        sim.entries.push(result.entry);
        sim.recon.push({ line: result.line, entry: result.entry, invoiceId: target.id, active: true });
      } else {
        const result = applyPayment(
          target,
          {
            id: `pay-${next}`,
            invoiceId: target.id,
            amount: createMoney(amount, USD, 2),
            paymentDate: date,
            cashAccountId: BANK,
          },
          ACCOUNTS,
          OPEN,
          `je-pay-${next}`,
        );
        sim.invoices.set(target.id, result.invoice);
        sim.entries.push(result.entry);
      }
      return;
    }

    if (action.kind === "unreconcile") {
      const active = sim.recon.filter((r) => r.active);
      const record = pick(active);
      if (record === undefined) return;
      const target = sim.invoices.get(record.invoiceId)!;
      const base = clockOf(sim, target.id) > record.entry.entryDate ? clockOf(sim, target.id) : record.entry.entryDate;
      const date = addDays(base, action.gap);
      const result = unreconcileBankLine(record.line, record.entry, `je-unrec-${next}`, OPEN, date, [target]);
      sim.invoices.set(target.id, result.invoices[0]!);
      sim.clocks.set(target.id, date);
      sim.entries.push(result.reversalEntry);
      record.active = false;
      return;
    }

    const voidable = pick(
      [...sim.invoices.values()].filter(
        (i) =>
          i.status === "posted" &&
          i.amountPaid.minorUnits === 0n &&
          activeSum(i.settlements) === 0n &&
          sim.postEntries.has(i.id),
      ),
    );
    if (voidable === undefined) return;
    const date = addDays(clockOf(sim, voidable.id), action.gap);
    const result = voidInvoice(voidable, sim.postEntries.get(voidable.id)!, `je-void-${next}`, date, OPEN);
    sim.invoices.set(voidable.id, result.invoice);
    sim.clocks.set(voidable.id, date);
    sim.entries.push(result.reversalEntry);
  }

  function run(actions: readonly Action[]): Sim {
    const sim: Sim = {
      seq: 0,
      invoices: new Map(),
      clocks: new Map(),
      postEntries: new Map(),
      entries: [],
      recon: [],
    };
    for (const action of actions) {
      stepOf(sim, action);
      for (const invoice of sim.invoices.values()) {
        expect(invoice.amountPaid.minorUnits).toBe(activeSum(invoice.settlements));
      }
    }
    return sim;
  }

  it("holds after random post, pay, reconcile, unreconcile and void sequences (1,000 runs)", () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 25 }), (actions) => {
        run(actions);
      }),
      { numRuns: 1000 },
    );
  });

  it("I-SETTLE-02: as-of open AR/AP equals ledger balances from entries dated on or before d (1,000 runs)", () => {
    const dateArb = fc
      .date({ min: new Date("2025-12-01T00:00:00.000Z"), max: new Date("2028-12-31T00:00:00.000Z") })
      .map(toIsoDate);
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 25 }), fc.array(dateArb, { minLength: 1, maxLength: 3 }), (actions, dates) => {
        const sim = run(actions);
        for (const d of dates) {
          const upTo = sim.entries.filter((e) => e.entryDate <= d);
          let arNet = 0n;
          let apNet = 0n;
          for (const entry of upTo) {
            for (const line of entry.lines) {
              if (line.accountId === ACCOUNTS.arAccountId) {
                arNet += line.debit.minorUnits - line.credit.minorUnits;
              }
              if (line.accountId === ACCOUNTS.apAccountId) {
                apNet += line.credit.minorUnits - line.debit.minorUnits;
              }
            }
          }
          let openAr = 0n;
          let openAp = 0n;
          for (const invoice of sim.invoices.values()) {
            const open = openAmountAsOf(invoice, d).minorUnits;
            if (invoice.direction === "customer_invoice") openAr += open;
            else openAp += open;
          }
          expect(openAr).toBe(arNet);
          expect(openAp).toBe(apNet);
        }
      }),
      { numRuns: 1000 },
    );
  });
});

describe("I-SETTLE-03: reconcile followed by unreconcile restores amountPaid and status", () => {
  it("restores the invoice for both directions (1,000 runs)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<DocumentDirection>("customer_invoice", "vendor_bill"),
        fc.bigInt({ min: 1000n, max: 100000n }),
        fc.integer({ min: 0, max: 99 }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 0, max: 30 }),
        (direction, amount, prePct, allocPct, gap) => {
          const { invoice } = postedDraft("inv-prop", direction, amount, BASE);
          const rem = grandTotal(invoice);
          const preMinor = BigInt(Math.floor((Number(rem) * prePct) / 100));
          const pre =
            preMinor > 0n
              ? applyPayment(
                  invoice,
                  {
                    id: "pay-pre",
                    invoiceId: invoice.id,
                    amount: createMoney(preMinor, USD, 2),
                    paymentDate: addDays(BASE, 1),
                    cashAccountId: BANK,
                  },
                  ACCOUNTS,
                  OPEN,
                  "je-pre",
                ).invoice
              : invoice;
          const left = rem - pre.amountPaid.minorUnits;
          const alloc = BigInt(Math.max(1, Math.floor((Number(left) * allocPct) / 100)));
          const amt = alloc > left ? left : alloc;
          const sign = direction === "customer_invoice" ? 1n : -1n;
          const booked = reconcileBankLineToInvoices(
            bankLine("bl-prop", addDays(BASE, 2 + gap), sign * amt),
            [{ invoice: pre, allocatedAmount: createMoney(amt, USD, 2) }],
            ACCOUNTS,
            OPEN,
            "je-prop",
          );
          const undone = unreconcileBankLine(
            booked.line,
            booked.entry,
            "je-prop-rev",
            OPEN,
            addDays(BASE, 3 + gap),
            [booked.invoices[0]!],
          );
          expect(undone.invoices[0]!.amountPaid.minorUnits).toBe(pre.amountPaid.minorUnits);
          expect(undone.invoices[0]!.status).toBe(pre.status);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("accounting settlements: no settlement before posting", () => {
  const amount = createMoney(100n, USD, 2);
  const invoice = () => postedDraft("inv-adv", "customer_invoice", 10000n, "2026-03-10").invoice;

  it("rejects an earlier payment or bank line and accepts the posting date", () => {
    const pay = (paymentDate: string) =>
      applyPayment(
        invoice(),
        { id: "p", invoiceId: "inv-adv", amount, paymentDate, cashAccountId: BANK },
        ACCOUNTS,
        OPEN,
        "je-adv",
      );
    const reconcile = (txDate: string) =>
      reconcileBankLineToInvoices(
        bankLine("bl-adv", txDate, 100n),
        [{ invoice: invoice(), allocatedAmount: amount }],
        ACCOUNTS,
        OPEN,
        "je-adv",
      );
    expect(() => pay("2026-03-09")).toThrow(/cannot precede posting/);
    expect(() => reconcile("2026-03-09")).toThrow(/cannot precede posting/);
    expect(pay("2026-03-10").invoice.amountPaid).toEqual(amount);
    expect(reconcile("2026-03-10").invoices[0]?.amountPaid).toEqual(amount);
  });
});
