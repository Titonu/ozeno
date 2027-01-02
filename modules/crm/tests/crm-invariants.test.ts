import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  createMoney,
  CurrencyMismatchError,
  registerParty,
  resolvePartyHierarchy,
  type CurrencyCode,
  type Party,
} from "@ozeno/kernel";
import {
  computeInvoiceTotals,
  postInvoice,
  type FiscalPeriod,
  type PostingAccounts,
} from "@ozeno/accounting";
import {
  advanceOpportunityStage,
  cancelSalesOrder,
  computeSalesOrderTotals,
  computeWeightedPipeline,
  confirmSalesOrder,
  convertOrderToDraftInvoice,
  createDefaultPipelineStages,
  CRM_SALES_ZENBLOCK,
  InvalidSalesOrderStateError,
  OpportunityError,
  registerPipelineStage,
  SalesOrderError,
  sendSalesOrder,
  type Opportunity,
  type SalesOrder,
  type SalesOrderLine,
} from "../src/index.js";

const TENANT = "tenant-crm";
const COMPANY = "company-hq";
const USD = "USD" as CurrencyCode;
const IDR = "IDR" as CurrencyCode;

const OPEN_PERIODS: readonly FiscalPeriod[] = [
  { id: "fy2026", startDate: "2026-01-01", endDate: "2026-12-31", status: "open" },
];

const POSTING_ACCOUNTS: PostingAccounts = {
  arAccountId: "1100-ar",
  apAccountId: "2100-ap",
  taxPayableAccountId: "2200-tax-out",
  taxReceivableAccountId: "1200-tax-in",
};

function makeOrder(
  lines: readonly SalesOrderLine[],
  overrides: Partial<SalesOrder> = {},
): SalesOrder {
  return {
    id: "so-001",
    tenantId: TENANT,
    companyId: COMPANY,
    partyId: "party-acme",
    currency: USD,
    scale: 2,
    orderDate: "2026-04-01",
    validUntil: "2026-04-30",
    lines,
    status: "draft",
    ...overrides,
  };
}

describe("I-CRM-01: Kernel Party Composition & Organization Hierarchy", () => {
  it("composes @ozeno/kernel Party hierarchy (person -> organization) and propagates partyId to accounting invoices", () => {
    const acmeOrg: Party = {
      id: "party-acme",
      tenantId: TENANT,
      companyId: COMPANY,
      kind: "organization",
      name: "Acme Corp",
      email: "billing@acme.id",
      isActive: true,
    };
    const alice: Party = {
      id: "party-alice",
      tenantId: TENANT,
      companyId: COMPANY,
      kind: "person",
      name: "Alice Tan",
      email: "alice@acme.id",
      parentPartyId: acmeOrg.id,
      isActive: true,
    };

    const parties = registerParty(registerParty([], acmeOrg), alice);
    const chain = resolvePartyHierarchy(parties, TENANT, COMPANY, alice.id);
    expect(chain.map((p) => p.id)).toEqual(["party-alice", "party-acme"]);

    const confirmed = confirmSalesOrder(
      makeOrder(
        [
          {
            description: "Annual Plan",
            quantity: "1",
            unitPrice: createMoney(50_000n, USD, 2),
            discountBps: 0,
            taxRateBps: 0,
            revenueAccountId: "4000-rev",
          },
        ],
        { partyId: chain[chain.length - 1]!.id },
      ),
      "2026-04-10",
    );
    const { draftInvoice } = convertOrderToDraftInvoice(confirmed, "inv-party-1", "2026-04-10");
    expect(draftInvoice.partyId).toBe(acmeOrg.id);
  });
});

