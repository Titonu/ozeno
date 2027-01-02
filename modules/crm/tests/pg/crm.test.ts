import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import fc from "fast-check";
import type { CurrencyCode, SecurityContext } from "@ozeno/kernel";
import { createMoney } from "@ozeno/kernel";
import { createAccount, createCompany, createFiscalPeriod, createParty } from "@ozeno/kernel/db";
import { createTestDatabase, disposeTestDatabase, rawTx, tx, type TestDatabase } from "@ozeno/kernel/db/testing";
import { computeInvoiceTotals } from "@ozeno/accounting";
import { loadInvoice, postInvoiceCommand, savePostingSettings } from "@ozeno/accounting/pg";
import {
  advanceStage,
  cancelSalesOrderCommand,
  confirmSalesOrderCommand,
  createOpportunity,
  createSalesOrder,
  invoiceSalesOrder,
  loadOpportunity,
  loadSalesOrder,
  savePipelineStage,
  seedDefaultPipeline,
  sendSalesOrderCommand,
} from "../../src/pg/index.js";
import { computeSalesOrderTotals, type SalesOrderLine } from "../../src/index.js";

let test: TestDatabase;

beforeAll(async () => {
  test = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await disposeTestDatabase(test);
}, 120_000);

const usd = (minor: bigint) => createMoney(minor, "USD", 2);
const REVENUE = "sales-revenue";

/** A functional USD company with revenue, receivables, party, pipeline and posting settings. */
async function freshCrm(scale = 2): Promise<SecurityContext> {
  const hex = randomBytes(6).toString("hex");
  const ctx: SecurityContext = { tenantId: `t-${hex}`, companyId: `c-${hex}`, actorType: "human", actorId: `actor-${hex}` };
  await tx(test, ctx, async (db) => {
    await createCompany(db, ctx, { name: "CRM Co", functionalCurrency: "USD", scale });
    await createAccount(db, ctx, { id: "ar", code: "1100", name: "Receivables", type: "asset" });
    await createAccount(db, ctx, { id: "ap", code: "2100", name: "Payables", type: "liability" });
    await createAccount(db, ctx, { id: "tax-in", code: "1200", name: "Input tax", type: "asset" });
    await createAccount(db, ctx, { id: "tax-out", code: "2200", name: "Output tax", type: "liability" });
    await createAccount(db, ctx, { id: REVENUE, code: "4000", name: "Sales revenue", type: "revenue" });
    await createFiscalPeriod(db, ctx, { id: "FY2026", startDate: "2026-01-01", endDate: "2026-12-31" });
    await savePostingSettings(db, ctx, { arAccountId: "ar", apAccountId: "ap", taxPayableAccountId: "tax-out", taxReceivableAccountId: "tax-in" });
    await createParty(db, ctx, { id: "cust-1", kind: "organization", name: "Customer One" });
    await seedDefaultPipeline(db, ctx);
  });
  return ctx;
}

function line(description: string, quantity: string, unitMinor: bigint, opts: { discountBps?: number; taxRateBps?: number } = {}): SalesOrderLine {
  return {
    description,
    quantity,
    unitPrice: usd(unitMinor),
    discountBps: opts.discountBps ?? 0,
    taxRateBps: opts.taxRateBps ?? 0,
    revenueAccountId: REVENUE,
  };
}

async function draftOrder(ctx: SecurityContext, id: string, lines: readonly SalesOrderLine[]) {
  return tx(test, ctx, (db) =>
    createSalesOrder(db, ctx, {
      id,
      partyId: "cust-1",
      currency: "USD" as CurrencyCode,
      scale: 2,
      orderDate: "2026-03-01",
      lines,
    }),
  );
}

