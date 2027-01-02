import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  checkAuditLog,
  fetchAuditLog,
  fetchContacts,
  fetchCostLayers,
  fetchDeals,
  fetchDeliveries,
  fetchEntry,
  fetchInvoice,
  fetchInvoices,
  fetchJournal,
  fetchProducts,
  fetchPurchaseOrder,
  fetchPurchaseOrders,
  fetchSalesOrder,
  fetchSalesOrders,
  fetchStock,
  fetchStockLevels,
  newId,
  runAction,
  setScope,
} from "../src/api";

const fetchMock = vi.fn<typeof fetch>();

/** The path and the parsed body of the only request sent. */
function sent(): { path: unknown; method: string | undefined; body: unknown; headers: unknown } {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [path, init] = fetchMock.mock.calls[0]!;
  return { path, method: init?.method, body: JSON.parse(init?.body as string) as unknown, headers: init?.headers };
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  setScope({ tenantId: "t-1", companyId: "c-1" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setScope(undefined);
});

describe("running an action", () => {
  it("names the action in the path and sends the input with the company", async () => {
    await runAction("crm.opportunity.advance", { opportunityId: "opp/1", targetStageId: "won" });
    expect(sent()).toMatchObject({
      path: "/api/v1/actions/crm.opportunity.advance",
      method: "POST",
      body: { opportunityId: "opp/1", targetStageId: "won" },
      headers: { "x-tenant-id": "t-1", "x-company-id": "c-1" },
    });
  });

  const refused = async (status: number, body: unknown) => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
    return runAction("x", {}).catch((error: unknown) => error);
  };

  it("reports the server's message and status", async () => {
    const failure = await refused(422, { error: "Period is closed" });
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ message: "Period is closed", status: 422, fields: {} });
  });

  it("says which field is wrong, in plain words", async () => {
    expect(await refused(409, { error: 'Another account already has the code "1100"', field: "code" })).toMatchObject({ fields: { code: 'Another account already has the code "1100"' } });
    const invalid = await refused(400, {
      error: "Validation failed",
      details: [
        { code: "too_small", path: ["name"], message: "Too small: expected string to have >=1 characters" },
        { code: "invalid_format", path: ["email"], message: "Invalid email address" },
      ],
    });
    expect(invalid).toMatchObject({ message: expect.stringMatching(/Check them/) as unknown, fields: { name: "Fill this in", email: "Check this value" } });
  });
});