describe("I-CRM-02: Dynamic Pipeline Stages, Transition Events & Weighted Valuation", () => {
  it("supports custom stages, StageTransitionEvent hooks, probabilitySource, lost reopening, terminal won guard, and weighted math", () => {
    const defaults = createDefaultPipelineStages(TENANT, COMPANY);
    expect(defaults.map((s) => s.id)).toEqual([
      "lead",
      "qualified",
      "proposal",
      "negotiation",
      "won",
      "lost",
    ]);

    const stages = registerPipelineStage(defaults, {
      id: "security_review",
      tenantId: TENANT,
      companyId: COMPANY,
      name: "Security Review",
      sequence: 35,
      category: "open",
      defaultProbabilityBps: 6000,
    });
    expect(stages.map((s) => s.id)).toEqual([
      "lead",
      "qualified",
      "proposal",
      "security_review",
      "negotiation",
      "won",
      "lost",
    ]);

    // Invalid won/lost default probability rejected
    expect(() =>
      registerPipelineStage(stages, {
        id: "bad_won",
        tenantId: TENANT,
        companyId: COMPANY,
        name: "Bad Won",
        sequence: 55,
        category: "won",
        defaultProbabilityBps: 9000,
      }),
    ).toThrow(OpportunityError);

    const opp: Opportunity = {
      id: "opp-1",
      tenantId: TENANT,
      companyId: COMPANY,
      partyId: "party-acme",
      ownerId: "user-sales-1",
      title: "Acme Annual Plan",
      stageId: "lead",
      expectedRevenue: createMoney(100_000n, USD, 2),
      probabilityBps: 1000,
      probabilitySource: "stage_default",
    };

    // Custom stage transition emits event with stage default probability
    const secMove = advanceOpportunityStage(opp, "security_review", stages, {
      occurredAt: "2026-04-02T09:00:00Z",
    });
    expect(secMove.opportunity.stageId).toBe("security_review");
    expect(secMove.opportunity.probabilityBps).toBe(6000);
    expect(secMove.opportunity.probabilitySource).toBe("stage_default");
    expect(secMove.event).toEqual({
      eventType: "crm.opportunity.stage_changed",
      tenantId: TENANT,
      companyId: COMPANY,
      opportunityId: "opp-1",
      partyId: "party-acme",
      fromStageId: "lead",
      toStageId: "security_review",
      fromCategory: "open",
      toCategory: "open",
      occurredAt: "2026-04-02T09:00:00Z",
    });

    // AI-predicted probability override
    const aiMove = advanceOpportunityStage(secMove.opportunity, "negotiation", stages, {
      probabilityBps: 8250,
      probabilitySource: "ai_predicted",
    });
    expect(aiMove.opportunity.probabilityBps).toBe(8250);
    expect(aiMove.opportunity.probabilitySource).toBe("ai_predicted");

    // Moving to lost without lostReason must fail
    expect(() => advanceOpportunityStage(aiMove.opportunity, "lost", stages)).toThrow(
      OpportunityError,
    );

    const lostRes = advanceOpportunityStage(aiMove.opportunity, "lost", stages, {
      lostReason: "Budget frozen",
    });
    expect(lostRes.opportunity.stageId).toBe("lost");
    expect(lostRes.opportunity.probabilityBps).toBe(0);
    expect(lostRes.opportunity.lostReason).toBe("Budget frozen");

    // Reopening a lost deal clears lostReason and applies manual override
    const reopened = advanceOpportunityStage(lostRes.opportunity, "proposal", stages, {
      probabilityBps: 4500,
    });
    expect(reopened.opportunity.stageId).toBe("proposal");
    expect(reopened.opportunity.probabilitySource).toBe("manual");
    expect(reopened.opportunity.lostReason).toBeUndefined();

    const wonRes = advanceOpportunityStage(reopened.opportunity, "won", stages);
    expect(wonRes.opportunity.stageId).toBe("won");
    expect(wonRes.opportunity.probabilityBps).toBe(10_000);
    expect(wonRes.event.toCategory).toBe("won");

    // Won is terminal
    expect(() =>
      advanceOpportunityStage(wonRes.opportunity, "negotiation", stages),
    ).toThrow(OpportunityError);

    // Weighted pipeline across 1,000 randomized opportunities
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 100_000_000n }),
        fc.integer({ min: 0, max: 10_000 }),
        (rev, probBps) => {
          const openOpp: Opportunity = {
            ...opp,
            stageId: "security_review",
            expectedRevenue: createMoney(rev, USD, 2),
            probabilityBps: probBps,
            probabilitySource: "ai_predicted",
          };
          const summary = computeWeightedPipeline(
            [openOpp, wonRes.opportunity, lostRes.opportunity],
            stages,
          );
          expect(summary.openCount).toBe(1);
          expect(summary.totalExpected.minorUnits).toBe(rev);
          expect(summary.totalWeighted.minorUnits).toBeGreaterThanOrEqual(0n);
          expect(summary.totalWeighted.minorUnits).toBeLessThanOrEqual(rev);
          expect(summary.wonTotal.minorUnits).toBe(
            wonRes.opportunity.expectedRevenue.minorUnits,
          );
        },
      ),
      { numRuns: 1000 },
    );

    // Mixed currencies must fail
    expect(() =>
      computeWeightedPipeline(
        [
          opp,
          { ...opp, id: "opp-idr", expectedRevenue: createMoney(1_000_000n, IDR, 0) },
        ],
        stages,
      ),
    ).toThrow(CurrencyMismatchError);
  });
});

