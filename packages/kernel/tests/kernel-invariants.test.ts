import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  addMoney,
  allocateMoney,
  appendAuditEvent,
  approveProposal,
  assertTenantScope,
  compileZenblockMcpTools,
  computeVersionHash,
  createMoney,
  CurrencyMismatchError,
  deriveAgentContext,
  filterMessagesForAudience,
  formatMoney,
  hasPermission,
  InvalidLedgerLineError,
  InvalidMoneyError,
  invokeMcpTool,
  isValidIsoCalendarDate,
  OptimisticLockError,
  parseMoney,
  PartyError,
  PermissionDeniedError,
  ProposalStateError,
  registerParty,
  resolvePartyHierarchy,
  reverseJournalEntry,
  runInSavepointSandbox,
  toRateString,
  trimDecimalZeros,
  subtractMoney,
  TenantIsolationError,
  toDecimalString,
  UnbalancedEntryError,
  validateAndPostEntry,
  verifyAuditChain,
  type AgentManifest,
  type AuditEvent,
  type Party,
  type PermissionAction,
  type RecordMessage,
  type SecurityContext,
} from "../src/index.js";

describe("2.1 Financial Primitives (I-FIN-*)", () => {
  it("I-FIN-01: rejects invalid currency codes, scales, and decimal strings", () => {
    expect(() => createMoney(100n, "usd", 2)).toThrow(InvalidMoneyError);
    expect(() => createMoney(100n, "US", 2)).toThrow(InvalidMoneyError);
    expect(() => createMoney(100n, "123", 2)).toThrow(InvalidMoneyError);
    expect(() => createMoney(100n, "USD", -1)).toThrow(InvalidMoneyError);
    expect(() => createMoney(100n, "USD", 7)).toThrow(InvalidMoneyError);
    expect(() => createMoney(100n, "USD", 1.5)).toThrow(InvalidMoneyError);

    expect(toDecimalString("123.456789")).toBe("123.456789");
    expect(toDecimalString("99999999999999.999999")).toBe("99999999999999.999999");
    expect(() => toDecimalString("100000000000000")).toThrow(InvalidMoneyError);
    expect(() => toDecimalString("123.4567890")).toThrow(InvalidMoneyError);
    expect(() => toDecimalString("NaN")).toThrow(InvalidMoneyError);
    expect(() => toDecimalString("Infinity")).toThrow(InvalidMoneyError);
    expect(() => toDecimalString("1e5")).toThrow(InvalidMoneyError);
  });

  it("I-FIN-02: rejects add/subtract across mismatched currencies or scales", () => {
    const usd = createMoney(1000n, "USD", 2);
    const idr = createMoney(1000n, "IDR", 2);
    const usdScale4 = createMoney(1000n, "USD", 4);

    expect(() => addMoney(usd, idr)).toThrow(CurrencyMismatchError);
    expect(() => subtractMoney(usd, usdScale4)).toThrow(CurrencyMismatchError);
  });

  it("I-FIN-03: allocateMoney conserves exact minor units for all weights", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -10_000_000n, max: 10_000_000n }),
        fc.array(fc.bigInt({ min: 1n, max: 1000n }), { minLength: 1, maxLength: 8 }),
        (amount, weights) => {
          const total = createMoney(amount, "USD", 2);
          const parts = allocateMoney(total, weights);
          const sum = parts.reduce((acc, part) => acc + part.minorUnits, 0n);

          expect(parts).toHaveLength(weights.length);
          expect(sum).toBe(total.minorUnits);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("I-FIN-04: formatMoney / parseMoney round-trips identically", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -999_999_999_999n, max: 999_999_999_999n }),
        fc.integer({ min: 0, max: 6 }),
        (minorUnits, scale) => {
          const money = createMoney(minorUnits, "USD", scale);
          const roundTripped = parseMoney(formatMoney(money), "USD", scale);
          expect(roundTripped).toEqual(money);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("2.2 Double-Entry Ledger Engine (I-LED-*)", () => {
  it("I-LED-01: accepts balanced multi-line entries and rejects unbalanced ones", () => {
    fc.assert(
      fc.property(
        fc.array(fc.bigInt({ min: 1n, max: 1_000_000n }), { minLength: 1, maxLength: 5 }),
        (amounts) => {
          const total = amounts.reduce((sum, v) => sum + v, 0n);
          const zero = createMoney(0n, "USD", 2);
          const lines = [
            ...amounts.map((amount, idx) => ({
              accountId: `expense:${idx}`,
              debit: createMoney(amount, "USD", 2),
              credit: zero,
            })),
            {
              accountId: "cash:main",
              debit: zero,
              credit: createMoney(total, "USD", 2),
            },
          ];

          const posted = validateAndPostEntry({
            id: "je-1",
            tenantId: "tenant-a",
            companyId: "co-1",
            currency: createMoney(0n, "USD", 2).currency,
            entryDate: "2026-01-15",
            lines,
          });

          const debitSum = posted.lines.reduce((s, l) => s + l.debit.minorUnits, 0n);
          const creditSum = posted.lines.reduce((s, l) => s + l.credit.minorUnits, 0n);
          expect(debitSum).toBe(creditSum);
          expect(posted.status).toBe("posted");
        },
      ),
      { numRuns: 1000 },
    );

    const zero = createMoney(0n, "USD", 2);
    expect(() =>
      validateAndPostEntry({
        id: "je-unbalanced",
        tenantId: "tenant-a",
        companyId: "co-1",
        currency: zero.currency,
        entryDate: "2026-01-15",
        lines: [
          { accountId: "ar", debit: createMoney(500n, "USD", 2), credit: zero },
          { accountId: "rev", debit: zero, credit: createMoney(499n, "USD", 2) },
        ],
      }),
    ).toThrow(UnbalancedEntryError);
  });

  it("I-LED-02: rejects two-sided, zero-value, negative, and <2-line entries", () => {
    const zero = createMoney(0n, "USD", 2);
    const hundred = createMoney(100n, "USD", 2);

    // Balanced (debits 200 === credits 200) but violates one-sided line rule
    expect(() =>
      validateAndPostEntry({
        id: "je-two-sided",
        tenantId: "tenant-a",
        companyId: "co-1",
        currency: zero.currency,
        entryDate: "2026-01-15",
        lines: [
          { accountId: "ar", debit: hundred, credit: hundred },
          { accountId: "rev", debit: hundred, credit: hundred },
        ],
      }),
    ).toThrow(InvalidLedgerLineError);

    // Balanced entry containing a zero-value line
    expect(() =>
      validateAndPostEntry({
        id: "je-zero-line",
        tenantId: "tenant-a",
        companyId: "co-1",
        currency: zero.currency,
        entryDate: "2026-01-15",
        lines: [
          { accountId: "ar", debit: hundred, credit: zero },
          { accountId: "rev", debit: zero, credit: hundred },
          { accountId: "noop", debit: zero, credit: zero },
        ],
      }),
    ).toThrow(InvalidLedgerLineError);

    // Negative minor units
    expect(() =>
      validateAndPostEntry({
        id: "je-negative",
        tenantId: "tenant-a",
        companyId: "co-1",
        currency: zero.currency,
        entryDate: "2026-01-15",
        lines: [
          { accountId: "ar", debit: createMoney(-100n, "USD", 2), credit: zero },
          { accountId: "rev", debit: zero, credit: createMoney(-100n, "USD", 2) },
        ],
      }),
    ).toThrow(InvalidLedgerLineError);

    // Fewer than 2 lines
    expect(() =>
      validateAndPostEntry({
        id: "je-one-line",
        tenantId: "tenant-a",
        companyId: "co-1",
        currency: zero.currency,
        entryDate: "2026-01-15",
        lines: [{ accountId: "ar", debit: zero, credit: zero }],
      }),
    ).toThrow(InvalidLedgerLineError);

    // Blank accountId
    expect(() =>
      validateAndPostEntry({
        id: "je-blank-account",
        tenantId: "tenant-a",
        companyId: "co-1",
        currency: zero.currency,
        entryDate: "2026-01-15",
        lines: [
          { accountId: "   ", debit: hundred, credit: zero },
          { accountId: "rev", debit: zero, credit: hundred },
        ],
      }),
    ).toThrow(InvalidLedgerLineError);

    // Blank tenantId
    expect(() =>
      validateAndPostEntry({
        id: "je-blank-tenant",
        tenantId: "",
        companyId: "co-1",
        currency: zero.currency,
        entryDate: "2026-01-15",
        lines: [
          { accountId: "ar", debit: hundred, credit: zero },
          { accountId: "rev", debit: zero, credit: hundred },
        ],
      }),
    ).toThrow(InvalidLedgerLineError);
  });

  it("I-LED-03: rejects lines with mismatched currency or cross-line scale", () => {
    const usd = createMoney(0n, "USD", 2);
    const eurHundred = createMoney(100n, "EUR", 2);
    const eurZero = createMoney(0n, "EUR", 2);

    expect(() =>
      validateAndPostEntry({
        id: "je-mixed-ccy",
        tenantId: "tenant-a",
        companyId: "co-1",
        currency: usd.currency,
        entryDate: "2026-01-15",
        lines: [
          { accountId: "ar", debit: eurHundred, credit: eurZero },
          { accountId: "rev", debit: eurZero, credit: eurHundred },
        ],
      }),
    ).toThrow(CurrencyMismatchError);

    // Cross-line scale mismatch: $1.00 debit (scale 2) vs $0.01 credit (scale 4)
    expect(() =>
      validateAndPostEntry({
        id: "je-mixed-scale",
        tenantId: "tenant-a",
        companyId: "co-1",
        currency: usd.currency,
        entryDate: "2026-01-15",
        lines: [
          {
            accountId: "ar",
            debit: createMoney(100n, "USD", 2),
            credit: createMoney(0n, "USD", 2),
          },
          {
            accountId: "rev",
            debit: createMoney(0n, "USD", 4),
            credit: createMoney(100n, "USD", 4),
          },
        ],
      }),
    ).toThrow(CurrencyMismatchError);
  });

  it("I-LED-04: reversing a posted entry nets every account balance to zero", () => {
    const zero = createMoney(0n, "USD", 2);
    const posted = validateAndPostEntry({
      id: "je-orig",
      tenantId: "tenant-a",
      companyId: "co-1",
      currency: zero.currency,
      entryDate: "2026-01-15",
      lines: [
        { accountId: "ar", debit: createMoney(12500n, "USD", 2), credit: zero },
        { accountId: "rev", debit: zero, credit: createMoney(12500n, "USD", 2) },
      ],
    });

    const reversal = reverseJournalEntry(posted, "je-rev", "2026-01-16");
    expect(reversal.reversalOfId).toBe(posted.id);
    expect(reversal.entryDate).toBe("2026-01-16");

    const net = new Map<string, bigint>();
    for (const line of [...posted.lines, ...reversal.lines]) {
      const prev = net.get(line.accountId) ?? 0n;
      net.set(line.accountId, prev + line.debit.minorUnits - line.credit.minorUnits);
    }

    for (const balance of net.values()) {
      expect(balance).toBe(0n);
    }

    expect(() =>
      reverseJournalEntry({ ...posted, status: "reversed" }, "je-rev-2", "2026-01-16"),
    ).toThrow(InvalidLedgerLineError);
  });
});

describe("I-PULSE-00: JournalEntry.entryDate Ledger Dating", () => {
  const isoDateArb = fc
    .date({
      min: new Date("0000-01-01T00:00:00.000Z"),
      max: new Date("9999-12-31T00:00:00.000Z"),
    })
    .map((d) => d.toISOString().slice(0, 10));

  const baseEntryInput = () => {
    const zero = createMoney(0n, "USD", 2);
    return {
      id: "je-pulse",
      tenantId: "tenant-a",
      companyId: "co-1",
      currency: zero.currency,
      lines: [
        { accountId: "ar", debit: createMoney(100n, "USD", 2), credit: zero },
        { accountId: "rev", debit: zero, credit: createMoney(100n, "USD", 2) },
      ],
    };
  };

  it("requires entryDate to be a real ISO calendar date on every posted entry", () => {
    expect(isValidIsoCalendarDate("2024-02-29")).toBe(true);
    expect(isValidIsoCalendarDate("2000-02-29")).toBe(true);
    expect(isValidIsoCalendarDate("2026-02-29")).toBe(false);
    expect(isValidIsoCalendarDate("1900-02-29")).toBe(false);
    expect(isValidIsoCalendarDate("2026-02-30")).toBe(false);
    expect(isValidIsoCalendarDate("2026-04-31")).toBe(false);
    expect(isValidIsoCalendarDate("2026-13-01")).toBe(false);
    expect(isValidIsoCalendarDate("2026-00-10")).toBe(false);
    expect(isValidIsoCalendarDate("2026-1-5")).toBe(false);
    expect(isValidIsoCalendarDate("2026/01/05")).toBe(false);
    expect(isValidIsoCalendarDate("")).toBe(false);

    fc.assert(
      fc.property(
        fc.oneof(
          isoDateArb,
          fc.constantFrom(
            "2026-02-30",
            "2026-04-31",
            "2026-02-29",
            "2026-13-40",
            "not-a-date",
            "2026-1-5",
            "2026/01/05",
            "",
            "0000-02-30",
          ),
          fc.string(),
        ),
        (entryDate) => {
          if (isValidIsoCalendarDate(entryDate)) {
            const posted = validateAndPostEntry({ ...baseEntryInput(), entryDate });
            expect(posted.entryDate).toBe(entryDate);
            expect(posted.status).toBe("posted");
          } else {
            expect(() =>
              validateAndPostEntry({ ...baseEntryInput(), entryDate }),
            ).toThrow(InvalidLedgerLineError);
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("stamps reversalDate as the reversal entry's entryDate across 1,000 randomized pairs", () => {
    fc.assert(
      fc.property(isoDateArb, isoDateArb, (entryDate, reversalDate) => {
        const posted = validateAndPostEntry({ ...baseEntryInput(), entryDate });
        const reversal = reverseJournalEntry(posted, "je-rev", reversalDate);
        expect(reversal.entryDate).toBe(reversalDate);
        expect(reversal.reversalOfId).toBe(posted.id);
        expect(reversal.status).toBe("posted");
      }),
      { numRuns: 1000 },
    );

    const posted = validateAndPostEntry({ ...baseEntryInput(), entryDate: "2026-01-15" });
    expect(() => reverseJournalEntry(posted, "je-rev-bad", "2026-02-30")).toThrow(
      InvalidLedgerLineError,
    );
    expect(() => reverseJournalEntry(posted, "je-rev-bad2", "not-a-date")).toThrow(
      InvalidLedgerLineError,
    );
  });
});

describe("2.3 Layer 0 ACL / RLS & agent_principal (I-ACL-*)", () => {
  const allActions: readonly PermissionAction[] = [
    "read",
    "create",
    "update",
    "delete",
    "approve",
    "simulate",
    "propose",
    "audit",
  ];

  it("I-ACL-01: agent_principal never exceeds spawning human permissions", () => {
    fc.assert(
      fc.property(
        fc.subarray([...allActions]),
        fc.subarray([...allActions]),
        (humanActions, agentActions) => {
          const human: SecurityContext = {
            tenantId: "tenant-a",
            companyId: "co-1",
            actorType: "human",
            actorId: "user-1",
            grantedPermissions: new Map([["invoice", new Set(humanActions)]]),
          };
          const manifest: AgentManifest = {
            agentId: "agent-1",
            allowedPermissions: new Map([["invoice", new Set(agentActions)]]),
          };

          const effective = deriveAgentContext(human, manifest);
          const humanSet = new Set(humanActions);
          const agentSet = new Set(agentActions);

          for (const action of allActions) {
            expect(hasPermission(effective, "invoice", action)).toBe(
              humanSet.has(action) && agentSet.has(action),
            );
          }
          expect(hasPermission(effective, "unknown_resource", "read")).toBe(false);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("I-ACL-02: denies cross-tenant and cross-company record access", () => {
    const human: SecurityContext = {
      tenantId: "tenant-a",
      companyId: "co-1",
      actorType: "human",
      actorId: "user-1",
      grantedPermissions: new Map([["invoice", new Set(["read"])]]),
    };

    expect(() =>
      assertTenantScope(human, { tenantId: "tenant-b", companyId: "co-1" }),
    ).toThrow(TenantIsolationError);
    expect(() =>
      assertTenantScope(human, { tenantId: "tenant-a", companyId: "co-2" }),
    ).toThrow(TenantIsolationError);

    const blankCtx: SecurityContext = {
      tenantId: "",
      companyId: "co-1",
      actorType: "human",
      actorId: "user-blank",
      grantedPermissions: new Map([["invoice", new Set(["read"])]]),
    };
    expect(() =>
      assertTenantScope(blankCtx, { tenantId: "", companyId: "co-1" }),
    ).toThrow(TenantIsolationError);
  });

  it("I-ACL-03: fails closed when resource or action is absent", () => {
    const emptyCtx: SecurityContext = {
      tenantId: "tenant-a",
      companyId: "co-1",
      actorType: "human",
      actorId: "user-empty",
      grantedPermissions: new Map(),
    };
    const readOnlyCtx: SecurityContext = {
      tenantId: "tenant-a",
      companyId: "co-1",
      actorType: "human",
      actorId: "user-ro",
      grantedPermissions: new Map([["invoice", new Set(["read"])]]),
    };

    expect(hasPermission(emptyCtx, "invoice", "read")).toBe(false);
    expect(hasPermission(readOnlyCtx, "invoice", "delete")).toBe(false);
    expect(hasPermission(readOnlyCtx, "invoice", "approve")).toBe(false);
  });
});

describe("2.4 Postgres SAVEPOINT Diff & AgentProposal Sandbox (I-SAV-*)", () => {
  it("I-SAV-01: shadow and copilot roll back, thrown errors propagate cleanly, autopilot commits", () => {
    const initial = { id: "inv-1", totalMinor: "10000" };
    for (const mode of ["shadow", "copilot"] as const) {
      const res = runInSavepointSandbox(initial, mode, "agent-1", (draft) => ({
        ...draft,
        totalMinor: "12000",
      }));

      expect(res.rolledBack).toBe(true);
      expect(res.state).toEqual(initial);
      expect(res.proposal.status).toBe("pending");
      expect(res.proposal.epistemicState).toBe("zenith_indigo");
      expect(res.proposal.before).toEqual(initial);
      expect(res.proposal.after).toEqual({ id: "inv-1", totalMinor: "12000" });
    }

    const beforeErr = { ...initial };
    expect(() =>
      runInSavepointSandbox(initial, "shadow", "agent-1", (draft) => {
        draft.totalMinor = "99999";
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(initial).toEqual(beforeErr);

    const auto = runInSavepointSandbox(initial, "autopilot", "agent-1", (draft) => ({
      ...draft,
      totalMinor: "12000",
    }));
    expect(auto.rolledBack).toBe(false);
    expect(auto.state).toEqual({ id: "inv-1", totalMinor: "12000" });
    expect(auto.proposal.status).toBe("committed");
    expect(auto.proposal.epistemicState).toBe("ozeno_jade");
  });

  it("I-SAV-02: stale approval fails optimistic lock without mutating state", () => {
    const initial = { id: "inv-1", totalMinor: "10000" };
    const { proposal } = runInSavepointSandbox(initial, "copilot", "agent-1", (draft) => ({
      ...draft,
      totalMinor: "12000",
    }));

    const concurrentUpdate = { id: "inv-1", totalMinor: "15000" };
    expect(computeVersionHash(concurrentUpdate)).not.toBe(proposal.expectedVersionHash);
    expect(() => approveProposal(concurrentUpdate, proposal)).toThrow(OptimisticLockError);
  });

  it("I-SAV-03: approving a committed proposal throws ProposalStateError", () => {
    const initial = { id: "inv-1", totalMinor: "10000" };
    const { proposal } = runInSavepointSandbox(initial, "copilot", "agent-1", (draft) => ({
      ...draft,
      totalMinor: "12000",
    }));

    const first = approveProposal(initial, proposal);
    expect(first.proposal.status).toBe("committed");
    expect(first.proposal.epistemicState).toBe("ozeno_jade");
    expect(() => approveProposal(first.state, first.proposal)).toThrow(ProposalStateError);
  });

  it("canonical version hashing: distinguishes bigint vs string, ignores undefined, sorts keys", () => {
    expect(computeVersionHash({ amount: 100n })).not.toBe(
      computeVersionHash({ amount: "100" }),
    );
    const withUndefined: Record<string, unknown> = { a: 1, b: undefined };
    expect(computeVersionHash(withUndefined)).toBe(computeVersionHash({ a: 1 }));
    expect(computeVersionHash({ a: 1, b: 2 })).toBe(computeVersionHash({ b: 2, a: 1 }));
  });
});

describe("2.5 Declarative Zenblock Registry & MCP Compiler (I-MCP-*)", () => {
  it("I-MCP-01 & I-MCP-02: compiles scoped MCP tools validated by Zod schema", () => {
    const tools = compileZenblockMcpTools({
      name: "invoice",
      version: "1.0.0",
      schema: z.object({ customerId: z.string().min(1), totalMinor: z.string().regex(/^\d+$/) }),
      permissions: ["read", "simulate", "propose", "audit"],
    });

    expect(tools.map((t) => t.name).sort()).toEqual([
      "invoice.audit",
      "invoice.propose",
      "invoice.query",
      "invoice.simulate",
    ]);

    const proposeTool = tools.find((t) => t.name === "invoice.propose")!;
    expect(proposeTool.requiredAction).toBe("propose");
    expect(proposeTool.inputSchema.safeParse({ customerId: "", totalMinor: "12.5" }).success).toBe(
      false,
    );

    const deniedCtx: SecurityContext = {
      tenantId: "tenant-a",
      companyId: "co-1",
      actorType: "agent",
      actorId: "agent-1",
      grantedPermissions: new Map([["invoice", new Set(["read"])]]),
    };
    let executed = false;
    expect(() =>
      invokeMcpTool(deniedCtx, proposeTool, { customerId: "c-1", totalMinor: "100" }, () => {
        executed = true;
        return "ok";
      }),
    ).toThrow(PermissionDeniedError);
    expect(executed).toBe(false);

    const allowedCtx: SecurityContext = {
      tenantId: "tenant-a",
      companyId: "co-1",
      actorType: "agent",
      actorId: "agent-1",
      grantedPermissions: new Map([["invoice", new Set(["propose"])]]),
    };
    expect(() =>
      invokeMcpTool(allowedCtx, proposeTool, { customerId: "", totalMinor: "12.5" }, () => {
        executed = true;
        return "ok";
      }),
    ).toThrow(z.ZodError);
    expect(executed).toBe(false);
  });
});

describe("2.6 Omnichannel Record Timeline & Audit Hash Chain (I-AUD-*)", () => {
  it("I-AUD-01: external portal never receives internal_note messages", () => {
    const messages: readonly RecordMessage[] = [
      {
        id: "m-1",
        recordId: "inv-1",
        visibility: "public_reply",
        body: "Sent invoice PDF",
        createdAt: "2026-12-31T00:00:00Z",
      },
      {
        id: "m-2",
        recordId: "inv-1",
        visibility: "internal_note",
        body: "Verify discount margin with CFO",
        createdAt: "2026-12-31T00:01:00Z",
      },
    ];

    const external = filterMessagesForAudience(messages, "external_portal");
    expect(external).toHaveLength(1);
    expect(external[0]?.id).toBe("m-1");
    expect(filterMessagesForAudience(messages, "internal")).toHaveLength(2);
  });

  it("I-AUD-02: audit hash chain detects any tampering", () => {
    let chain: readonly AuditEvent[] = [];
    chain = appendAuditEvent(chain, {
      entity: "invoice",
      recordId: "inv-1",
      tenantId: "t",
      companyId: "c",
      actorType: "person",
      actorId: "user-1",
      action: "create",
      payload: { total: 100n, note: "\u00e9\u0000" },
      createdAt: "2026-12-31T00:00:00Z",
    });
    chain = appendAuditEvent(chain, {
      entity: "invoice",
      recordId: "inv-1",
      tenantId: "t",
      companyId: "c",
      actorType: "person",
      actorId: "user-1",
      agentId: "agent-1",
      action: "approve",
      payload: null,
      createdAt: "2026-12-31T00:01:00Z",
    });

    expect(verifyAuditChain(chain)).toBe(true);

    const tampered: AuditEvent[] = [
      { ...chain[0]!, action: "delete" },
      chain[1]!,
    ];
    expect(verifyAuditChain(tampered)).toBe(false);
  });

  it("I-HRD-03: events from before payloads were stored still verify, and cannot be altered or extended falsely", () => {
    // Recorded from the code before format 2 existed.
    const old: readonly AuditEvent[] = [
      {
        seq: 1, entity: "invoice", recordId: "inv-1", actorId: "user-1", action: "create", payloadHash: "sha256:aaa",
        prevHash: `sha256:${"0".repeat(64)}`,
        hash: "sha256:42f9239cf5f6b7c5b4aef779bb87dd13908acf842001131fd558ad82e37f9004",
        createdAt: "2026-12-31T00:00:00.000Z",
      },
      {
        seq: 2, entity: "invoice", recordId: "inv-1", actorId: "user-1", action: "post", payloadHash: "sha256:bbb",
        prevHash: "sha256:42f9239cf5f6b7c5b4aef779bb87dd13908acf842001131fd558ad82e37f9004",
        hash: "sha256:4c35c8788c14a53e67c07bd61c09602bff3a646d40625676668e16fd8a88f66a",
        createdAt: "2026-12-31T00:01:00.000Z", format: 1,
      },
    ];
    expect(verifyAuditChain(old)).toBe(true);
    const mixed = [
      ...old,
      ...appendAuditEvent(old, { tenantId: "t", companyId: "c", entity: "invoice", recordId: "inv-1", actorType: "person", actorId: "u", action: "void", payload: {}, createdAt: "2027-01-02T00:00:00.000Z" }).slice(2),
    ];
    expect(mixed).toHaveLength(3);
    expect(verifyAuditChain(mixed)).toBe(true);
    const changes: Partial<AuditEvent>[] = [
      { entity: "x" }, { recordId: "x" }, { actorId: "x" }, { action: "x" }, { payloadHash: "sha256:x" }, { createdAt: "x" },
      { format: 2 }, { actorType: "agent" }, { agentId: "x" }, { payload: "{}" }, { tenantId: "t" }, { companyId: "c" },
    ];
    for (const change of changes) {
      expect(verifyAuditChain([old[0]!, { ...old[1]!, ...change }, mixed[2]!]), JSON.stringify(change)).toBe(false);
    }
  });
});

describe("2.7 Unified Party & Hierarchy Primitive (I-PTY-*)", () => {
  it("I-PTY-01: validates party identity, rejects malformed/duplicate emails within tenant+company, allows cross-company", () => {
    const org: Party = {
      id: "p-org-1",
      tenantId: "tenant-a",
      companyId: "co-1",
      kind: "organization",
      name: "Acme Corp",
      email: "Info@Acme.id",
      isActive: true,
    };

    const list1 = registerParty([], org);
    expect(list1).toHaveLength(1);

    // Case-insensitive duplicate email in same tenant+company rejected
    expect(() =>
      registerParty(list1, {
        ...org,
        id: "p-org-2",
        email: "info@acme.id",
      }),
    ).toThrow(PartyError);

    // Duplicate id rejected
    expect(() =>
      registerParty(list1, {
        ...org,
        email: "other@acme.id",
      }),
    ).toThrow(PartyError);

    // Malformed email rejected
    expect(() =>
      registerParty(list1, {
        ...org,
        id: "p-bad-email",
        email: "not-an-email",
      }),
    ).toThrow(PartyError);

    // Same email in different company allowed
    const list2 = registerParty(list1, {
      ...org,
      id: "p-org-co2",
      companyId: "co-2",
    });
    expect(list2).toHaveLength(2);
  });

  it("I-PTY-02: resolves person -> organization -> holding hierarchy and blocks self-parent, cross-tenant parent, and cycles", () => {
    const holding: Party = {
      id: "p-holding",
      tenantId: "tenant-a",
      companyId: "co-1",
      kind: "organization",
      name: "Acme Holding",
      isActive: true,
    };
    const branch: Party = {
      id: "p-branch",
      tenantId: "tenant-a",
      companyId: "co-1",
      kind: "organization",
      name: "Acme Jakarta",
      parentPartyId: "p-holding",
      isActive: true,
    };
    const alice: Party = {
      id: "p-alice",
      tenantId: "tenant-a",
      companyId: "co-1",
      kind: "person",
      name: "Alice Tan",
      email: "alice@acme.id",
      parentPartyId: "p-branch",
      isActive: true,
    };

    const parties = registerParty(registerParty(registerParty([], holding), branch), alice);
    const chain = resolvePartyHierarchy(parties, "tenant-a", "co-1", "p-alice");
    expect(chain.map((p) => p.id)).toEqual(["p-alice", "p-branch", "p-holding"]);

    // Self-parent rejected
    expect(() =>
      registerParty(parties, {
        id: "p-self",
        tenantId: "tenant-a",
        companyId: "co-1",
        kind: "organization",
        name: "Self Loop",
        parentPartyId: "p-self",
        isActive: true,
      }),
    ).toThrow(PartyError);

    // Cross-tenant parent rejected
    expect(() =>
      registerParty(parties, {
        id: "p-cross",
        tenantId: "tenant-b",
        companyId: "co-1",
        kind: "person",
        name: "Cross Tenant",
        parentPartyId: "p-holding",
        isActive: true,
      }),
    ).toThrow(PartyError);

    // Cyclic hierarchy detected in resolvePartyHierarchy
    const cyclic: Party[] = [
      { ...holding, parentPartyId: "p-branch" },
      branch,
    ];
    expect(() =>
      resolvePartyHierarchy(cyclic, "tenant-a", "co-1", "p-branch"),
    ).toThrow(PartyError);

    // Blank phone rejected
    expect(() =>
      registerParty(parties, {
        id: "p-blank-phone",
        tenantId: "tenant-a",
        companyId: "co-1",
        kind: "person",
        name: "Blank Phone",
        phone: "   ",
        isActive: true,
      }),
    ).toThrow(PartyError);

    // Hierarchy depth capped at 64 during registration (65th node rejected)
    let deep: readonly Party[] = [];
    for (let i = 1; i <= 64; i++) {
      deep = registerParty(deep, {
        id: `node-${i}`,
        tenantId: "tenant-a",
        companyId: "co-depth",
        kind: "organization",
        name: `Node ${i}`,
        ...(i > 1 ? { parentPartyId: `node-${i - 1}` } : {}),
        isActive: true,
      });
    }
    expect(() =>
      registerParty(deep, {
        id: "node-65",
        tenantId: "tenant-a",
        companyId: "co-depth",
        kind: "organization",
        name: "Node 65",
        parentPartyId: "node-64",
        isActive: true,
      }),
    ).toThrow(PartyError);
  });
});

describe("toRateString: positive exchange rates with up to 12 decimals", () => {
  it("returns the canonical form, keeping small IDR to USD rates exact", () => {
    expect(toRateString("0.000061234567")).toBe("0.000061234567");
    expect(toRateString("15000.120000000000")).toBe("15000.12");
    expect(toRateString("007.500")).toBe("7.5");
    expect(toRateString("1")).toBe("1");
  });

  it("accepts 18 integer digits and rejects 19, 13 decimals, zero, negatives and scientific notation", () => {
    expect(toRateString("123456789012345678.123456789012")).toBe("123456789012345678.123456789012");
    expect(() => toRateString("1234567890123456789")).toThrow(InvalidMoneyError);
    expect(() => toRateString("1.0000000000001")).toThrow(InvalidMoneyError);
    expect(() => toRateString("0.000000000000")).toThrow(InvalidMoneyError);
    expect(() => toRateString("-1.5")).toThrow(InvalidMoneyError);
    expect(() => toRateString("1e3")).toThrow(InvalidMoneyError);
  });
});

describe("trimDecimalZeros", () => {
  it("drops only trailing fractional zeros", () => {
    const cases = [["100", "100"], ["100.000", "100"], ["1.2300", "1.23"], ["0.000061234567000", "0.000061234567"], [".0", ""]];
    for (const [input, expected] of cases) {
      expect(trimDecimalZeros(input!)).toBe(expected);
    }
    expect(trimDecimalZeros(`1.${"0".repeat(100_000)}1`)).toHaveLength(100_003);
  });
});