it("makes ids that are random UUIDs, without crypto.randomUUID", () => {
  const original = crypto.randomUUID.bind(crypto);
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const ids = new Set(Array.from({ length: 50 }, newId));
  expect(ids.size).toBe(50);
  for (const id of [...ids, original()]) {
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
});

// Every request address is written in api.ts, so its text is enough.
it("builds no request address with dashboard in it", () => {
  const source = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");
  expect(source).toContain("/api/v1/workspace");
  expect(source).not.toMatch(/dashboard/i);
});

describe("the address of each read", () => {
  const address = async (read: () => Promise<unknown>): Promise<string> => {
    fetchMock.mockClear();
    await read();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [path, init] = fetchMock.mock.calls[0]!;
    // A read: no method of its own, and the company in the headers.
    expect(init?.method).toBeUndefined();
    expect(init?.headers).toMatchObject({ "x-tenant-id": "t-1", "x-company-id": "c-1" });
    return path as string;
  };

  it("of the invoices list carries what is set, and no empty value", async () => {
    expect(await address(() => fetchInvoices({ search: " a&b ", direction: "vendor_bill", status: "partially_paid" }, { limit: 50, cursor: "next=1" }))).toBe(
      "/api/v1/lists/invoices?limit=50&cursor=next%3D1&search=a%26b&direction=vendor_bill&status=partially_paid",
    );
    expect(await address(() => fetchInvoices({ search: "   ", status: "" }, { limit: 20 }))).toBe("/api/v1/lists/invoices?limit=20");
  });

  it("of the journal and the audit log", async () => {
    expect(await address(() => fetchJournal({ search: "fee" }, { limit: 50, cursor: "c" }))).toBe("/api/v1/lists/journal?limit=50&cursor=c&search=fee");
    expect(await address(() => fetchJournal({}, { limit: 100 }))).toBe("/api/v1/lists/journal?limit=100");
    expect(await address(() => fetchAuditLog({}, { limit: 50 }))).toBe("/api/v1/audit-log?limit=50");
    expect(await address(() => fetchAuditLog({}, { limit: 50, cursor: "9" }))).toBe("/api/v1/audit-log?limit=50&cursor=9");
    expect(await address(checkAuditLog)).toBe("/api/v1/audit-log/check");
  });

  it("of one record, with the id made safe for a path", async () => {
    expect(await address(() => fetchInvoice("a/b"))).toBe("/api/v1/records/invoice/a%2Fb");
    expect(await address(() => fetchEntry("a?b"))).toBe("/api/v1/records/journal_entry/a%3Fb");
  });

  it("of the contacts and products lists, where inactive is a value and not an empty one", async () => {
    for (const [read, path] of [
      [fetchContacts, "/api/v1/lists/contacts"],
      [fetchProducts, "/api/v1/lists/products"],
    ] as const) {
      expect(await address(() => read({ search: " ac ", isActive: true }, { limit: 20, cursor: "c" }))).toBe(`${path}?limit=20&cursor=c&search=ac&isActive=true`);
      expect(await address(() => read({ isActive: false }, { limit: 20 }))).toBe(`${path}?limit=20&isActive=false`);
      expect(await address(() => read({ search: "" }, { limit: 50 }))).toBe(`${path}?limit=50`);
    }
  });

  it("of the products in stock", async () => {
    expect(await address(() => fetchProducts({ search: "bolt", isActive: true, inStock: true }, { limit: 20 }))).toBe("/api/v1/lists/products?limit=20&search=bolt&isActive=true&inStock=true");
  });

  it("of the deals and the orders", async () => {
    expect(await address(() => fetchDeals({ search: " a&b ", partyId: "p/1", notLost: true }, { limit: 100, cursor: "c" }))).toBe("/api/v1/lists/opportunities?limit=100&cursor=c&search=a%26b&partyId=p%2F1&notLost=true");
    expect(await address(() => fetchDeals({}, { limit: 50 }))).toBe("/api/v1/lists/opportunities?limit=50");
    for (const [read, path] of [
      [fetchSalesOrders, "/api/v1/lists/sales-orders"],
      [fetchPurchaseOrders, "/api/v1/lists/purchase-orders"],
    ] as const) {
      expect(await address(() => read({ search: " 12 ", status: "confirmed" }, { limit: 50, cursor: "c" }))).toBe(`${path}?limit=50&cursor=c&search=12&status=confirmed`);
      expect(await address(() => read({ search: "  ", status: "" }, { limit: 50 }))).toBe(`${path}?limit=50`);
    }
  });

  it("of the stock lists", async () => {
    expect(await address(() => fetchStock({ productId: "p" }, { limit: 100 }))).toBe("/api/v1/lists/stock?limit=100&productId=p");
    expect(await address(() => fetchStock({ search: " main " }, { limit: 50, cursor: "c" }))).toBe("/api/v1/lists/stock?limit=50&cursor=c&search=main");
    expect(await address(() => fetchStockLevels({ search: " bolt " }, "2027-01-02"))).toBe("/api/v1/lists/stock-levels?today=2027-01-02&search=bolt");
    expect(await address(() => fetchStockLevels({}, "2027-01-02"))).toBe("/api/v1/lists/stock-levels?today=2027-01-02");
    expect(await address(() => fetchStockLevels({ productId: "p/1" }, "2027-01-02"))).toBe("/api/v1/lists/stock-levels?today=2027-01-02&productId=p%2F1");
    expect(await address(() => fetchCostLayers({ search: "bolt" }, { limit: 50 }))).toBe("/api/v1/lists/cost-layers?limit=50&search=bolt");
    expect(await address(() => fetchDeliveries({ search: "acme", productId: "p" }, { limit: 50, cursor: "c" }))).toBe("/api/v1/lists/deliveries?limit=50&cursor=c&search=acme&productId=p");
  });

  it("of one order, with the id made safe for a path", async () => {
    expect(await address(() => fetchSalesOrder("a/b"))).toBe("/api/v1/records/sales_order/a%2Fb");
    expect(await address(() => fetchPurchaseOrder("a?b"))).toBe("/api/v1/records/purchase_order/a%3Fb");
  });
});