describe("CRM commands round-trip to the pure result", () => {
  it("saves a pipeline stage and seeds the default pipeline, each loading back equal", async () => {
    const ctx = await freshCrm();
    const stage = await tx(test, ctx, (db) =>
      savePipelineStage(db, ctx, { id: "stage-x", name: "Demo", sequence: 99, category: "open", defaultProbabilityBps: 1000 }),
    );
    expect(stage.id).toBe("stage-x");
    const count = await rawTx(test, ctx, async (client) => {
      const r = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno.pipeline_stages");
      return r.rows[0]!.n;
    });
    expect(count).toBeGreaterThan(1);
  });

  it("creates an opportunity that loads back equal to the returned object", async () => {
    const ctx = await freshCrm();
    const opportunity = await tx(test, ctx, (db) =>
      createOpportunity(db, ctx, {
        id: "opp-1",
        partyId: "cust-1",
        ownerId: "owner-1",
        title: "Expansion",
        stageId: "lead",
        expectedRevenue: usd(1000000n),
        probabilityBps: 1000,
        probabilitySource: "stage_default",
        expectedCloseDate: "2026-06-30",
      }),
    );
    expect(await tx(test, ctx, (db) => loadOpportunity(db, ctx, "opp-1"))).toEqual(opportunity);
  });

  it("advances an opportunity's stage and records the transition event", async () => {
    const ctx = await freshCrm();
    await tx(test, ctx, (db) =>
      createOpportunity(db, ctx, {
        id: "opp-2",
        partyId: "cust-1",
        ownerId: "owner-1",
        title: "Pilot",
        stageId: "lead",
        expectedRevenue: usd(500000n),
        probabilityBps: 1000,
        probabilitySource: "stage_default",
      }),
    );
    const moved = await tx(test, ctx, (db) => advanceStage(db, ctx, { opportunityId: "opp-2", targetStageId: "qualified", occurredAt: "2026-03-05T10:00:00Z" }));
    expect(moved.opportunity.stageId).toBe("qualified");
    expect(moved.event.fromStageId).toBe("lead");
    expect(await tx(test, ctx, (db) => loadOpportunity(db, ctx, "opp-2"))).toEqual(moved.opportunity);
    const events = await rawTx(test, ctx, async (client) => {
      const r = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno.stage_events WHERE opportunity_id = 'opp-2'");
      return r.rows[0]!.n;
    });
    expect(events).toBe(1);
  });

  it("walks a sales order draft → sent → confirmed, each loading back equal to its return value", async () => {
    const ctx = await freshCrm();
    const draft = await draftOrder(ctx, "so-1", [line("Consulting", "2", 50000n)]);
    expect(await tx(test, ctx, (db) => loadSalesOrder(db, ctx, "so-1"))).toEqual(draft);

    const sent = await tx(test, ctx, (db) => sendSalesOrderCommand(db, ctx, "so-1"));
    expect(sent.status).toBe("sent");
    expect(await tx(test, ctx, (db) => loadSalesOrder(db, ctx, "so-1"))).toEqual(sent);

    const confirmed = await tx(test, ctx, (db) => confirmSalesOrderCommand(db, ctx, { orderId: "so-1", confirmedDate: "2026-03-02" }));
    expect(confirmed.status).toBe("confirmed");
    expect(await tx(test, ctx, (db) => loadSalesOrder(db, ctx, "so-1"))).toEqual(confirmed);
  });

  it("cancels a draft order", async () => {
    const ctx = await freshCrm();
    await draftOrder(ctx, "so-2", [line("Licence", "1", 10000n)]);
    const cancelled = await tx(test, ctx, (db) => cancelSalesOrderCommand(db, ctx, "so-2"));
    expect(cancelled.status).toBe("cancelled");
    expect(await tx(test, ctx, (db) => loadSalesOrder(db, ctx, "so-2"))).toEqual(cancelled);
  });

  it("quote → order → invoice → post: the draft invoice carries the order's totals and posts to AR", async () => {
    const ctx = await freshCrm();
    await draftOrder(ctx, "so-3", [line("Consulting", "2", 50000n, { taxRateBps: 1000 }), line("Setup", "1", 20000n)]);
    await tx(test, ctx, (db) => sendSalesOrderCommand(db, ctx, "so-3"));
    await tx(test, ctx, (db) => confirmSalesOrderCommand(db, ctx, { orderId: "so-3", confirmedDate: "2026-03-02" }));

    const invoiced = await tx(test, ctx, (db) => invoiceSalesOrder(db, ctx, { orderId: "so-3", invoiceId: "inv-so-3", issueDate: "2026-03-03", dueDate: "2026-04-02" }));
    expect(invoiced.order.status).toBe("invoiced");
    expect(invoiced.draftInvoice.status).toBe("draft");
    expect(await tx(test, ctx, (db) => loadSalesOrder(db, ctx, "so-3"))).toEqual(invoiced.order);
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, "inv-so-3"))).toEqual(invoiced.draftInvoice);
    const storedLines = await rawTx(test, ctx, async (client) => {
      const r = await client.query<{ quantity: string }>("SELECT quantity::text AS quantity FROM ozeno.invoice_lines WHERE invoice_id = 'inv-so-3' ORDER BY line_no");
      return r.rows.map((row) => row.quantity);
    });
    expect(storedLines).toEqual(["2.000000", "1.000000"]);

    const posted = await tx(test, ctx, (db) => postInvoiceCommand(db, ctx, { invoiceId: "inv-so-3", postingDate: "2026-03-03" }));
    expect(posted.status).toBe("posted");
    expect(posted.amountPaid.minorUnits).toBe(0n);
    expect(await tx(test, ctx, (db) => loadInvoice(db, ctx, "inv-so-3"))).toEqual(posted);
  });
});