describe("I-CRM-03: Sales Order Exact Pricing & Lifecycle State Machine", () => {
  it("preserves gross - discount === net and net + tax === grandTotal across 1,000 randomized orders", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50 }),
        fc.bigInt({ min: 1n, max: 500_000n }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 2_500 }),
        (qty, priceMinor, discountBps, taxRateBps) => {
          const lines: SalesOrderLine[] = [
            {
              description: "Enterprise Seat",
              quantity: String(qty),
              unitPrice: createMoney(priceMinor, USD, 2),
              discountBps,
              taxRateBps,
              revenueAccountId: "4000-rev",
            },
          ];

          const totals = computeSalesOrderTotals(lines, USD, 2);
          expect(totals.grossSubtotal.minorUnits - totals.discountTotal.minorUnits).toBe(
            totals.netSubtotal.minorUnits,
          );
          expect(totals.netSubtotal.minorUnits + totals.taxTotal.minorUnits).toBe(
            totals.grandTotal.minorUnits,
          );
        },
      ),
      { numRuns: 1000 },
    );

    const draft = makeOrder([
      {
        description: "Ozeno Support",
        quantity: "2",
        unitPrice: createMoney(5000n, USD, 2),
        discountBps: 1000,
        taxRateBps: 1100,
        revenueAccountId: "4000-rev",
      },
    ]);

    const sent = sendSalesOrder(draft);
    expect(sent.status).toBe("sent");

    // Expired quote cannot be confirmed
    expect(() => confirmSalesOrder(sent, "2026-05-01")).toThrow(SalesOrderError);

    const confirmed = confirmSalesOrder(sent, "2026-04-15");
    expect(confirmed.status).toBe("confirmed");

    // A confirmed order can be cancelled until it is invoiced
    expect(cancelSalesOrder(confirmed).status).toBe("cancelled");
    expect(() => cancelSalesOrder({ ...confirmed, status: "invoiced", invoiceId: "inv-1" })).toThrow(InvalidSalesOrderStateError);

    const cancelled = cancelSalesOrder(draft);
    expect(cancelled.status).toBe("cancelled");
    expect(() => confirmSalesOrder(cancelled, "2026-04-10")).toThrow(
      InvalidSalesOrderStateError,
    );
  });
});

