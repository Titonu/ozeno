import { readFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMoney, CurrencyMismatchError, InvalidMoneyError, verifyAuditChain, type CurrencyCode, type SecurityContext } from "@ozeno/kernel";
import { RecordNotFoundError } from "@ozeno/kernel/db";
import { createParty, loadAuditChain, postEntry } from "@ozeno/kernel/db";
import { ACCOUNTS, EUR, PARTIES, USD, addDays, eur, freshCompany, rawTx, tx, usd, createTestDatabase, disposeTestDatabase, type TestDatabase } from "./helpers.js";
import {
  applyPaymentCommand,
  createDraftInvoice,
  importBankStatementCommand,
  loadBankLine,
  loadBankLines,
  loadForeignPosition,
  loadInvoice,
  loadInvoices,
  postForeignInvoiceCommand,
  postInvoiceCommand,
  reconcileDirectCommand,
  reconcileToInvoicesCommand,
  reverseForeignSettlementCommand,
  reversePaymentCommand,
  saveExchangeRate,
  settleForeignInvoiceCommand,
  unreconcileCommand,
  voidInvoiceCommand,
  FunctionalCurrencyOnlyError,
  SubledgerError,
  ControlAccountLockedError,
  savePostingSettings,
} from "../../src/pg/index.js";
import { settlements } from "../../src/pg/tables.js";
import {
  AlreadyReconciledError,
  BankStatementError,
  FxRateError,
  FxSettlementError,
  InvalidInvoiceError,
  InvalidInvoiceStateError,
  OverpaymentError,
  PeriodClosedError,
  ReconciliationMismatchError,
  openAmountAsOf,
  type DocumentDirection,
  type Invoice,
} from "../../src/index.js";

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  if (test !== undefined) {
    await disposeTestDatabase(test);
  }
}, 120_000);

const line = (description: string, quantity: string, unitMinor: bigint, taxRateBps = 0, currency: CurrencyCode = USD) => ({
  description,
  quantity,
  unitPrice: createMoney(unitMinor, currency, 2),
  taxRateBps,
  revenueOrExpenseAccountId: ACCOUNTS.revenue,
});

async function draftCustomer(ctx: SecurityContext, amountMinor: bigint, issueDate = "2026-03-01", dueDate?: string, partyId: string = PARTIES.customer) {
  return tx(test, ctx, (db) =>
    createDraftInvoice(db, ctx, {
      direction: "customer_invoice",
      partyId,
      currency: USD,
      scale: 2,
      issueDate,
      ...(dueDate === undefined ? {} : { dueDate }),
      lines: [{ ...line("Services", "1", amountMinor) }],
    }),
  );
}

async function postedCustomer(ctx: SecurityContext, amountMinor: bigint, postingDate = "2026-03-02", partyId: string = PARTIES.customer): Promise<Invoice> {
  const draft = await draftCustomer(ctx, amountMinor, "2026-03-01", undefined, partyId);
  return tx(test, ctx, (db) => postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate }));
}

describe("subledger commands: round trip equals the pure function's result", () => {
  it("creates a draft that loads back unchanged", async () => {
    const ctx = await freshCompany(test);
    const draft = await tx(test, ctx, (db) =>
      createDraftInvoice(db, ctx, {
        direction: "customer_invoice",
        partyId: PARTIES.customer,
        currency: USD,
        scale: 2,
        issueDate: "2026-03-01",
        dueDate: "2026-03-31",
        lines: [line("Consulting", "2.50", 1000n, 1100)],
      }),
    );
    expect(draft.status).toBe("draft");
    expect(draft.lines[0]?.quantity).toBe("2.5");
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, draft.id))).toEqual(draft);
  });

  it("posts, partially pays, pays in full and voids, each step loading back equal to its return value", async () => {
    const ctx = await freshCompany(test);
    const draft = await tx(test, ctx, (db) =>
      createDraftInvoice(db, ctx, {
        direction: "customer_invoice",
        partyId: PARTIES.customer,
        currency: USD,
        scale: 2,
        issueDate: "2026-03-01",
        dueDate: "2026-03-31",
        lines: [line("Consulting", "2.50", 1000n, 1100)],
      }),
    );

    const posted = await tx(test, ctx, (db) => postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: "2026-03-02" }));
    expect(posted.status).toBe("posted");
    expect(posted.postedOn).toBe("2026-03-02");
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, draft.id))).toEqual(posted);

    const partial = await tx(test, ctx, (db) =>
      applyPaymentCommand(db, ctx, { invoiceId: draft.id, amount: usd(1000n), paymentDate: "2026-03-10", cashAccountId: ACCOUNTS.bank }),
    );
    expect(partial.status).toBe("partially_paid");
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, draft.id))).toEqual(partial);

    const paid = await tx(test, ctx, (db) =>
      applyPaymentCommand(db, ctx, { invoiceId: draft.id, amount: usd(1775n), paymentDate: "2026-03-12", cashAccountId: ACCOUNTS.bank }),
    );
    expect(paid.status).toBe("paid");
    expect(paid.amountPaid.minorUnits).toBe(2775n);
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, draft.id))).toEqual(paid);

    const other = await postedCustomer(ctx, 5000n, "2026-03-03");
    const voided = await tx(test, ctx, (db) => voidInvoiceCommand(db, ctx, { invoiceId: other.id, reversalDate: "2026-03-04" }));
    expect(voided.status).toBe("voided");
    expect(voided.voidedOn).toBe("2026-03-04");
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, other.id))).toEqual(voided);
  });

  it("reconciles one bank line to two invoices, then unreconciles it, round-tripping every object", async () => {
    const ctx = await freshCompany(test);
    const first = await postedCustomer(ctx, 277500n, "2026-03-02", PARTIES.customer);
    const second = await postedCustomer(ctx, 100000n, "2026-03-02", PARTIES.otherCustomer);

    const imported = await tx(test, ctx, (db) =>
      importBankStatementCommand(db, ctx, {
        statementId: "stmt-1",
        bankAccountId: ACCOUNTS.bank,
        currency: USD,
        scale: 2,
        openingBalance: usd(0n),
        closingBalance: usd(300000n),
        lines: [
          { txDate: "2026-03-10", amount: usd(200000n), reference: "WIRE-1", counterparty: "Customer One" },
          { txDate: "2026-03-11", amount: usd(100000n), reference: "WIRE-2", counterparty: "Customer Two" },
        ],
      }),
    );
    expect(imported.addedCount).toBe(2);
    const bankLineId = imported.lines[0]!.id;
    expect(await tx(test, ctx, (db) => loadBankLine(db, ctx, bankLineId))).toEqual(imported.lines[0]);

    const reconciled = await tx(test, ctx, (db) =>
      reconcileToInvoicesCommand(db, ctx, {
        bankLineId,
        allocations: [
          { invoiceId: second.id, amount: usd(50000n) },
          { invoiceId: first.id, amount: usd(150000n) },
        ],
      }),
    );
    expect(reconciled.line.status).toBe("reconciled");
    expect(reconciled.line.reconciledInvoiceIds).toEqual([first.id, second.id].sort());
    expect(await tx(test, ctx, (db) => loadBankLine(db, ctx, bankLineId))).toEqual(reconciled.line);
    expect(await tx(test, ctx, (db) => loadInvoices(db, ctx, [first.id, second.id]))).toEqual(
      reconciled.invoices.map((invoice) => invoice),
    );

    const undone = await tx(test, ctx, (db) =>
      unreconcileCommand(db, ctx, { bankLineId, reversalDate: "2026-03-15" }),
    );
    expect(undone.line.status).toBe("unmatched");
    expect(undone.line.reconciledInvoiceIds).toBeUndefined();
    expect(await tx(test, ctx, (db) => loadBankLine(db, ctx, bankLineId))).toEqual(undone.line);
    for (const invoice of undone.invoices) {
      expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, invoice.id))).toEqual(invoice);
      expect(invoice.status).toBe("posted");
      expect(invoice.amountPaid.minorUnits).toBe(0n);
    }
  });

  it("reconciles a bank line directly to a counterpart account and unreconciles it", async () => {
    const ctx = await freshCompany(test);
    const imported = await tx(test, ctx, (db) =>
      importBankStatementCommand(db, ctx, {
        statementId: "stmt-fee",
        bankAccountId: ACCOUNTS.bank,
        currency: USD,
        scale: 2,
        openingBalance: usd(10000n),
        closingBalance: usd(7500n),
        lines: [{ txDate: "2026-03-05", amount: usd(-2500n), reference: "FEE", counterparty: "Bank" }],
      }),
    );
    const id = imported.lines[0]!.id;
    const direct = await tx(test, ctx, (db) =>
      reconcileDirectCommand(db, ctx, { bankLineId: id, counterpartAccountId: ACCOUNTS.expense, memo: "Bank fee" }),
    );
    expect(direct.line.reconciledInvoiceIds).toEqual([]);
    expect(await tx(test, ctx, (db) => loadBankLine(db, ctx, id))).toEqual(direct.line);

    const undone = await tx(test, ctx, (db) => unreconcileCommand(db, ctx, { bankLineId: id, reversalDate: "2026-03-06" }));
    expect(undone.invoices).toEqual([]);
    expect(await tx(test, ctx, (db) => loadBankLine(db, ctx, id))).toEqual(undone.line);
  });

  it("posts a foreign invoice, settles it at a new rate, reverses the settlement, round-tripping each position", async () => {
    const ctx = await freshCompany(test);
    const draft = await tx(test, ctx, (db) =>
      createDraftInvoice(db, ctx, {
        direction: "customer_invoice",
        partyId: PARTIES.otherCustomer,
        currency: EUR,
        scale: 2,
        issueDate: "2026-02-10",
        lines: [line("Export licence", "1", 100000n, 0, EUR)],
      }),
    );
    const posted = await tx(test, ctx, (db) => postForeignInvoiceCommand(db, ctx, { invoiceId: draft.id, bookingRateId: "eur-usd-feb" }));
    expect(posted.functionalTotal.minorUnits).toBe(110000n);
    expect(await tx(test, ctx, (db) => loadForeignPosition(db, ctx, draft.id))).toEqual(posted);

    const settled = await tx(test, ctx, (db) =>
      settleForeignInvoiceCommand(db, ctx, {
        invoiceId: draft.id,
        amount: eur(40000n),
        rateId: "eur-usd-mar",
        settlementDate: "2026-03-10",
        cashAccountId: ACCOUNTS.bank,
      }),
    );
    expect(await tx(test, ctx, (db) => loadForeignPosition(db, ctx, draft.id))).toEqual(settled.position);
    expect(settled.settlement.realizedFx.minorUnits).toBe(4000n);

    const reversed = await tx(test, ctx, (db) =>
      reverseForeignSettlementCommand(db, ctx, { invoiceId: draft.id, entryId: settled.settlement.entryId, reversalDate: "2026-03-11" }),
    );
    expect(reversed.invoice.status).toBe("posted");
    expect(await tx(test, ctx, (db) => loadForeignPosition(db, ctx, draft.id))).toEqual(reversed);
  });

  it("saves an exchange rate that round-trips with twelve decimals and stays exact", async () => {
    const ctx = await freshCompany(test);
    const saved = await tx(test, ctx, (db) =>
      saveExchangeRate(db, ctx, {
        id: "idr-usd",
        baseCurrency: "IDR",
        quoteCurrency: "USD",
        rate: "0.000061234567",
        effectiveDate: "2026-02-01",
        source: "test",
      }),
    );
    expect(saved.rate).toBe("0.000061234567");
    expect(saved.baseCurrency).toBe("IDR");
  });
});

