import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, newId, runAction, setScope } from "../src/api";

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