describe("I-CRM-04: Zero-Drift Order-to-Invoice Bridge (@ozeno/accounting)", () => {
  it("converts confirmed orders into accounting draft invoices with exact minor-unit parity across 1,000 randomized orders", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 25 }),
        fc.bigInt({ min: 100n, max: 200_000n }),
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 0, max: 2000 }),
        (qty, unitPriceMinor, discountBps, taxRateBps) => {
          const lines: SalesOrderLine[] = [
            {
              description: "Annual License",
              quantity: String(qty),
              unitPrice: createMoney(unitPriceMinor, USD, 2),
              discountBps,
              taxRateBps,
              revenueAccountId: "4000-rev",
            },
          ];
          const order = confirmSalesOrder(makeOrder(lines), "2026-04-10");
          const orderTotals = computeSalesOrderTotals(order.lines, USD, 2);

          const { order: invoicedOrder, draftInvoice } = convertOrderToDraftInvoice(
            order,
            "inv-from-so-1",
            "2026-04-10",
          );

          expect(invoicedOrder.status).toBe("invoiced");
          expect(invoicedOrder.invoiceId).toBe("inv-from-so-1");
          expect(draftInvoice.status).toBe("draft");
          expect(draftInvoice.direction).toBe("customer_invoice");
          expect(draftInvoice.partyId).toBe(order.partyId);

          const invTotals = computeInvoiceTotals(draftInvoice.lines, USD, 2);
          expect(invTotals.subtotal.minorUnits).toBe(orderTotals.netSubtotal.minorUnits);
          expect(invTotals.taxTotal.minorUnits).toBe(orderTotals.taxTotal.minorUnits);
          expect(invTotals.grandTotal.minorUnits).toBe(orderTotals.grandTotal.minorUnits);

          // Must post cleanly into @ozeno/accounting balanced ledger
          const posted = postInvoice(
            draftInvoice,
            "2026-04-10",
            POSTING_ACCOUNTS,
            OPEN_PERIODS,
            "je-from-so-1",
          );
          expect(posted.invoice.status).toBe("posted");

          // Double-invoicing must be rejected
          expect(() =>
            convertOrderToDraftInvoice(invoicedOrder, "inv-dup", "2026-04-11"),
          ).toThrow(InvalidSalesOrderStateError);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("I-DISC-01: repeats every order line on the invoice, and each line comes to the same", () => {
    const line = fc.record({
      quantity: fc.oneof(fc.integer({ min: 1, max: 1_000 }).map(String), fc.integer({ min: 1, max: 99_999_999 }).map((n) => `${Math.floor(n / 1e6)}.${String(n % 1e6).padStart(6, "0")}`)).filter((q) => /[1-9]/.test(q)),
      minor: fc.oneof(fc.bigInt({ min: 0n, max: 20n }), fc.bigInt({ min: 0n, max: 10n ** 10n })),
      discountBps: fc.oneof(fc.constantFrom(0, 1, 5_000, 10_000), fc.integer({ min: 0, max: 10_000 })),
      taxRateBps: fc.integer({ min: 0, max: 10_000 }),
    });
    fc.assert(
      fc.property(fc.array(line, { minLength: 1, maxLength: 5 }), fc.constantFrom(0, 2, 6), (drawn, scale) => {
        const lines: SalesOrderLine[] = drawn.map(({ minor, ...rest }, index) => ({
          ...rest,
          description: `Line ${index}`,
          unitPrice: createMoney(minor, USD, scale),
          revenueAccountId: "4000-rev",
        }));
        const order = makeOrder(lines, { scale, status: "confirmed" });
        const totals = computeSalesOrderTotals(lines, USD, scale);
        if (totals.grandTotal.minorUnits === 0n) {
          expect(() => convertOrderToDraftInvoice(order, "inv", "2026-04-10")).toThrow(SalesOrderError);
          return;
        }
        const { draftInvoice } = convertOrderToDraftInvoice(order, "inv", "2026-04-10");
        expect(draftInvoice.lines).toEqual(
          lines.map(({ revenueAccountId, ...same }) => ({ ...same, revenueOrExpenseAccountId: revenueAccountId })),
        );
        const invoiced = computeInvoiceTotals(draftInvoice.lines, USD, scale);
        expect(invoiced.lineSubtotals).toEqual(totals.lineNetSubtotals);
        expect(invoiced.lineTaxes).toEqual(totals.lineTaxes);
        expect(invoiced.grandTotal).toEqual(totals.grandTotal);
      }),
      { numRuns: 1000 },
    );
  });

  it("I-PULSE-00: validates optional dueDate >= issueDate on draft invoices", () => {
    const order = confirmSalesOrder(
      makeOrder([
        {
          description: "Annual License",
          quantity: "1",
          unitPrice: createMoney(10_000n, USD, 2),
          discountBps: 0,
          taxRateBps: 0,
          revenueAccountId: "4000-rev",
        },
      ]),
      "2026-04-10",
    );

    // Absent dueDate stays undefined (due on issueDate)
    const { draftInvoice: noDue } = convertOrderToDraftInvoice(
      order,
      "inv-nodue",
      "2026-04-10",
    );
    expect(noDue.dueDate).toBeUndefined();

    // dueDate >= issueDate is attached to the draft invoice
    const { draftInvoice: withDue } = convertOrderToDraftInvoice(
      order,
      "inv-due",
      "2026-04-10",
      "2026-04-20",
    );
    expect(withDue.dueDate).toBe("2026-04-20");
    const { draftInvoice: sameDay } = convertOrderToDraftInvoice(
      order,
      "inv-same",
      "2026-04-10",
      "2026-04-10",
    );
    expect(sameDay.dueDate).toBe("2026-04-10");

    // dueDate < issueDate, malformed, and impossible calendar dates are rejected
    expect(() =>
      convertOrderToDraftInvoice(order, "inv-early", "2026-04-10", "2026-04-09"),
    ).toThrow(SalesOrderError);
    expect(() =>
      convertOrderToDraftInvoice(order, "inv-bad", "2026-04-10", "not-a-date"),
    ).toThrow(SalesOrderError);
    expect(() =>
      convertOrderToDraftInvoice(order, "inv-bad2", "2026-04-10", "2026-02-30"),
    ).toThrow(SalesOrderError);

    const isoDateArb = fc
      .date({
        min: new Date("2026-04-01T00:00:00.000Z"),
        max: new Date("2099-12-31T00:00:00.000Z"),
      })
      .map((d) => d.toISOString().slice(0, 10));

    fc.assert(
      fc.property(
        isoDateArb,
        fc.option(isoDateArb, { nil: undefined }),
        (issueDate, dueDate) => {
          const ord = confirmSalesOrder(
            makeOrder([
              {
                description: "Annual License",
                quantity: "1",
                unitPrice: createMoney(10_000n, USD, 2),
                discountBps: 0,
                taxRateBps: 0,
                revenueAccountId: "4000-rev",
              },
            ]),
            "2026-04-10",
          );
          if (dueDate !== undefined && dueDate < issueDate) {
            expect(() =>
              convertOrderToDraftInvoice(ord, "inv-prop", issueDate, dueDate),
            ).toThrow(SalesOrderError);
          } else {
            const { draftInvoice } = convertOrderToDraftInvoice(
              ord,
              "inv-prop",
              issueDate,
              dueDate,
            );
            expect(draftInvoice.dueDate).toBe(dueDate);
            expect(draftInvoice.issueDate).toBe(issueDate);
          }
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("I-CRM-06: Declarative Zenblock", () => {
  it("CRM_SALES_ZENBLOCK rejects invalid payloads", () => {
    expect(
      CRM_SALES_ZENBLOCK.schema.safeParse({
        orderId: "so-1",
        partyId: "party-acme",
        currency: "USD",
        orderDate: "2026-04-01",
        grandTotalMinor: "0",
      }).success,
    ).toBe(false);

    expect(
      CRM_SALES_ZENBLOCK.schema.safeParse({
        orderId: "so-1",
        partyId: "party-acme",
        currency: "USD",
        orderDate: "2026-04-01",
        grandTotalMinor: "15000",
      }).success,
    ).toBe(true);
  });
});

describe("Adversarial Hardening Regressions", () => {
  it("rejects cross-tenant/cross-company mixing in computeWeightedPipeline", () => {
    const stagesA = createDefaultPipelineStages(TENANT, COMPANY);
    const stagesB = createDefaultPipelineStages("tenant-other", COMPANY);
    const oppA: Opportunity = {
      id: "opp-a",
      tenantId: TENANT,
      companyId: COMPANY,
      partyId: "party-acme",
      ownerId: "user-1",
      title: "Deal A",
      stageId: "lead",
      expectedRevenue: createMoney(10_000n, USD, 2),
      probabilityBps: 1000,
      probabilitySource: "stage_default",
    };
    const oppB: Opportunity = {
      ...oppA,
      id: "opp-b",
      tenantId: "tenant-other",
    };

    expect(() => computeWeightedPipeline([oppA, oppB], [...stagesA, ...stagesB])).toThrow(
      OpportunityError,
    );
  });

  it("rejects malformed occurredAt timestamps on stage transitions", () => {
    const stages = createDefaultPipelineStages(TENANT, COMPANY);
    const opp: Opportunity = {
      id: "opp-ts",
      tenantId: TENANT,
      companyId: COMPANY,
      partyId: "party-acme",
      ownerId: "user-1",
      title: "Deal TS",
      stageId: "lead",
      expectedRevenue: createMoney(10_000n, USD, 2),
      probabilityBps: 1000,
      probabilitySource: "stage_default",
    };

    expect(() =>
      advanceOpportunityStage(opp, "qualified", stages, { occurredAt: "not-a-date" }),
    ).toThrow(OpportunityError);
    expect(() =>
      advanceOpportunityStage(opp, "qualified", stages, { occurredAt: "   " }),
    ).toThrow(OpportunityError);
  });

  it("rejects pre-order invoice issueDate and >14 integer digit quantities", () => {
    const confirmed = confirmSalesOrder(
      makeOrder([
        {
          description: "Annual Plan",
          quantity: "1",
          unitPrice: createMoney(10_000n, USD, 2),
          discountBps: 0,
          taxRateBps: 0,
          revenueAccountId: "4000-rev",
        },
      ]),
      "2026-04-05",
    );

    expect(() => convertOrderToDraftInvoice(confirmed, "inv-early", "2026-03-31")).toThrow(
      SalesOrderError,
    );

    expect(() =>
      computeSalesOrderTotals(
        [
          {
            description: "Huge Qty",
            quantity: "123456789012345",
            unitPrice: createMoney(100n, USD, 2),
            discountBps: 0,
            taxRateBps: 0,
            revenueAccountId: "4000-rev",
          },
        ],
        USD,
        2,
      ),
    ).toThrow(SalesOrderError);
  });
});