describe("domain errors are raised before any write", () => {
  it("refuses functional-only commands for a foreign-currency invoice", async () => {
    const ctx = await freshCompany(test);
    const draft = await tx(test, ctx, (db) =>
      createDraftInvoice(db, ctx, {
        direction: "customer_invoice",
        partyId: PARTIES.customer,
        currency: EUR,
        scale: 2,
        issueDate: "2026-03-01",
        lines: [line("Foreign", "1", 5000n, 0, EUR)],
      }),
    );
    await expect(tx(test, ctx, (db) => postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: "2026-03-02" }))).rejects.toThrow(
      FunctionalCurrencyOnlyError,
    );
    await expect(
      tx(test, ctx, (db) => applyPaymentCommand(db, ctx, { invoiceId: draft.id, amount: eur(100n), paymentDate: "2026-03-02", cashAccountId: ACCOUNTS.bank })),
    ).rejects.toThrow(FunctionalCurrencyOnlyError);
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, draft.id))).toEqual(draft);
  });

  it("refuses to post a functional invoice through the foreign-currency command", async () => {
    const ctx = await freshCompany(test);
    const draft = await draftCustomer(ctx, 5000n);
    await expect(
      tx(test, ctx, (db) => postForeignInvoiceCommand(db, ctx, { invoiceId: draft.id, bookingRateId: "eur-usd-feb" })),
    ).rejects.toThrow(FunctionalCurrencyOnlyError);
  });

  it("refuses a variance or counterpart account that is a receivable or payable control account", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 10000n);
    const imported = await tx(test, ctx, (db) =>
      importBankStatementCommand(db, ctx, {
        statementId: "stmt-guard",
        bankAccountId: ACCOUNTS.bank,
        currency: USD,
        scale: 2,
        openingBalance: usd(0n),
        closingBalance: usd(10000n),
        lines: [{ txDate: "2026-03-10", amount: usd(10000n), reference: "G", counterparty: "C" }],
      }),
    );
    const id = imported.lines[0]!.id;
    await expect(
      tx(test, ctx, (db) =>
        reconcileToInvoicesCommand(db, ctx, {
          bankLineId: id,
          allocations: [{ invoiceId: invoice.id, amount: usd(9000n) }],
          variance: { amount: usd(1000n), accountId: ACCOUNTS.ar },
        }),
      ),
    ).rejects.toThrow(SubledgerError);
    await expect(
      tx(test, ctx, (db) => reconcileDirectCommand(db, ctx, { bankLineId: id, counterpartAccountId: ACCOUNTS.ap })),
    ).rejects.toThrow(SubledgerError);
    expect((await tx(test, ctx, (db) => loadBankLine(db, ctx, id))).status).toBe("unmatched");
  });

  it("refuses a payment larger than the open balance with the pure module's error", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 10000n);
    await expect(
      tx(test, ctx, (db) => applyPaymentCommand(db, ctx, { invoiceId: invoice.id, amount: usd(10001n), paymentDate: "2026-03-05", cashAccountId: ACCOUNTS.bank })),
    ).rejects.toThrow(OverpaymentError);
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, invoice.id))).toEqual(invoice);
  });

  it("keeps tenants apart: another company sees and cannot use this company's invoices or parties", async () => {
    const owner = await freshCompany(test);
    const invoice = await postedCustomer(owner, 10000n);
    await tx(test, owner, (db) => createParty(db, owner, { id: "owner-only", kind: "organization", name: "Only A" }));
    const other = await freshCompany(test);
    expect(await tx(test, other, (db) => loadInvoices(db, other, [invoice.id]))).toEqual([]);
    await expect(
      tx(test, other, (db) => postInvoiceCommand(db, other, { invoiceId: invoice.id, postingDate: "2026-03-02" })),
    ).rejects.toThrow(RecordNotFoundError);
    await expect(
      tx(test, other, (db) =>
        createDraftInvoice(db, other, {
          direction: "customer_invoice",
          partyId: "owner-only",
          currency: USD,
          scale: 2,
          issueDate: "2026-03-01",
          lines: [line("Foreign party", "1", 1000n)],
        }),
      ),
    ).rejects.toThrow();
  });
});

