import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advanceOpportunity, ApiError, billPo, convertSalesOrderToInvoice, receivePoLine, setScope } from "../src/api";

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

describe("the action inputs the web app sends", () => {
  it("sends the chosen receipt date and the company", async () => {
    await receivePoLine("po/1", "line-1", "2.5", "2027-01-02");
    expect(sent()).toMatchObject({
      path: "/api/v1/purchase/orders/po%2F1/receive",
      method: "POST",
      body: { lineId: "line-1", quantity: "2.5", receiveDate: "2027-01-02" },
      headers: { "x-tenant-id": "t-1", "x-company-id": "c-1" },
    });
  });

  it("sends the chosen bill date and no match limits", async () => {
    await billPo("po-1", "line-1", "3", "12000", "2027-01-02");
    expect(sent().body).toEqual({
      issueDate: "2027-01-02",
      lines: [{ lineId: "line-1", billedQty: "3", billedUnitPriceMinor: "12000" }],
    });
  });

  it("sends the chosen invoice date", async () => {
    await convertSalesOrderToInvoice("so-1", "2027-01-02");
    expect(sent().body).toEqual({ issueDate: "2027-01-02" });
  });

  it("sends only the target stage, never a probability or its source", async () => {
    await advanceOpportunity("opp-1", "negotiation");
    expect(sent().body).toEqual({ targetStageId: "negotiation" });
  });

  it("reports the server's message and status", async () => {
    fetchMock.mockImplementation(async () => new Response('{"error":"Period is closed"}', { status: 422 }));
    const failure = await billPo("po-1", "line-1", "3", "12000", "2027-01-02").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ message: "Period is closed", status: 422 });
  });
});