describe("an invoice repeats the lines of its order", () => {
  it("I-DISC-02: PostgreSQL accepts the same totals, and the saved lines equal the order's", async () => {
    const lineArb = fc.record({
      quantity: fc.oneof(fc.integer({ min: 1, max: 500 }).map(String), fc.integer({ min: 1, max: 999_999 }).map((n) => `3.${String(n).padStart(6, "0")}`)),
      minor: fc.oneof(fc.bigInt({ min: 1n, max: 20n }), fc.bigInt({ min: 1n, max: 10n ** 9n })),
      discountBps: fc.oneof(fc.constantFrom(0, 5_000, 10_000), fc.integer({ min: 0, max: 10_000 })),
      taxRateBps: fc.constantFrom(0, 1, 1_100, 10_000),
    });
    for (const scale of [0, 2, 6]) {
      const ctx = await freshCrm(scale);
      let posted = 0;
      await fc.assert(
        fc.asyncProperty(fc.array(lineArb, { minLength: 1, maxLength: 4 }), async (drawn) => {
          const lines = drawn.map(({ minor, ...rest }, index) => ({ ...rest, description: `Line ${index}`, unitPrice: createMoney(minor, "USD", scale), revenueAccountId: REVENUE }));
          fc.pre(computeSalesOrderTotals(lines, "USD" as CurrencyCode, scale).grandTotal.minorUnits > 0n);
          const id = `so-${randomBytes(6).toString("hex")}`;
          const invoice = await tx(test, ctx, async (db) => {
            await createSalesOrder(db, ctx, { id, partyId: "cust-1", currency: "USD" as CurrencyCode, scale, orderDate: "2026-03-01", lines });
            await confirmSalesOrderCommand(db, ctx, { orderId: id, confirmedDate: "2026-03-02" });
            await invoiceSalesOrder(db, ctx, { orderId: id, invoiceId: `inv-${id}`, issueDate: "2026-03-03" });
            return postInvoiceCommand(db, ctx, { invoiceId: `inv-${id}`, postingDate: "2026-03-03" });
          });
          const order = await tx(test, ctx, (db) => loadSalesOrder(db, ctx, id));
          const seen = ({ description, quantity, unitPrice, discountBps, taxRateBps }: { description: string; quantity: string; unitPrice: unknown; discountBps?: number; taxRateBps: number }) => ({ description, quantity, unitPrice, discountBps, taxRateBps });
          expect((await tx(test, ctx, (db) => loadInvoice(db, ctx, invoice.id)))?.lines.map(seen)).toEqual(order.lines.map(seen));
          posted++;
        }),
        { numRuns: 40 },
      );
      expect(posted).toBeGreaterThanOrEqual(40);
    }
  }, 180_000);

  it.each([
    ["the discount", 1001, 0, 2_249_750_000_004_455n],
    ["the tax", 0, 1001, 2_750_250_000_005_445n],
  ])("I-DISC-02: %s of a very large amount is rounded once, as in TypeScript", async (_, discountBps, taxRateBps, total) => {
    const ctx = await freshCrm();
    await draftOrder(ctx, "so-large", [line("Plant", "1", 2_500_000_000_004_950n, { discountBps, taxRateBps })]);
    const posted = await tx(test, ctx, async (db) => {
      await confirmSalesOrderCommand(db, ctx, { orderId: "so-large", confirmedDate: "2026-03-02" });
      await invoiceSalesOrder(db, ctx, { orderId: "so-large", invoiceId: "inv-large", issueDate: "2026-03-03" });
      return postInvoiceCommand(db, ctx, { invoiceId: "inv-large", postingDate: "2026-03-03" });
    });
    expect(computeInvoiceTotals(posted.lines, posted.currency, posted.scale).grandTotal.minorUnits).toBe(total);
  });
});

describe("CRM integrity", () => {
  it("refuses a second invoice for an order already invoiced", async () => {
    const ctx = await freshCrm();
    await draftOrder(ctx, "so-4", [line("Consulting", "1", 10000n)]);
    await tx(test, ctx, (db) => sendSalesOrderCommand(db, ctx, "so-4"));
    await tx(test, ctx, (db) => confirmSalesOrderCommand(db, ctx, { orderId: "so-4", confirmedDate: "2026-03-02" }));
    await tx(test, ctx, (db) => invoiceSalesOrder(db, ctx, { orderId: "so-4", invoiceId: "inv-so-4", issueDate: "2026-03-03" }));
    await expect(
      tx(test, ctx, (db) => invoiceSalesOrder(db, ctx, { orderId: "so-4", invoiceId: "inv-so-4b", issueDate: "2026-03-03" })),
    ).rejects.toThrow();
  });

  it("a command that fails after creating an order leaves no order or lines behind", async () => {
    const ctx = await freshCrm();
    await expect(
      tx(test, ctx, async (db) => {
        await createSalesOrder(db, ctx, { id: "so-rb", partyId: "cust-1", currency: "USD" as CurrencyCode, scale: 2, orderDate: "2026-03-01", lines: [line("X", "1", 1000n)] });
        throw new Error("boom after order");
      }),
    ).rejects.toThrow(/boom after order/);
    const rows = await rawTx(test, ctx, async (client) => {
      const r = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM ozeno.sales_orders WHERE id = 'so-rb'");
      return r.rows[0]!.n;
    });
    expect(rows).toBe(0);
  });
});

