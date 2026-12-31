import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeTrialBalance, type Invoice } from "@ozeno/accounting";
import { createMoney } from "@ozeno/kernel";
import {
  CodecError,
  createOzenoApp,
  createSeededWorkspaceState,
  decodeJsonWithBigInt,
  decodeWorkspaceState,
  encodeJsonWithBigInt,
  encodeWorkspaceState,
} from "../src/index.js";

describe("I-PG-API-05: Lossless BigInt JSON Codec & Safe Static SPA Fallback", () => {
  let staticDir: string;
  let outsideDir: string;

  beforeAll(async () => {
    staticDir = await mkdtemp(path.join(os.tmpdir(), "ozeno-static-test-"));
    outsideDir = await mkdtemp(path.join(os.tmpdir(), "ozeno-outside-secret-"));
    await writeFile(path.join(outsideDir, "secret.txt"), "TOP_SECRET_VALUE");
    await mkdir(path.join(staticDir, "assets"), { recursive: true });
    await writeFile(
      path.join(staticDir, "index.html"),
      "<!doctype html><html><body>Ozeno SPA</body></html>",
    );
    await writeFile(
      path.join(staticDir, "assets", "app.js"),
      "console.log('ozeno');",
    );
    await symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(staticDir, "leak.txt"),
    );
  });

  afterAll(async () => {
    await rm(staticDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("round-trips arbitrary signed BigInts and nested structures without float loss", () => {
    fc.assert(
      fc.property(
        fc.bigInt({
          min: -(10n ** 36n),
          max: 10n ** 36n,
        }),
        fc.string(),
        fc.boolean(),
        (amount, label, flag) => {
          const input = {
            amount,
            nested: [{ minorUnits: amount * -1n, label, flag }],
          };
          const wire = JSON.stringify(encodeJsonWithBigInt(input));
          const parsed = decodeJsonWithBigInt(JSON.parse(wire) as unknown) as {
            amount: bigint;
            nested: Array<{ minorUnits: bigint; label: string; flag: boolean }>;
          };

          expect(typeof parsed.amount).toBe("bigint");
          expect(parsed.amount).toBe(amount);
          expect(typeof parsed.nested[0]?.minorUnits).toBe("bigint");
          expect(parsed.nested[0]?.minorUnits).toBe(amount * -1n);
          expect(parsed.nested[0]?.label).toBe(label);
          expect(parsed.nested[0]?.flag).toBe(flag);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("round-trips a full seeded WorkspaceState preserving BigInt Money and balanced Trial Balance", () => {
    const original = createSeededWorkspaceState("tenant-codec", "co-codec");
    const serialized = JSON.stringify(encodeWorkspaceState(original));
    const restored = decodeWorkspaceState(JSON.parse(serialized) as unknown);

    expect(restored.tenantId).toBe("tenant-codec");
    expect(restored.companyId).toBe("co-codec");
    expect(typeof restored.invoices[0]?.amountPaid.minorUnits).toBe("bigint");
    expect(typeof restored.journalEntries[0]?.lines[0]?.debit.minorUnits).toBe("bigint");

    const origTb = computeTrialBalance(original.journalEntries);
    const restTb = computeTrialBalance(restored.journalEntries);
    expect(restTb.isBalanced).toBe(true);
    expect(restTb.totalDebits).toBe(origTb.totalDebits);
    expect(restTb.totalCredits).toBe(origTb.totalCredits);
  });

  it("I-PULSE-00: backfills legacy journalEntries missing entryDate from the postedAt UTC date", () => {
    const original = createSeededWorkspaceState("tenant-legacy", "co-legacy");
    const encoded = encodeWorkspaceState(original) as unknown as {
      journalEntries: Array<Record<string, unknown>>;
    };
    expect(encoded.journalEntries.length).toBeGreaterThan(0);

    // Simulate a pre-Pulse-0 snapshot: no entryDate, only postedAt timestamps
    encoded.journalEntries.forEach((entry, idx) => {
      delete entry["entryDate"];
      entry["postedAt"] = `2026-04-0${idx + 1}T23:59:59.000Z`;
    });

    const restored = decodeWorkspaceState(encoded);
    expect(restored.journalEntries).toHaveLength(encoded.journalEntries.length);
    restored.journalEntries.forEach((entry, idx) => {
      expect(entry.entryDate).toBe(`2026-04-0${idx + 1}`);
    });
  });

  it("I-PULSE-00: throws CodecError when a journal entry carries a present-but-invalid entryDate", () => {
    const invalidValues: unknown[] = ["not-a-date", "2026-02-30", 20260401, null];

    for (const bad of invalidValues) {
      const original = createSeededWorkspaceState("tenant-corrupt", "co-corrupt");
      const encoded = encodeWorkspaceState(original) as unknown as {
        journalEntries: Array<Record<string, unknown>>;
      };
      // postedAt stays valid so only the corrupt entryDate can trigger the failure
      encoded.journalEntries[0]!["entryDate"] = bad;
      encoded.journalEntries[0]!["postedAt"] = "2026-05-17T08:30:00.000Z";

      expect(() => decodeWorkspaceState(encoded)).toThrow(CodecError);
    }
  });

  it("I-PULSE-00: throws CodecError when a journal entry has neither valid entryDate nor postedAt prefix", () => {
    const original = createSeededWorkspaceState("tenant-bad", "co-bad");
    const encoded = encodeWorkspaceState(original) as unknown as {
      journalEntries: Array<Record<string, unknown>>;
    };

    for (const entry of encoded.journalEntries) {
      delete entry["entryDate"];
      entry["postedAt"] = "not-a-timestamp";
    }
    expect(() => decodeWorkspaceState(encoded)).toThrow(CodecError);

    // Non-object journal entry elements are rejected as well
    const encoded2 = encodeWorkspaceState(original) as unknown as {
      journalEntries: unknown[];
    };
    encoded2.journalEntries = ["garbage"];
    expect(() => decodeWorkspaceState(encoded2)).toThrow(CodecError);
  });

  it("I-SETTLE-04: round-trips invoice settlements, postedOn and voidedOn, and accepts legacy invoices without them", () => {
    const original = createSeededWorkspaceState("tenant-settle", "co-settle");
    const [head, ...rest] = original.invoices;
    const settled: Invoice = {
      ...head!,
      postedOn: "2026-04-01",
      settlements: [
        { entryId: "je-pay", date: "2026-04-02", amount: createMoney(4000n, "USD", 2) },
        {
          entryId: "je-pay-rev",
          date: "2026-04-03",
          amount: createMoney(1500n, "USD", 2),
          reversedOn: "2026-04-05",
        },
      ],
    };
    const current = { ...original, invoices: [settled, ...rest] };
    const serialized = JSON.stringify(encodeWorkspaceState(current));
    const restored = decodeWorkspaceState(JSON.parse(serialized) as unknown);
    expect(restored.invoices[0]).toEqual(settled);
    expect(typeof restored.invoices[0]?.settlements?.[0]?.amount.minorUnits).toBe("bigint");

    const voided: Invoice = { ...head!, status: "voided", voidedOn: "2026-04-06" };
    const voidedRestored = decodeWorkspaceState(
      JSON.parse(JSON.stringify(encodeWorkspaceState({ ...original, invoices: [voided] }))) as unknown,
    );
    expect(voidedRestored.invoices[0]?.voidedOn).toBe("2026-04-06");

    const legacyInvoices = original.invoices.map(
      ({ settlements: _settlements, postedOn: _postedOn, voidedOn: _voidedOn, ...rest }) => rest as Invoice,
    );
    const legacy = decodeWorkspaceState(
      JSON.parse(JSON.stringify(encodeWorkspaceState({ ...original, invoices: legacyInvoices }))) as unknown,
    );
    expect(legacy.invoices[0]?.settlements).toBeUndefined();
    expect(legacy.invoices[0]?.postedOn).toBeUndefined();
    expect(legacy.invoices).toHaveLength(original.invoices.length);
  });

  it("rejects malformed __oz_bigint__ envelopes, reserved keys, and strips prototype keys", () => {
    expect(() =>
      decodeJsonWithBigInt({ __oz_bigint__: "12.34" }),
    ).toThrow(CodecError);
    expect(() =>
      decodeJsonWithBigInt({ __oz_bigint__: "100", extra: true }),
    ).toThrow(CodecError);
    expect(() =>
      decodeJsonWithBigInt({ __oz_bigint__: 100 }),
    ).toThrow(CodecError);
    expect(() =>
      encodeJsonWithBigInt({ __oz_bigint__: "99" }),
    ).toThrow(CodecError);

    const polluted = JSON.parse('{"ok":true,"__proto__":{"polluted":true},"constructor":"bad"}') as unknown;
    const cleaned = decodeJsonWithBigInt(polluted) as Record<string, unknown>;
    expect(cleaned["ok"]).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(cleaned, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleaned, "constructor")).toBe(false);
  });

  it("serves static SPA assets safely, blocks traversal, and returns JSON 404 for unknown /api/* routes", async () => {
    const { app } = createOzenoApp({
      initialState: createSeededWorkspaceState(),
      staticDir,
    });

    const homeRes = await app.request("/");
    expect(homeRes.status).toBe(200);
    expect(homeRes.headers.get("content-type")).toContain("text/html");
    expect(await homeRes.text()).toContain("Ozeno SPA");

    const assetRes = await app.request("/assets/app.js");
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("content-type")).toContain("text/javascript");
    expect(assetRes.headers.get("cache-control")).toContain("immutable");

    const spaRouteRes = await app.request("/accounting");
    expect(spaRouteRes.status).toBe(200);
    expect(await spaRouteRes.text()).toContain("Ozeno SPA");

    const traversal1 = await app.request("/../package.json");
    expect([400, 403, 404]).toContain(traversal1.status);
    expect(await traversal1.text()).not.toContain("dependencies");

    const traversal2 = await app.request("/%2e%2e/package.json");
    expect([400, 403, 404]).toContain(traversal2.status);
    expect(await traversal2.text()).not.toContain("dependencies");

    const traversal3 = await app.request("/assets/..%2f..%2fpackage.json");
    expect([400, 403, 404]).toContain(traversal3.status);
    expect(await traversal3.text()).not.toContain("dependencies");

    const missingFile = await app.request("/missing.js");
    expect(missingFile.status).toBe(404);

    // Symlink escaping staticDir must be blocked with 403
    const symlinkRes = await app.request("/leak.txt");
    expect(symlinkRes.status).toBe(403);
    expect(await symlinkRes.text()).not.toContain("TOP_SECRET_VALUE");

    // Exact /api and /api/* must return JSON 404 (never fall through to SPA HTML)
    const rootApi = await app.request("/api");
    expect(rootApi.status).toBe(404);
    expect(rootApi.headers.get("content-type")).toContain("application/json");

    const unknownApi = await app.request("/api/v1/nonexistent");
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.headers.get("content-type")).toContain("application/json");

    // Security header nosniff on static responses
    expect(homeRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(assetRes.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("blocks codec recursion DoS, non-finite numbers, reserved keys on MemoryStore, and invalid scope headers", async () => {
    // Non-finite JS numbers rejected
    expect(() => encodeJsonWithBigInt(Number.NaN)).toThrow(CodecError);
    expect(() => encodeJsonWithBigInt(Number.POSITIVE_INFINITY)).toThrow(CodecError);
    expect(() => decodeJsonWithBigInt(Number.NEGATIVE_INFINITY)).toThrow(CodecError);

    // Excessive nesting depth > 64 rejected by both encoder and decoder
    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 70; i += 1) {
      deep = { child: deep };
    }
    expect(() => encodeJsonWithBigInt(deep)).toThrow(CodecError);
    expect(() => decodeJsonWithBigInt(deep)).toThrow(CodecError);

    const { app } = createOzenoApp({ initialState: createSeededWorkspaceState() });
    const headers = {
      "content-type": "application/json",
      "x-tenant-id": "tenant-demo",
      "x-company-id": "company-hq",
    };

    const deepRes = await app.request("/api/v1/agents/proposals", {
      method: "POST",
      headers,
      body: JSON.stringify({
        domain: "inventory",
        title: "Deep payload test",
        mode: "copilot",
        actorId: "agent-ops",
        before: deep,
        after: { ok: true },
      }),
    });
    expect(deepRes.status).toBe(400);

    const reservedKeyRes = await app.request("/api/v1/agents/proposals", {
      method: "POST",
      headers,
      body: JSON.stringify({
        domain: "inventory",
        title: "Reserved key injection",
        mode: "copilot",
        actorId: "agent-ops",
        before: { __oz_bigint__: "999" },
        after: { ok: true },
      }),
    });
    expect(reservedKeyRes.status).toBe(400);

    // Oversized & control-character scope headers rejected with 400
    const oversizedHeader = await app.request("/api/v1/dashboard", {
      headers: {
        "x-tenant-id": "a".repeat(129),
        "x-company-id": "company-hq",
      },
    });
    expect(oversizedHeader.status).toBe(400);

    const ctrlHeader = await app.request("/api/v1/dashboard", {
      headers: {
        "x-tenant-id": "tenant\u0007bad",
        "x-company-id": "company-hq",
      },
    });
    expect(ctrlHeader.status).toBe(400);
  });
});