async function rawEntry(
  client: PoolClient,
  ctx: SecurityContext,
  id: string,
  entryDate: string,
  sourceType: string,
  sourceId: string,
  reversalOf: string | null = null,
): Promise<void> {
  await client.query(
    `INSERT INTO ozeno.journal_entries
       (tenant_id, company_id, id, number, entry_date, posted_at, posted_by, source_type, source_id, reversal_of_id, created_xid)
     VALUES ($1, $2, $3, 0, $4, now(), $5, $6, $7, $8, pg_current_xact_id())`,
    [ctx.tenantId, ctx.companyId, id, entryDate, ctx.actorId, sourceType, sourceId, reversalOf],
  );
}

interface RawLine {
  readonly account: string;
  readonly party?: string;
  readonly debit?: string;
  readonly credit?: string;
  readonly currency?: string;
  readonly amountCurrency?: string;
  readonly fxRate?: string;
}

async function rawLine(client: PoolClient, ctx: SecurityContext, entryId: string, lineNo: number, line: RawLine): Promise<void> {
  const debit = line.debit ?? "0";
  const credit = line.credit ?? "0";
  await client.query(
    `INSERT INTO ozeno.journal_lines
       (tenant_id, company_id, entry_id, line_no, account_id, party_id, debit, credit, currency, amount_currency, fx_rate)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      ctx.tenantId,
      ctx.companyId,
      entryId,
      lineNo,
      line.account,
      line.party ?? null,
      debit,
      credit,
      line.currency ?? "USD",
      line.amountCurrency ?? (debit !== "0" ? debit : `-${credit}`),
      line.fxRate ?? "1",
    ],
  );
}

/** Balanced two-line entry written raw: `account` debit against `counter` credit (or the reverse). */
async function rawBalanced(
  client: PoolClient,
  ctx: SecurityContext,
  id: string,
  entryDate: string,
  sourceType: string,
  sourceId: string,
  first: RawLine,
  second: RawLine,
): Promise<void> {
  await rawEntry(client, ctx, id, entryDate, sourceType, sourceId);
  await rawLine(client, ctx, id, 1, first);
  await rawLine(client, ctx, id, 2, second);
}

async function auditCount(ctx: SecurityContext): Promise<number> {
  return rawTx(test, ctx, async (client) => {
    const result = await client.query<{ n: string }>("SELECT count(*)::text AS n FROM ozeno.audit_events");
    return Number(result.rows[0]?.n);
  });
}

async function rawNumber(ctx: SecurityContext, invoiceId: string): Promise<string | null> {
  return rawTx(test, ctx, async (client) => {
    const result = await client.query<{ number: string | null }>(
      "SELECT number::text AS number FROM ozeno.invoices WHERE id = $1",
      [invoiceId],
    );
    return result.rows[0]?.number ?? null;
  });
}

describe("I-FND-01 raw SQL as ozeno_app cannot break subledger invariants", () => {
  it("refuses to insert an invoice that is not an unnumbered draft", async () => {
    const ctx = await freshCompany(test);
    await expect(
      rawTx(test, ctx, (client) =>
        client.query(
          `INSERT INTO ozeno.invoices (tenant_id, company_id, id, direction, party_id, currency, scale, issue_date, status, grand_total, posted_on, posted_entry_id)
           VALUES ($1, $2, 'inv-forged', 'customer_invoice', 'cust-1', 'USD', 2, '2026-03-01', 'posted', 100, '2026-03-01', 'none')`,
          [ctx.tenantId, ctx.companyId],
        ),
      ),
    ).rejects.toThrow(/created as unnumbered drafts/);
  });

  it("refuses to edit, delete or change the lines of a posted invoice", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 27750n);
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.invoices SET issue_date = '2026-01-15' WHERE id = $1", [invoice.id])),
    ).rejects.toThrow(/cannot be changed/);
    await expect(rawTx(test, ctx, (client) => client.query("DELETE FROM ozeno.invoices WHERE id = $1", [invoice.id]))).rejects.toThrow(
      /Only draft invoices can be deleted/,
    );
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.invoice_lines SET quantity = 5 WHERE invoice_id = $1", [invoice.id])),
    ).rejects.toThrow(/immutable/);
    await expect(rawTx(test, ctx, (client) => client.query("DELETE FROM ozeno.invoice_lines WHERE invoice_id = $1", [invoice.id]))).rejects.toThrow(
      /immutable/,
    );
    await expect(
      rawTx(test, ctx, (client) =>
        client.query(
          `INSERT INTO ozeno.invoice_lines (tenant_id, company_id, invoice_id, line_no, description, quantity, unit_price, tax_rate_bps, account_id)
           VALUES ($1, $2, $3, 9, 'extra', 1, 1, 0, 'revenue')`,
          [ctx.tenantId, ctx.companyId, invoice.id],
        ),
      ),
    ).rejects.toThrow(/immutable/);
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, invoice.id))).toEqual(invoice);
  });

  it("I-DISC-03: refuses a posting that ignores the discount, and a discount out of range", async () => {
    const ctx = await freshCompany(test);
    const draft = await tx(test, ctx, (db) =>
      createDraftInvoice(db, ctx, { direction: "customer_invoice", partyId: PARTIES.customer, currency: USD, scale: 2, issueDate: "2026-03-01", lines: [{ ...line("Work", "2", 1000n), discountBps: 1000 }] }),
    );
    const post = (total: string) =>
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.invoices SET status = 'posted', grand_total = $2, posted_on = '2026-03-02', posted_entry_id = 'none' WHERE id = $1", [draft.id, total]));
    await expect(post("20")).rejects.toThrow(/does not match invoice lines/);
    // The right total gets past that check and stops at the next one.
    await expect(post("18")).rejects.toThrow(/Posting entry does not match/);
    for (const discount of [-1, 10_001]) {
      await expect(rawTx(test, ctx, (client) => client.query("UPDATE ozeno.invoice_lines SET discount_bps = $2 WHERE invoice_id = $1", [draft.id, discount]))).rejects.toThrow(/discount_bps/);
    }
  });

  it("refuses a posting whose grand_total does not match the lines", async () => {
    const ctx = await freshCompany(test);
    const draft = await draftCustomer(ctx, 27750n);
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawBalanced(
          client,
          ctx,
          "je-bad-total",
          "2026-03-02",
          "invoice",
          draft.id,
          { account: ACCOUNTS.ar, party: PARTIES.customer, debit: "277.50" },
          { account: ACCOUNTS.revenue, credit: "277.50" },
        );
        await client.query(
          `UPDATE ozeno.invoices SET status = 'posted', grand_total = 278.51, posted_on = '2026-03-02', posted_entry_id = 'je-bad-total'
            WHERE id = $1`,
          [draft.id],
        );
      }),
    ).rejects.toThrow(/does not match invoice lines/);
  });

  it("refuses a posting entry whose control amount differs from the invoice", async () => {
    const ctx = await freshCompany(test);
    const draft = await draftCustomer(ctx, 27750n);
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawBalanced(
          client,
          ctx,
          "je-short",
          "2026-03-02",
          "invoice",
          draft.id,
          { account: ACCOUNTS.ar, party: PARTIES.customer, debit: "270.00" },
          { account: ACCOUNTS.revenue, credit: "270.00" },
        );
        await client.query(
          `UPDATE ozeno.invoices SET status = 'posted', grand_total = 277.50, posted_on = '2026-03-02', posted_entry_id = 'je-short'
            WHERE id = $1`,
          [draft.id],
        );
      }),
    ).rejects.toThrow(/Posting entry does not match invoice/);
  });

  it("refuses a receivable line without a party", async () => {
    const ctx = await freshCompany(test);
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawEntry(client, ctx, "je-anon", "2026-03-02", "manual", "m-1");
        await rawLine(client, ctx, "je-anon", 1, { account: ACCOUNTS.ar, debit: "100.00" });
      }),
    ).rejects.toThrow(/requires a party/);
  });

  it("refuses a settlement that over-pays the invoice", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 27750n);
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawBalanced(
          client,
          ctx,
          "je-overpay",
          "2026-03-05",
          "payment",
          "p-over",
          { account: ACCOUNTS.cash, debit: "300.00" },
          { account: ACCOUNTS.ar, party: PARTIES.customer, credit: "300.00" },
        );
        await client.query(
          `INSERT INTO ozeno.settlements (tenant_id, company_id, invoice_id, entry_id, settled_on, amount)
           VALUES ($1, $2, $3, 'je-overpay', '2026-03-05', 300.00)`,
          [ctx.tenantId, ctx.companyId, invoice.id],
        );
      }),
    ).rejects.toThrow(/over-paid/);
  });

  it("refuses a settlement that does not match the control line it settles", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 27750n);
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawBalanced(
          client,
          ctx,
          "je-mismatch",
          "2026-03-05",
          "payment",
          "p-mm",
          { account: ACCOUNTS.cash, debit: "5.00" },
          { account: ACCOUNTS.ar, party: PARTIES.customer, credit: "5.00" },
        );
        await client.query(
          `INSERT INTO ozeno.settlements (tenant_id, company_id, invoice_id, entry_id, settled_on, amount)
           VALUES ($1, $2, $3, 'je-mismatch', '2026-03-05', 6.00)`,
          [ctx.tenantId, ctx.companyId, invoice.id],
        );
      }),
    ).rejects.toThrow(/moves .* on the control account but settles/);
  });

  it("refuses a settlement dated before the invoice was posted", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 27750n, "2026-03-02");
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawBalanced(
          client,
          ctx,
          "je-early",
          "2026-02-20",
          "payment",
          "p-early",
          { account: ACCOUNTS.cash, debit: "100.00" },
          { account: ACCOUNTS.ar, party: PARTIES.customer, credit: "100.00" },
        );
        await client.query(
          `INSERT INTO ozeno.settlements (tenant_id, company_id, invoice_id, entry_id, settled_on, amount)
           VALUES ($1, $2, $3, 'je-early', '2026-02-20', 100.00)`,
          [ctx.tenantId, ctx.companyId, invoice.id],
        );
      }),
    ).rejects.toThrow(/Invalid settlement of invoice/);
  });

  it("denies deleting or altering a settlement", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 27750n);
    await tx(test, ctx, (db) => applyPaymentCommand(db, ctx, { invoiceId: invoice.id, amount: usd(1000n), paymentDate: "2026-03-05", cashAccountId: ACCOUNTS.bank }));
    await expect(rawTx(test, ctx, (client) => client.query("DELETE FROM ozeno.settlements WHERE invoice_id = $1", [invoice.id]))).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.settlements SET amount = 1.00 WHERE invoice_id = $1", [invoice.id])),
    ).rejects.toThrow(/permission denied/);
    expect((await tx(test, ctx, (db) => loadInvoice(db, ctx, invoice.id)))?.amountPaid.minorUnits).toBe(1000n);
  });

  it("refuses reversing a posted invoice entry while the invoice stays posted", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 27750n);
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawEntry(client, ctx, "je-rev-post", "2026-03-05", "invoice", invoice.id, invoice.postedEntryId);
        await rawLine(client, ctx, "je-rev-post", 1, { account: ACCOUNTS.ar, party: PARTIES.customer, credit: "277.50" });
        await rawLine(client, ctx, "je-rev-post", 2, { account: ACCOUNTS.revenue, debit: "277.50" });
      }),
    ).rejects.toThrow(/was reversed but its invoice, settlement or bank line was not/);
  });

  it("refuses reversing a settled payment entry while its settlement is active", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 27750n);
    await tx(test, ctx, (db) => applyPaymentCommand(db, ctx, { invoiceId: invoice.id, amount: usd(1000n), paymentDate: "2026-03-05", cashAccountId: ACCOUNTS.bank }));
    const paid = await tx(test, ctx, (db) => loadInvoice(db, ctx, invoice.id));
    const paymentEntry = paid!.settlements![0]!.entryId;
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawEntry(client, ctx, "je-rev-pay", "2026-03-06", "payment", "p-x", paymentEntry);
        await rawLine(client, ctx, "je-rev-pay", 1, { account: ACCOUNTS.bank, credit: "10.00" });
        await rawLine(client, ctx, "je-rev-pay", 2, { account: ACCOUNTS.ar, party: PARTIES.customer, debit: "10.00" });
      }),
    ).rejects.toThrow(/was reversed but its invoice, settlement or bank line was not/);
  });

  it("refuses reversing a reconciled entry while its bank line stays linked", async () => {
    const ctx = await freshCompany(test);
    const imported = await tx(test, ctx, (db) =>
      importBankStatementCommand(db, ctx, {
        statementId: "stmt-rev",
        bankAccountId: ACCOUNTS.bank,
        currency: USD,
        scale: 2,
        openingBalance: usd(10000n),
        closingBalance: usd(7500n),
        lines: [{ txDate: "2026-03-05", amount: usd(-2500n), reference: "FEE", counterparty: "Bank" }],
      }),
    );
    const direct = await tx(test, ctx, (db) =>
      reconcileDirectCommand(db, ctx, { bankLineId: imported.lines[0]!.id, counterpartAccountId: ACCOUNTS.expense }),
    );
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawEntry(client, ctx, "je-rev-bank", "2026-03-06", "bank_line", "x", direct.line.reconciledEntryId);
        await rawLine(client, ctx, "je-rev-bank", 1, { account: ACCOUNTS.bank, debit: "25.00" });
        await rawLine(client, ctx, "je-rev-bank", 2, { account: ACCOUNTS.expense, credit: "25.00" });
      }),
    ).rejects.toThrow(/was reversed but its invoice, settlement or bank line was not/);
  });

  it("refuses voiding an invoice that still has an active settlement", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 27750n);
    await tx(test, ctx, (db) => applyPaymentCommand(db, ctx, { invoiceId: invoice.id, amount: usd(1000n), paymentDate: "2026-03-05", cashAccountId: ACCOUNTS.bank }));
    await expect(
      rawTx(test, ctx, async (client) => {
        await rawEntry(client, ctx, "je-void-raw", "2026-03-06", "invoice", invoice.id, invoice.postedEntryId);
        await rawLine(client, ctx, "je-void-raw", 1, { account: ACCOUNTS.revenue, debit: "277.50" });
        await rawLine(client, ctx, "je-void-raw", 2, { account: ACCOUNTS.ar, party: PARTIES.customer, credit: "277.50" });
        await client.query(
          "UPDATE ozeno.invoices SET status = 'voided', voided_on = '2026-03-06', reversal_entry_id = 'je-void-raw' WHERE id = $1",
          [invoice.id],
        );
      }),
    ).rejects.toThrow(/Invalid void of invoice/);
  });

  it("I-VOID-03: refuses a void dated before a payment was reversed", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 27750n);
    await tx(test, ctx, (db) => applyPaymentCommand(db, ctx, { invoiceId: invoice.id, paymentId: "pay-raw", amount: usd(1000n), paymentDate: "2026-03-05", cashAccountId: ACCOUNTS.bank }));
    await tx(test, ctx, (db) => reversePaymentCommand(db, ctx, { paymentId: "pay-raw", reversalDate: "2026-03-20" }));
    const voidOn = (date: string) =>
      rawTx(test, ctx, async (client) => {
        await rawEntry(client, ctx, "je-void-raw", date, "invoice", invoice.id, invoice.postedEntryId);
        await rawLine(client, ctx, "je-void-raw", 1, { account: ACCOUNTS.revenue, debit: "277.50" });
        await rawLine(client, ctx, "je-void-raw", 2, { account: ACCOUNTS.ar, party: PARTIES.customer, credit: "277.50" });
        await client.query(
          "UPDATE ozeno.invoices SET status = 'voided', voided_on = $2, reversal_entry_id = 'je-void-raw' WHERE id = $1",
          [invoice.id, date],
        );
      });
    await expect(voidOn("2026-03-19")).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/cannot be voided before its payment was reversed/) as unknown });
    await voidOn("2026-03-20");
    expect((await tx(test, ctx, (db) => loadInvoice(db, ctx, invoice.id)))?.status).toBe("voided");
  });

  it("refuses altering a bank line's amount, linking it to an entry that moves another amount, and unlinking without reversing", async () => {
    const ctx = await freshCompany(test);
    const imported = await tx(test, ctx, (db) =>
      importBankStatementCommand(db, ctx, {
        statementId: "stmt-guard-2",
        bankAccountId: ACCOUNTS.bank,
        currency: USD,
        scale: 2,
        openingBalance: usd(0n),
        closingBalance: usd(3000n),
        lines: [
          { txDate: "2026-03-10", amount: usd(2000n), reference: "A", counterparty: "X" },
          { txDate: "2026-03-11", amount: usd(1000n), reference: "B", counterparty: "Y" },
        ],
      }),
    );
    const [first, second] = imported.lines.map((l) => l.id);
    const secondDirect = await tx(test, ctx, (db) => reconcileDirectCommand(db, ctx, { bankLineId: second!, counterpartAccountId: ACCOUNTS.expense }));

    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.bank_statement_lines SET amount = 1.00 WHERE id = $1", [first]),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      rawTx(test, ctx, (client) =>
        client.query("UPDATE ozeno.bank_statement_lines SET reconciled_entry_id = $1 WHERE id = $2", [secondDirect.line.reconciledEntryId, first]),
      ),
    ).rejects.toThrow(/Entry moves/);

    const direct = await tx(test, ctx, (db) => reconcileDirectCommand(db, ctx, { bankLineId: first!, counterpartAccountId: ACCOUNTS.expense }));
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.bank_statement_lines SET reconciled_entry_id = NULL WHERE id = $1", [first])),
    ).rejects.toThrow(/requires reversing the entry first/);
    expect(await tx(test, ctx, (db) => loadBankLine(db, ctx, first!))).toEqual(direct.line);
  });

  it("hides another company's invoices from raw reads", async () => {
    const owner = await freshCompany(test);
    const invoice = await postedCustomer(owner, 27750n);
    const other = await freshCompany(test);
    const seen = await rawTx(test, other, async (client) => {
      const result = await client.query("SELECT id FROM ozeno.invoices WHERE id = $1", [invoice.id]);
      return result.rowCount;
    });
    expect(seen).toBe(0);
  });
});

describe("I-VOID-02: a document is voided on or after its latest payment reversal", () => {
  async function expectVoidFrom(ctx: SecurityContext, invoiceId: string, dayBefore: string, sameDay: string): Promise<void> {
    const state = async () => ({
      invoice: await tx(test, ctx, (db) => loadInvoice(db, ctx, invoiceId)),
      audit: await tx(test, ctx, (db) => loadAuditChain(db, ctx)),
      entries: await rawTx(test, ctx, async (client) => (await client.query<{ id: string }>("SELECT id FROM ozeno.journal_entries ORDER BY id")).rows),
    });
    const before = await state();
    const early = tx(test, ctx, (db) => voidInvoiceCommand(db, ctx, { invoiceId, reversalDate: dayBefore }));
    await expect(early).rejects.toThrow(new InvalidInvoiceError(`Its payment was reversed on ${sameDay}, so it cannot be voided on ${dayBefore}`));
    expect(await state()).toEqual(before);
    const voided = await tx(test, ctx, (db) => voidInvoiceCommand(db, ctx, { invoiceId, reversalDate: sameDay }));
    expect(voided).toMatchObject({ status: "voided", voidedOn: sameDay });
  }

  it("with two payments, the later reversal entered first", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 10000n);
    for (const paymentId of ["pay-1", "pay-2"]) {
      await tx(test, ctx, (db) => applyPaymentCommand(db, ctx, { invoiceId: invoice.id, paymentId, amount: usd(2500n), paymentDate: "2026-03-05", cashAccountId: ACCOUNTS.bank }));
    }
    await tx(test, ctx, (db) => reversePaymentCommand(db, ctx, { paymentId: "pay-1", reversalDate: "2026-03-20" }));
    await tx(test, ctx, (db) => reversePaymentCommand(db, ctx, { paymentId: "pay-2", reversalDate: "2026-03-10" }));
    await expectVoidFrom(ctx, invoice.id, "2026-03-19", "2026-03-20");
  });

  it("with a bill that was paid through a matched bank line", async () => {
    const ctx = await freshCompany(test);
    const draft = await tx(test, ctx, (db) =>
      createDraftInvoice(db, ctx, { direction: "vendor_bill", partyId: PARTIES.vendor, currency: USD, scale: 2, issueDate: "2026-03-01", lines: [line("Rent", "1", 10000n)] }),
    );
    await tx(test, ctx, (db) => postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: "2026-03-02" }));
    const imported = await tx(test, ctx, (db) =>
      importBankStatementCommand(db, ctx, {
        statementId: "stmt-void",
        bankAccountId: ACCOUNTS.bank,
        currency: USD,
        scale: 2,
        openingBalance: usd(10000n),
        closingBalance: usd(0n),
        lines: [{ txDate: "2026-03-05", amount: usd(-10000n), reference: "RENT", counterparty: "Vendor One" }],
      }),
    );
    const bankLineId = imported.lines[0]!.id;
    await tx(test, ctx, (db) => reconcileToInvoicesCommand(db, ctx, { bankLineId, allocations: [{ invoiceId: draft.id, amount: usd(10000n) }] }));
    await tx(test, ctx, (db) => unreconcileCommand(db, ctx, { bankLineId, reversalDate: "2026-03-20" }));
    await expectVoidFrom(ctx, draft.id, "2026-03-19", "2026-03-20");
  });

  it("with a foreign invoice", async () => {
    const ctx = await freshCompany(test);
    const draft = await tx(test, ctx, (db) =>
      createDraftInvoice(db, ctx, { direction: "customer_invoice", partyId: PARTIES.otherCustomer, currency: EUR, scale: 2, issueDate: "2026-02-10", lines: [line("Export licence", "1", 100000n, 0, EUR)] }),
    );
    await tx(test, ctx, (db) => postForeignInvoiceCommand(db, ctx, { invoiceId: draft.id, bookingRateId: "eur-usd-feb" }));
    const settled = await tx(test, ctx, (db) =>
      settleForeignInvoiceCommand(db, ctx, { invoiceId: draft.id, amount: eur(40000n), rateId: "eur-usd-mar", settlementDate: "2026-03-10", cashAccountId: ACCOUNTS.bank }),
    );
    await tx(test, ctx, (db) => reverseForeignSettlementCommand(db, ctx, { invoiceId: draft.id, entryId: settled.settlement.entryId, reversalDate: "2026-03-20" }));
    await expectVoidFrom(ctx, draft.id, "2026-03-19", "2026-03-20");
  });
});

describe("failed commands and concurrency", () => {
  it("a command that fails after posting leaves no entry, no settlement and no number gap", async () => {
    const ctx = await freshCompany(test);
    const draft = await draftCustomer(ctx, 27750n);
    const auditBefore = await auditCount(ctx);
    await expect(
      tx(test, ctx, async (db) => {
        await postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: "2026-03-02" });
        throw new Error("boom after posting");
      }),
    ).rejects.toThrow(/boom after posting/);
    expect(await auditCount(ctx)).toBe(auditBefore);
    expect((await tx(test, ctx, (db) => loadInvoice(db, ctx, draft.id)))?.status).toBe("draft");
    expect(await rawNumber(ctx, draft.id)).toBeNull();

    const posted = await tx(test, ctx, (db) => postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: "2026-03-02" }));
    expect(posted.status).toBe("posted");
    expect(await rawNumber(ctx, draft.id)).toBe("1");
  });

  it("ten concurrent payments against one invoice cannot over-pay it", async () => {
    const ctx = await freshCompany(test);
    const invoice = await postedCustomer(ctx, 10000n);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        tx(test, ctx, (db) => applyPaymentCommand(db, ctx, { invoiceId: invoice.id, amount: usd(3000n), paymentDate: "2026-03-05", cashAccountId: ACCOUNTS.bank })),
      ),
    );
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(3);
    for (const failure of rejected) {
      expect(failure.reason).toBeInstanceOf(OverpaymentError);
    }
    const loaded = await tx(test, ctx, (db) => loadInvoice(db, ctx, invoice.id));
    expect(loaded?.amountPaid.minorUnits).toBe(9000n);
    expect(loaded?.settlements).toHaveLength(3);
  });
});

type StepKind = "create" | "pay" | "settleForeign" | "reverseForeign" | "importBank" | "reconcile" | "unreconcile" | "void";

interface Step {
  readonly kind: StepKind;
  readonly pick: number;
  readonly offset: number;
  readonly pct: number;
  readonly flag: boolean;
  readonly sign: boolean;
}

const stepArb: fc.Arbitrary<Step> = fc.record({
  kind: fc.constantFrom<StepKind>("create", "pay", "settleForeign", "reverseForeign", "importBank", "reconcile", "unreconcile", "void"),
  pick: fc.nat({ max: 1000 }),
  offset: fc.integer({ min: 0, max: 60 }),
  pct: fc.integer({ min: 1, max: 100 }),
  flag: fc.boolean(),
  sign: fc.boolean(),
});

const YEAR_START = "2026-02-01";
const YEAR_END = "2026-12-31";
const clampYear = (date: string): string => (date > YEAR_END ? YEAR_END : date);
const latest = (...dates: readonly string[]): string => [...dates].sort()[dates.length - 1]!;
const pickOf = <T,>(items: readonly T[], pick: number): T | undefined => (items.length === 0 ? undefined : items[pick % items.length]);
const remainingOf = (invoice: Invoice): bigint =>
  computeGrand(invoice) - invoice.amountPaid.minorUnits;

function computeGrand(invoice: Invoice): bigint {
  return invoice.lines.reduce((acc, l) => acc + l.unitPrice.minorUnits, 0n);
}

const isOpenStatus = (invoice: Invoice): boolean => invoice.status === "posted" || invoice.status === "partially_paid";

function decimalToMinor(text: string, scale: number): bigint {
  const negative = text.startsWith("-");
  const digits = negative ? text.slice(1) : text;
  const [whole = "0", fraction = ""] = digits.split(".");
  const kept = fraction.slice(0, scale).padEnd(scale, "0");
  const magnitude = BigInt(whole) * 10n ** BigInt(scale) + (scale === 0 ? 0n : BigInt(kept));
  return negative ? -magnitude : magnitude;
}

const nonZero = (totals: Record<string, bigint>): Record<string, bigint> =>
  Object.fromEntries(Object.entries(totals).filter(([, value]) => value !== 0n));

const executed = new Map<StepKind, number>();

async function performStep(ctx: SecurityContext, step: Step): Promise<void> {
  const knownIds = [...createdInvoiceIds];
  const invoices = await tx(test, ctx, (db) => loadInvoices(db, ctx, knownIds));
  const offsetDate = (base: string, extra: number) => clampYear(addDays(base, extra));
  switch (step.kind) {
    case "create": {
      const foreign = step.flag;
      const customer = step.sign;
      const direction: DocumentDirection = customer ? "customer_invoice" : "vendor_bill";
      const partyId = customer ? (step.pick % 2 === 0 ? PARTIES.customer : PARTIES.otherCustomer) : PARTIES.vendor;
      const issueDate = offsetDate(YEAR_START, step.offset + (step.pick % 40));
      const currency = foreign ? EUR : USD;
      const amount = BigInt(1000 + ((step.pick * 137) % 150000));
      const draft = await tx(test, ctx, (db) =>
        createDraftInvoice(db, ctx, {
          direction,
          partyId,
          currency,
          scale: 2,
          issueDate,
          lines: [{ description: "Work", quantity: "1", unitPrice: createMoney(amount, currency, 2), taxRateBps: 0, revenueOrExpenseAccountId: ACCOUNTS.revenue }],
        }),
      );
      createdInvoiceIds.push(draft.id);
      if (foreign) {
        await tx(test, ctx, (db) => postForeignInvoiceCommand(db, ctx, { invoiceId: draft.id, bookingRateId: "eur-usd-feb" }));
      } else {
        await tx(test, ctx, (db) => postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: issueDate }));
      }
      return;
    }
    case "pay": {
      const target = pickOf(invoices.filter((i) => i.currency === USD && isOpenStatus(i) && remainingOf(i) > 0n), step.pick);
      if (target === undefined) return;
      const amount = (remainingOf(target) * BigInt(step.pct)) / 100n || 1n;
      const date = latest(target.postedOn ?? target.issueDate, offsetDate(YEAR_START, step.offset));
      await tx(test, ctx, (db) =>
        applyPaymentCommand(db, ctx, { invoiceId: target.id, amount: usd(amount), paymentDate: date, cashAccountId: ACCOUNTS.bank }),
      );
      return;
    }
    case "settleForeign": {
      const target = pickOf(invoices.filter((i) => i.currency === EUR && isOpenStatus(i) && remainingOf(i) > 0n), step.pick);
      if (target === undefined) return;
      const amount = (remainingOf(target) * BigInt(step.pct)) / 100n || 1n;
      const date = latest(target.postedOn ?? target.issueDate, offsetDate(YEAR_START, step.offset));
      await tx(test, ctx, (db) =>
        settleForeignInvoiceCommand(db, ctx, {
          invoiceId: target.id,
          amount: eur(amount),
          rateId: "eur-usd-mar",
          settlementDate: date,
          cashAccountId: ACCOUNTS.bank,
        }),
      );
      return;
    }
    case "reverseForeign": {
      const choices = invoices.flatMap((i) =>
        i.currency === EUR ? (i.settlements ?? []).filter((s) => s.reversedOn === undefined).map((s) => ({ invoice: i, entryId: s.entryId, date: s.date })) : [],
      );
      const choice = pickOf(choices, step.pick);
      if (choice === undefined) return;
      await tx(test, ctx, (db) =>
        reverseForeignSettlementCommand(db, ctx, {
          invoiceId: choice.invoice.id,
          entryId: choice.entryId,
          reversalDate: latest(choice.date, offsetDate(YEAR_START, step.offset)),
        }),
      );
      return;
    }
    case "importBank": {
      const amount = BigInt(1000 + ((step.pick * 211) % 120000));
      const signed = step.sign ? amount : -amount;
      const txDate = offsetDate(YEAR_START, step.offset + (step.pick % 30));
      bankCounter += 1;
      await tx(test, ctx, (db) =>
        importBankStatementCommand(db, ctx, {
          statementId: `stmt-${bankCounter}`,
          bankAccountId: ACCOUNTS.bank,
          currency: USD,
          scale: 2,
          openingBalance: usd(0n),
          closingBalance: usd(signed),
          lines: [{ txDate, amount: usd(signed), reference: `REF-${bankCounter}`, counterparty: `Counterparty ${bankCounter}` }],
        }),
      );
      return;
    }
    case "reconcile": {
      const lines = await tx(test, ctx, (db) => loadBankLines(db, ctx, ACCOUNTS.bank));
      const line = pickOf(lines.filter((l) => l.status === "unmatched"), step.pick);
      if (line === undefined) return;
      const inflow = line.amount.minorUnits > 0n;
      const magnitude = inflow ? line.amount.minorUnits : -line.amount.minorUnits;
      if (!step.flag) {
        await tx(test, ctx, (db) => reconcileDirectCommand(db, ctx, { bankLineId: line.id, counterpartAccountId: ACCOUNTS.expense }));
        return;
      }
      const target = pickOf(
        invoices.filter(
          (i) =>
            i.currency === USD &&
            isOpenStatus(i) &&
            (i.direction === "customer_invoice") === inflow &&
            remainingOf(i) >= magnitude &&
            (i.postedOn ?? i.issueDate) <= line.txDate,
        ),
        step.pick,
      );
      if (target === undefined) return;
      await tx(test, ctx, (db) =>
        reconcileToInvoicesCommand(db, ctx, { bankLineId: line.id, allocations: [{ invoiceId: target.id, amount: usd(magnitude) }] }),
      );
      return;
    }
    case "unreconcile": {
      const lines = await tx(test, ctx, (db) => loadBankLines(db, ctx, ACCOUNTS.bank));
      const line = pickOf(lines.filter((l) => l.status === "reconciled"), step.pick);
      if (line === undefined) return;
      await tx(test, ctx, (db) =>
        unreconcileCommand(db, ctx, { bankLineId: line.id, reversalDate: latest(line.txDate, offsetDate(YEAR_START, step.offset)) }),
      );
      return;
    }
    case "void": {
      const target = pickOf(
        invoices.filter((i) => i.status === "posted" && i.amountPaid.minorUnits === 0n),
        step.pick,
      );
      if (target === undefined) return;
      await tx(test, ctx, (db) =>
        voidInvoiceCommand(db, ctx, {
          invoiceId: target.id,
          reversalDate: latest(target.postedOn ?? target.issueDate, offsetDate(YEAR_START, step.offset)),
        }),
      );
      return;
    }
  }
}

// Per-run state for the property (reset in each run).
let createdInvoiceIds: string[] = [];
let bankCounter = 0;

async function checkLedgerMatchesOpenItems(ctx: SecurityContext, dates: readonly string[]): Promise<void> {
  const invoices = await tx(test, ctx, (db) => loadInvoices(db, ctx, createdInvoiceIds));
  const totals = await rawTx(test, ctx, async (client) => {
    const trial = await client.query<{ debit: string; credit: string }>(
      "SELECT coalesce(sum(debit), 0)::text AS debit, coalesce(sum(credit), 0)::text AS credit FROM ozeno.journal_lines WHERE company_id = $1",
      [ctx.companyId],
    );
    expect(decimalToMinor(trial.rows[0]!.debit, 2)).toBe(decimalToMinor(trial.rows[0]!.credit, 2));
    return trial.rows[0]!;
  });
  expect(totals).toBeDefined();

  for (const date of dates) {
    const ledger = await rawTx(test, ctx, async (client) => {
      const result = await client.query<{ party_id: string; currency: string; total: string }>(
        `SELECT l.party_id, l.currency, sum(l.amount_currency)::text AS total
           FROM ozeno.journal_lines l
           JOIN ozeno.journal_entries e
             ON e.tenant_id = l.tenant_id AND e.company_id = l.company_id AND e.id = l.entry_id
          WHERE l.company_id = $1 AND e.entry_date <= $2
            AND l.account_id IN (SELECT ar_account_id FROM ozeno.posting_settings WHERE company_id = $1
                                 UNION SELECT ap_account_id FROM ozeno.posting_settings WHERE company_id = $1)
          GROUP BY l.party_id, l.currency`,
        [ctx.companyId, date],
      );
      return Object.fromEntries(result.rows.map((row) => [`${row.party_id}|${row.currency}`, decimalToMinor(row.total, 2)]));
    });

    const expected: Record<string, bigint> = {};
    for (const invoice of invoices) {
      const sign = invoice.direction === "customer_invoice" ? 1n : -1n;
      const key = `${invoice.partyId}|${invoice.currency}`;
      expected[key] = (expected[key] ?? 0n) + sign * openAmountAsOf(invoice, date).minorUnits;
    }
    expect(nonZero(ledger)).toEqual(nonZero(expected));
  }
  const chain = await tx(test, ctx, (db) => loadAuditChain(db, ctx));
  expect(verifyAuditChain(chain)).toBe(true);
}

describe("I-FND-03: random command sequences keep the ledger and open items in step", () => {
  it("as-of open items equal the AR/AP ledger per party and currency on random dates; trial balance balances (25 runs)", async () => {
    const dateArb = fc.date({ min: new Date("2026-01-15T00:00:00.000Z"), max: new Date("2026-12-31T00:00:00.000Z") }).map((d) => d.toISOString().slice(0, 10));
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 14 }),
        fc.array(dateArb, { minLength: 1, maxLength: 3 }),
        async (steps, dates) => {
          const ctx = await freshCompany(test);
          createdInvoiceIds = [];
          bankCounter = 0;
          for (const step of steps) {
            try {
              await performStep(ctx, step);
              executed.set(step.kind, (executed.get(step.kind) ?? 0) + 1);
            } catch (error) {
              if (!isExpectedDomainError(error)) {
                throw error;
              }
            }
          }
          await checkLedgerMatchesOpenItems(ctx, [...dates, YEAR_END]);
        },
      ),
      { numRuns: 25 },
    );
  }, 300_000);
});

it("the property reaches every command kind (guards against a vacuous generator)", () => {
  const kinds: readonly StepKind[] = ["create", "pay", "settleForeign", "reverseForeign", "importBank", "reconcile", "unreconcile", "void"];
  for (const kind of kinds) {
    expect(executed.get(kind) ?? 0, kind).toBeGreaterThan(0);
  }
});

function isExpectedDomainError(error: unknown): boolean {
  return [
    OverpaymentError,
    InvalidInvoiceStateError,
    InvalidInvoiceError,
    PeriodClosedError,
    AlreadyReconciledError,
    ReconciliationMismatchError,
    BankStatementError,
    FxSettlementError,
    FxRateError,
    CurrencyMismatchError,
    InvalidMoneyError,
    SubledgerError,
  ].some((errorClass) => error instanceof errorClass);
}

describe("booking data, FX figures and posting settings are enforced", () => {
  const settingsInput = {
    arAccountId: ACCOUNTS.ar,
    apAccountId: ACCOUNTS.ap,
    taxPayableAccountId: ACCOUNTS.taxPayable,
    taxReceivableAccountId: ACCOUNTS.taxReceivable,
    fxGainAccountId: ACCOUNTS.fxGain,
    fxLossAccountId: ACCOUNTS.fxLoss,
  };

  it("lets tax and FX accounts change but keeps the control accounts", async () => {
    const ctx = await freshCompany(test);
    await tx(test, ctx, (db) => savePostingSettings(db, ctx, { ...settingsInput, fxLossAccountId: ACCOUNTS.expense }));
    await expect(
      tx(test, ctx, (db) => savePostingSettings(db, ctx, { ...settingsInput, arAccountId: ACCOUNTS.cash })),
    ).rejects.toThrow(ControlAccountLockedError);
    await expect(
      rawTx(test, ctx, (c) => c.query("UPDATE ozeno.posting_settings SET ar_account_id = $1", [ACCOUNTS.cash])),
    ).rejects.toThrow(/permission denied/);
  });

  it("refuses to post a functional invoice that carries booking data", async () => {
    const ctx = await freshCompany(test);
    const draft = await draftCustomer(ctx, 5000n);
    await rawTx(test, ctx, (c) => c.query("UPDATE ozeno.invoices SET functional_total = 999 WHERE id = $1", [draft.id]));
    await expect(
      tx(test, ctx, (db) => postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: "2026-03-02" })),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/carries booking data/) as string } });
  });

  // EUR 400.00 of an invoice booked at 1.1 (carrying 440.00), received at 1.2 (cash 480.00).
  const forge = async (gainAccountId: string, figures: { cash: bigint; realized: string; carrying: string }) => {
    const ctx = await freshCompany(test);
    const draft = await tx(test, ctx, (db) =>
      createDraftInvoice(db, ctx, {
        direction: "customer_invoice",
        partyId: PARTIES.customer,
        currency: EUR,
        scale: 2,
        issueDate: "2026-02-10",
        lines: [line("Licence", "1", 100000n, 0, EUR)],
      }),
    );
    await tx(test, ctx, (db) => postForeignInvoiceCommand(db, ctx, { invoiceId: draft.id, bookingRateId: "eur-usd-feb" }));
    return tx(test, ctx, async (db) => {
      const gain = figures.cash - 44000n;
      const entry = await postEntry(db, ctx, {
        entryDate: "2026-03-10",
        sourceType: "settlement",
        sourceId: draft.id,
        lines: [
          { accountId: ACCOUNTS.bank, debit: usd(figures.cash), credit: usd(0n) },
          {
            accountId: ACCOUNTS.ar,
            partyId: PARTIES.customer,
            debit: usd(0n),
            credit: usd(44000n),
            foreign: { amount: eur(40000n), rate: "1.1" },
          },
          ...(gain > 0n ? [{ accountId: gainAccountId, debit: usd(0n), credit: usd(gain) }] : []),
        ],
      });
      await db.insert(settlements).values({
        tenantId: ctx.tenantId,
        companyId: ctx.companyId,
        invoiceId: draft.id,
        entryId: entry.id,
        settledOn: "2026-03-10",
        amount: "400",
        rate: "1.2",
        carryingValue: figures.carrying,
        cashFunctional: (Number(figures.cash) / 100).toFixed(2),
        realizedFx: figures.realized,
      });
    });
  };

  it("accepts FX figures that match the entry", async () => {
    await forge(ACCOUNTS.fxGain, { cash: 48000n, realized: "40", carrying: "440" });
  });

  it("refuses FX figures the ledger does not carry", async () => {
    await expect(forge(ACCOUNTS.fxGain, { cash: 48000n, realized: "123", carrying: "440" })).rejects.toThrow(/inconsistent FX/);
    await expect(forge(ACCOUNTS.revenue, { cash: 48000n, realized: "40", carrying: "440" })).rejects.toThrow(/settlements say/);
    await expect(forge(ACCOUNTS.fxGain, { cash: 48000n, realized: "50", carrying: "430" })).rejects.toThrow(/settlements say/);
  });
});

it("I-DISC-05: an invoice from before the discount column keeps its line and total, and can be paid or voided", async () => {
  const old = await createTestDatabase();
  try {
    const ctx = await freshCompany(old);
    const posted: Invoice[] = [];
    for (const amount of [16_200n, 5_000n]) {
      posted.push(
        await tx(old, ctx, async (db) => {
          const draft = await createDraftInvoice(db, ctx, { direction: "customer_invoice", partyId: PARTIES.customer, currency: USD, scale: 2, issueDate: "2026-03-01", lines: [line("Work", "1", amount, 1100)] });
          return postInvoiceCommand(db, ctx, { invoiceId: draft.id, postingDate: "2026-03-02" });
        }),
      );
    }
    // Back to the schema before 0015: no column, and the function as 0002 made it.
    const dir = new URL("../../../../packages/kernel/migrations/", import.meta.url);
    const before = /CREATE FUNCTION ozeno\.guard_invoice\(\)[\s\S]*?\n\$\$;/.exec(await readFile(new URL("0002_subledger.sql", dir), "utf8"))?.[0];
    expect(before).toBeDefined();
    await old.owner.query("ALTER TABLE ozeno.invoice_lines DROP COLUMN discount_bps");
    await old.owner.query(before!.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION"));
    const rows = async () => (await old.owner.query<{ row: Record<string, unknown> }>("SELECT to_jsonb(l) AS row FROM ozeno.invoice_lines l ORDER BY invoice_id")).rows.map(({ row }) => row);
    const lines = await rows();

    await old.owner.query(await readFile(new URL("0015_invoice_discount.sql", dir), "utf8"));
    expect(await rows()).toEqual(lines.map((row) => ({ ...row, discount_bps: 0 })));
    const [first, second] = posted as [Invoice, Invoice];
    expect(await tx(old, ctx, (db) => loadInvoice(db, ctx, first.id))).toEqual(first);
    const paid = await tx(old, ctx, (db) => applyPaymentCommand(db, ctx, { invoiceId: first.id, paymentId: "pay-old", amount: usd(17_982n), paymentDate: "2026-03-10", cashAccountId: ACCOUNTS.cash }));
    expect(paid.status).toBe("paid");
    const voided = await tx(old, ctx, (db) => voidInvoiceCommand(db, ctx, { invoiceId: second.id, reversalDate: "2026-03-10" }));
    expect(voided.status).toBe("voided");
  } finally {
    await disposeTestDatabase(old);
  }
}, 120_000);