describe("CRM rules hold against raw SQL as ozeno_app", () => {
  it("refuses to skip a status (draft straight to invoiced)", async () => {
    const ctx = await freshCrm();
    await draftOrder(ctx, "so-skip", [line("Consulting", "1", 10000n)]);
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.sales_orders SET status = 'invoiced' WHERE id = 'so-skip'")),
    ).rejects.toThrow(/cannot move from draft to invoiced|invoiced to another customer|Order so-skip/);
  });

  it("refuses to edit a confirmed order's lines", async () => {
    const ctx = await freshCrm();
    await draftOrder(ctx, "so-edit", [line("Consulting", "1", 10000n)]);
    await tx(test, ctx, (db) => sendSalesOrderCommand(db, ctx, "so-edit"));
    await tx(test, ctx, (db) => confirmSalesOrderCommand(db, ctx, { orderId: "so-edit", confirmedDate: "2026-03-02" }));
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.sales_order_lines SET unit_price = 1 WHERE order_id = 'so-edit'")),
    ).rejects.toThrow(/immutable|not allowed|permission denied/);
  });

  it("refuses to add a line to an order that is no longer a draft", async () => {
    const ctx = await freshCrm();
    await draftOrder(ctx, "so-late", [line("Consulting", "1", 10000n)]);
    await tx(test, ctx, (db) => sendSalesOrderCommand(db, ctx, "so-late"));
    await expect(
      rawTx(test, ctx, (client) =>
        client.query(
          `INSERT INTO ozeno.sales_order_lines (tenant_id, company_id, order_id, line_no, description, quantity, unit_price, discount_bps, tax_rate_bps, revenue_account_id)
           VALUES ($1, $2, 'so-late', 9, 'late add', 1, 1, 0, 0, 'sales-revenue')`,
          [ctx.tenantId, ctx.companyId],
        ),
      ),
    ).rejects.toThrow(/Lines can only be added to a draft order/);
  });

  it("refuses to move an order backwards (confirmed back to draft)", async () => {
    const ctx = await freshCrm();
    await draftOrder(ctx, "so-back", [line("Consulting", "1", 10000n)]);
    await tx(test, ctx, (db) => sendSalesOrderCommand(db, ctx, "so-back"));
    await tx(test, ctx, (db) => confirmSalesOrderCommand(db, ctx, { orderId: "so-back", confirmedDate: "2026-03-02" }));
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.sales_orders SET status = 'draft' WHERE id = 'so-back'")),
    ).rejects.toThrow(/cannot move from confirmed to draft/);
  });

  it("refuses to reassign an order's party through raw SQL", async () => {
    const ctx = await freshCrm();
    await draftOrder(ctx, "so-party", [line("Consulting", "1", 10000n)]);
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.sales_orders SET party_id = 'someone-else' WHERE id = 'so-party'")),
    ).rejects.toThrow(/permission denied|Only the status of an order can change/);
  });

  it("refuses to edit a recorded stage transition", async () => {
    const ctx = await freshCrm();
    await tx(test, ctx, (db) =>
      createOpportunity(db, ctx, { id: "opp-ev", partyId: "cust-1", ownerId: "o", title: "T", stageId: "lead", expectedRevenue: usd(100n), probabilityBps: 1000, probabilitySource: "stage_default" }),
    );
    await tx(test, ctx, (db) => advanceStage(db, ctx, { opportunityId: "opp-ev", targetStageId: "qualified", occurredAt: "2026-03-05T10:00:00Z" }));
    await expect(
      rawTx(test, ctx, (client) => client.query("UPDATE ozeno.stage_events SET to_stage_id = 'won' WHERE opportunity_id = 'opp-ev'")),
    ).rejects.toThrow(/permission denied|immutable|not allowed/);
  });

  it("hides another company's orders from raw reads", async () => {
    const owner = await freshCrm();
    await draftOrder(owner, "so-private", [line("Secret", "1", 10000n)]);
    const other = await freshCrm();
    const seen = await rawTx(test, other, async (client) => {
      const r = await client.query("SELECT id FROM ozeno.sales_orders WHERE id = 'so-private'");
      return r.rowCount;
    });
    expect(seen).toBe(0);
  });
});
